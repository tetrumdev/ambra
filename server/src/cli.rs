//! `ambra <command>` runs the server or manages the one running on this machine.
//!
//! Commands that change a running server go through its local-only API, so pairing state
//! and settings never disagree with what the server holds in memory. With no server
//! running, settings are edited in its settings file directly.

use std::time::Duration;

use serde_json::{Value, json};

use crate::server_config::{ServerConfig, parse_bind, validate_name};

const HELP: &str = "\
Ambra server

USAGE:
    ambra start [--bind <address>]                Start the background server and tray icon
    ambra stop                                    Stop the local background server
    ambra restart [--bind <address>]              Stop the background server and start this build
    ambra serve [--bind <address>]                Run in this terminal (Ctrl+C to stop)
    ambra status                                  Is it running, and where
    ambra update                                  Install the latest release and restart the server
    ambra config show                             Current settings
    ambra set bind <address>                      Listen on lan, local, an IP, or IP:port
    ambra set name <name>                         The name clients see
    ambra set discovery on|off                    Whether clients on the network can find it
    ambra set precise-lyric-timing on|off         Enable or disable server vocal analysis
    ambra lyrics status                           Vocal model and analysis status
    ambra network status                          Native listeners and network diagnostics
    ambra network identity                        Public cryptographic server identity
    ambra network endpoint <IP:port>|auto         Set a public hint or use signed discovery
    ambra network p2p on|off                      Enable or disable remote networking
    ambra network tailcat on|off                  Enable or disable final relay-capable fallback
    ambra network pwnat on|off                    Opt in to raw-ICMP fallback (requires helper)
    ambra pair qr                                 Public QR pairing link (requires running server)
    ambra list                                    Devices waiting to pair, and paired devices
    ambra approve <code>                         Let the device showing <code> use the server
    ambra deny <code>                            Refuse a device's request
    ambra revoke <device>                        Unpair a device by name or ID
    ambra login spotify|tidal|qobuz              Sign in on the server machine
    ambra login complete tidal|qobuz              Enter the callback URL securely
    ambra logout spotify|tidal|qobuz             Remove a server provider account
    ambra services status                        Provider connection status
    ambra spotify connect authorize <client-id>  Authorize a Spotify Developer app for Connect
    ambra spotify status                         Sanitized playback backend status
    ambra spotify soloist setup                  Set up lossless Spotify and start pairing
    ambra spotify soloist reset|check|sign-out
    ambra spotify soloist driver setup           Optional Windows server audio driver
    ambra spotify soloist disable                Disable optional lossless support
    ambra help                                   This message

The server shares itself with the local network by default (`ambra set bind lan`).
Use `ambra set bind local` to keep it to this machine. Changing where it listens takes
effect when the server restarts; other settings apply at once.";

pub enum Command {
    Start { bind: Option<String> },
    Serve { bind: Option<String>, tray: bool },
    Run(Vec<String>),
}

pub fn parse(arguments: Vec<String>) -> Result<Command, String> {
    match arguments.first().map(String::as_str) {
        None => Ok(Command::Run(vec!["help".into()])),
        Some("start" | "serve" | "--bind") => {
            let rest = if arguments[0] == "--bind" {
                &arguments[..]
            } else {
                &arguments[1..]
            };
            let tray = arguments[0] == "serve" && rest.first().is_some_and(|arg| arg == "--tray");
            let rest = if tray { &rest[1..] } else { rest };
            let bind = match rest {
                [] => None,
                [flag, address] if flag == "--bind" => {
                    parse_bind(address)?;
                    Some(address.clone())
                }
                _ => return Err("Usage: ambra start [--bind <address>]".into()),
            };
            if arguments[0] == "start" {
                Ok(Command::Start { bind })
            } else {
                Ok(Command::Serve { bind, tray })
            }
        }
        Some(_) => Ok(Command::Run(arguments)),
    }
}

/// Runs a management command, returning what to print.
pub async fn run(arguments: Vec<String>) -> Result<String, String> {
    let words = arguments.iter().map(String::as_str).collect::<Vec<_>>();
    match words.as_slice() {
        ["help" | "--help" | "-h"] => Ok(HELP.into()),
        ["status"] => status().await,
        ["update"] => crate::update::run().await,
        ["restart", rest @ ..] => {
            let bind = match rest {
                [] => None,
                ["--bind", address] => { parse_bind(address)?; Some((*address).to_owned()) }
                _ => return Err("Usage: ambra restart [--bind <address>]".into()),
            };
            crate::server_process::stop_running().await?;
            crate::server_process::start(bind).await
        }
        ["desktop-config"] => crate::network::offline_config(None),
        ["desktop-config", "save"] => {
            use std::io::Read;
            let mut input = String::new();
            std::io::stdin().take(16 * 1024).read_to_string(&mut input).map_err(|error| error.to_string())?;
            let change = serde_json::from_str(&input).map_err(|error| error.to_string())?;
            crate::network::offline_config(Some(change))
        }
        ["network", "status"] => {
            match local("GET", "/api/local/network", None).await {
                Ok(status) => pretty(status),
                Err(error) if error == NOT_RUNNING => Ok(error),
                Err(error) => Err(error),
            }
        }
        ["network", "identity"] => {
            let identity = ambra_net::Identity::load_or_create(&crate::storage::config_path(
                crate::server_paths::NETWORK_IDENTITY_FILE,
            ))
            .map_err(|e| e.to_string())?;
            Ok(identity.public_key().to_string())
        }
        ["network", "p2p", enabled @ ("on" | "off")] => {
            config_set(json!({ "p2p": *enabled == "on" })).await
        }
        ["network", "tailcat", enabled @ ("on" | "off")] => {
            config_set(json!({ "tailcat": *enabled == "on" })).await
        }
        ["network", "pwnat", enabled @ ("on" | "off")] => {
            config_set(json!({ "pwnat": *enabled == "on" })).await
        }
        ["network", "endpoint", "auto"] => config_set(json!({ "publicEndpoint": null })).await,
        ["network", "endpoint", endpoint] => {
            let endpoint = endpoint
                .parse::<std::net::SocketAddr>()
                .map_err(|_| "Use a public IP:port")?;
            ambra_net::pwnat::validate_endpoint(endpoint).map_err(|e| e.to_string())?;
            config_set(json!({ "publicEndpoint": endpoint })).await
        }
        ["pair", "qr"] => {
            let response = local("GET", "/api/local/pairing/qr", None).await?;
            let payload = response["payload"].as_str().ok_or("No pairing payload")?;
            // Low error correction keeps the long link's code small enough to fit a terminal.
            let code = qrcode::QrCode::with_error_correction_level(payload.as_bytes(), qrcode::EcLevel::L)
                .map_err(|e| e.to_string())?;
            use qrcode::render::unicode::Dense1x2;
            Ok(format!(
                "{}\n{}\nScan this on the device, or paste the link. Then approve the six-digit code it shows: `ambra approve <code>`.",
                // Half blocks draw two rows per line. Terminals are light-on-dark, so the code's
                // light modules are the drawn ones and its dark modules are the background.
                code.render::<Dense1x2>()
                    .dark_color(Dense1x2::Light)
                    .light_color(Dense1x2::Dark)
                    .quiet_zone(true)
                    .build(),
                payload
            ))
        }
        ["login", "spotify"] => login_spotify().await,
        ["login", provider @ ("tidal" | "qobuz")] => {
            let reply = local("POST", &format!("/api/auth/{provider}/start"), None).await?;
            if let Some(url) = reply["loginUrl"].as_str() {
                Ok(format!(
                    "Open {url}\nAfter signing in, run `ambra login complete {provider}` and paste the callback URL."
                ))
            } else {
                Ok(format!("{} is already connected.", service_name(provider)))
            }
        }
        ["login", "complete", provider @ ("tidal" | "qobuz")] => {
            let callback = rpassword::prompt_password("Callback URL (hidden): ")
                .map_err(|_| "Could not read the callback URL securely")?;
            local(
                "POST",
                &format!("/api/auth/{provider}/complete"),
                Some(json!({ "callbackUrl": callback })),
            )
            .await?;
            Ok(format!("{} connected on the server.", service_name(provider)))
        }
        ["logout", provider @ ("spotify" | "tidal" | "qobuz")] => {
            local("POST", &format!("/api/auth/{provider}/disconnect"), None).await?;
            Ok(format!("Signed out of {} on the server.", service_name(provider)))
        }
        ["services", "status"] => {
            let status = local("GET", "/api/auth/status", None).await?;
            Ok(["spotify", "tidal", "qobuz"]
                .map(|provider| format!(
                    "{:<9}{}",
                    service_name(provider),
                    if status[provider] == true { "connected" } else { "not connected" }
                ))
                .join("\n"))
        }
        ["spotify", "connect", "authorize", client_id] => {
            println!("Complete Spotify Web API authorization in the server's browser.");
            local("POST", "/api/local/spotify/connect/authorize", Some(json!({ "clientId": client_id }))).await?;
            Ok("Spotify Web API access is connected.".into())
        }
        ["spotify", "status"] => pretty(local("GET", "/api/spotify/playback/status", None).await?),
        ["spotify", "soloist", "setup"] => setup_soloist().await,
        ["spotify", "soloist", "driver", "setup"] => setup_windows_driver().await,
        ["spotify", "soloist", "disable"] => pretty(
            local(
                "POST",
                "/api/local/spotify/playback",
                Some(json!({"losslessEnabled": false, "downloadConsent": false})),
            )
            .await?,
        ),
        [
            "spotify",
            "soloist",
            action @ ("reset" | "check" | "sign-out"),
        ] => pretty(
            local(
                "POST",
                &format!("/api/local/spotify/soloist/{action}"),
                None,
            )
            .await?,
        ),
        ["stop"] => match local("POST", "/api/local/stop", None).await {
            Ok(_) => Ok("Ambra server is stopping.".into()),
            Err(error) if error == NOT_RUNNING => Err("The Ambra server isn't running on this machine.".into()),
            Err(error) => Err(error),
        },
        ["config"] | ["config", "show"] => config_show().await,
        ["lyrics", "status"] => vocal_timing(None).await,
        ["set", "precise-lyric-timing", enabled @ ("on" | "off")] => {
            vocal_timing(Some(*enabled == "on")).await
        }
        ["set", "bind", address] => config_set(json!({ "bind": address })).await,
        ["set", "name", name @ ..] if !name.is_empty() => {
            config_set(json!({ "name": name.join(" ") })).await
        }
        ["set", "discovery", value] => {
            let on = match *value {
                "on" | "true" | "yes" => true,
                "off" | "false" | "no" => false,
                _ => return Err("Use `on` or `off`".into()),
            };
            config_set(json!({ "discovery": on })).await
        }
        ["list"] => pair_list().await,
        ["approve", code] => {
            let reply = local(
                "POST",
                "/api/local/pairing/approve",
                Some(json!({ "code": code })),
            )
            .await?;
            Ok(format!(
                "Paired {}.",
                reply["paired"].as_str().unwrap_or("the device")
            ))
        }
        ["deny", code] => {
            let reply = local(
                "POST",
                "/api/local/pairing/deny",
                Some(json!({ "code": code })),
            )
            .await?;
            Ok(format!(
                "Refused {}.",
                reply["denied"].as_str().unwrap_or("the device")
            ))
        }
        ["revoke", device @ ..] if !device.is_empty() => {
            let reply = local(
                "POST",
                "/api/local/pairing/revoke",
                Some(json!({ "client": device.join(" ") })),
            )
            .await?;
            Ok(format!(
                "Unpaired {}.",
                reply["revoked"].as_str().unwrap_or("the device")
            ))
        }
        _ => Err(format!("Unknown command `{}`.\n\n{}", arguments.join(" "), help_for(&words))),
    }
}

/// The help lines for the command's first word, or all of the help when none match.
fn help_for(words: &[&str]) -> String {
    let prefix = format!("    ambra {} ", words.first().copied().unwrap_or_default());
    let lines = HELP.lines().filter(|line| line.starts_with(&prefix)).collect::<Vec<_>>();
    if lines.is_empty() { HELP.into() } else { format!("USAGE:\n{}", lines.join("\n")) }
}

fn service_name(provider: &str) -> &str {
    match provider {
        "spotify" => "Spotify",
        "tidal" => "TIDAL",
        "qobuz" => "Qobuz",
        other => other,
    }
}

fn pretty(value: Value) -> Result<String, String> {
    serde_json::to_string_pretty(&value).map_err(|e| e.to_string())
}

async fn vocal_timing(enabled: Option<bool>) -> Result<String, String> {
    let path = "/api/vocal-timing";
    let response = match enabled {
        Some(enabled) => local("PUT", path, Some(json!({ "enabled": enabled }))).await,
        None => local("GET", path, None).await,
    };
    match response {
        Ok(status) => pretty(status),
        Err(error) if error == NOT_RUNNING => crate::api::vocal_timing::offline_config(enabled),
        Err(error) => Err(error),
    }
}

async fn login_spotify() -> Result<String, String> {
    println!("Signing in through librespot. Complete browser login on the server machine.");
    local("POST", "/api/auth/spotify/start", None).await?;
    Ok("Spotify connected. High quality is automatic. Optional lossless setup: ambra spotify soloist setup".into())
}

async fn setup_soloist() -> Result<String, String> {
    if local("GET", "/api/auth/status", None).await?["spotify"] != true {
        return Err("Run `ambra login spotify` before setting up Soloist.".into());
    }
    let status = local("GET", "/api/spotify/playback/status", None).await?;
    let consent_required = status["downloadConsent"] != true;
    if consent_required {
        println!(
            "Soloist lossless support downloads and updates Spotify's executable directly on this server. Never redistribute the executable."
        );
        println!(
            "Review Spotify's conditions at https://developer.spotify.com/documentation/soloist/reference/downloads-and-updates"
        );
        if !consent("Allow Ambra to download Soloist and install automatic updates? [y/N] ")? {
            return Ok("Soloist setup cancelled. High quality playback is available.".into());
        }
    }
    println!("Generate a personal Soloist API key at https://developer.spotify.com/dashboard/soloist");
    let saved_key = status["apiKeyPresent"] == true;
    let prompt = if saved_key {
        "Personal Soloist API key (hidden, press Enter to use the saved key): "
    } else {
        "Personal Soloist API key (hidden): "
    };
    let key = rpassword::prompt_password(prompt).map_err(|_| "Could not read the key securely")?;
    if !saved_key && key.trim().is_empty() {
        return Err("A personal Soloist API key is required. Run `ambra spotify soloist setup` again to enter it.".into());
    }
    let mut change = json!({"losslessEnabled": true});
    if consent_required {
        change["downloadConsent"] = true.into();
    }
    if !key.trim().is_empty() {
        change["apiKey"] = key.into();
    }
    println!("Preparing Soloist. Installation can take a few minutes.");
    let status = local("POST", SOLOIST_SETUP_PATH, Some(change)).await?;
    if status["downloadConsent"] != true || status["losslessEnabled"] != true {
        return Err("Soloist was disabled during setup. Run `ambra spotify soloist setup` to retry.".into());
    }
    if status["build"].is_null() || status["state"] == "expired" {
        let reason = status["error"]["message"]
            .as_str()
            .unwrap_or("Soloist installation did not finish.");
        return Err(format!("{reason} Run `ambra spotify soloist setup` to retry."));
    }

    #[cfg(target_os = "windows")]
    if !crate::soloist::windows_driver::configured() {
        match setup_windows_driver().await {
            Ok(message) => println!("{message}"),
            Err(error) => println!(
                "Optional Windows capture setup did not complete: {error}. Spotify continues at High."
            ),
        }
    }
    if status["paired"] == true && status["accountMatches"] == true {
        return Ok("Soloist is already paired with the Spotify account connected to Ambra. Run `ambra spotify status` to check playback readiness.".into());
    }
    local("POST", "/api/local/spotify/soloist/pair", None).await?;
    Ok("To complete setup, open Spotify on the same network with the account you connected to Ambra. Open the device picker and select Ambra Soloist Pairing within five minutes. Run `ambra spotify status` to check the result.".into())
}

fn consent(prompt: &str) -> Result<bool, String> {
    use std::io::{IsTerminal, Write};
    if !std::io::stdin().is_terminal() {
        return Err(
            "Run this setup command in a terminal on the server machine to grant consent".into(),
        );
    }
    print!("{prompt}");
    std::io::stdout().flush().map_err(|e| e.to_string())?;
    let mut answer = String::new();
    std::io::stdin()
        .read_line(&mut answer)
        .map_err(|e| e.to_string())?;
    Ok(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}

#[cfg(target_os = "windows")]
async fn setup_windows_driver() -> Result<String, String> {
    let status = local("GET", "/api/spotify/playback/status", None).await?;
    if status["effectiveRenderer"] == "soloist"
        && matches!(status["state"].as_str(), Some("playing" | "buffering"))
    {
        return Err(
            "Pause shared Spotify playback before configuring the server audio driver".into(),
        );
    }
    println!(
        "Optional Windows lossless capture uses the signed VB-CABLE driver on Ambra Server only. No client installs or hosts it."
    );
    println!(
        "Vendor downloads and license: {}",
        crate::soloist::windows_driver::DOWNLOADS
    );
    println!(
        "This dedicates the CABLE Input/Output endpoints to this server: 44,100 Hz stereo and no Listen monitoring. Existing cable settings may change; physical audio defaults are unchanged. Windows requests administrator approval for driver installation; a reboot is required."
    );
    if !consent(
        "Download/install the optional driver if missing and configure this server's virtual cable? [y/N] ",
    )? {
        return Ok("No driver setup consent granted. Spotify continues at High unless an existing lossless route is ready.".into());
    }
    let message = crate::soloist::windows_driver::install()
        .await
        .map_err(|error| error.message)?;
    local("POST", "/api/local/spotify/soloist/check", None).await?;
    Ok(message)
}

#[cfg(not(target_os = "windows"))]
async fn setup_windows_driver() -> Result<String, String> {
    Err("The optional audio driver is needed only on a Windows Ambra Server".into())
}

fn local_url(path: &str) -> String {
    let address = crate::server_process::local_address();
    format!("http://{address}{path}")
}

const SOLOIST_SETUP_PATH: &str = "/api/local/spotify/playback?waitForInstall=true";

/// A local-only API call; `Err` says whether the server is running at all.
pub(crate) async fn local(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(match path {
            "/api/auth/spotify/start" | "/api/local/spotify/connect/authorize" => 180,
            SOLOIST_SETUP_PATH => 360,
            _ => 45,
        }))
        .build()
        .map_err(|error| error.to_string())?;
    let request = match method {
        "POST" => client
            .post(local_url(path))
            .json(&body.unwrap_or(Value::Null)),
        "PUT" => client
            .put(local_url(path))
            .json(&body.unwrap_or(Value::Null)),
        _ => client.get(local_url(path)),
    };
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() && path == SOLOIST_SETUP_PATH {
            "Timed out waiting for Soloist. Run `ambra spotify status` to check installation, then run setup again.".into()
        } else if error.is_connect() || error.is_timeout() {
            NOT_RUNNING.to_owned()
        } else {
            error.to_string()
        }
    })?;
    let status = response.status();
    let value = response.json::<Value>().await.unwrap_or(Value::Null);
    if status.is_success() {
        Ok(value)
    } else {
        Err(value["error"]
            .as_str()
            .map_or_else(|| format!("The server answered {status}"), str::to_owned))
    }
}

pub(crate) const NOT_RUNNING: &str =
    "The Ambra server isn't running on this machine. Start it with `ambra start`.";
async fn status() -> Result<String, String> {
    match local("GET", "/api/local/config", None).await {
        Ok(config) => {
            let listening = config["listening"].as_str().unwrap_or("?");
            let shared = parse_bind(listening).is_ok_and(|address| !address.ip().is_loopback());
            let mut lines = vec![
                format!(
                    "Running as \"{}\" on {listening}.",
                    config["name"].as_str().unwrap_or("?")
                ),
                if shared {
                    format!(
                        "Shared with the local network{}.",
                        if config["discovery"] == true {
                            "; clients can find it"
                        } else {
                            ", but hidden from discovery"
                        }
                    )
                } else {
                    "Only this machine can use it.".into()
                },
                format!("{} paired device(s).", config["pairedClients"]),
            ];
            if let Ok(pairing) = local("GET", "/api/local/pairing", None).await {
                let waiting = pairing["pending"].as_array().map_or(0, Vec::len);
                if waiting > 0 {
                    lines.push(format!(
                        "{waiting} device(s) waiting to pair; see `ambra list`."
                    ));
                }
            }
            if config["bind"] != config["listening"] {
                lines.push(format!(
                    "Will listen on {} after a restart.",
                    config["bind"].as_str().unwrap_or("?")
                ));
            }
            Ok(lines.join("\n"))
        }
        Err(error) if error == NOT_RUNNING => Ok(error),
        Err(error) => Err(error),
    }
}

async fn config_show() -> Result<String, String> {
    let config = match local("GET", "/api/local/config", None).await {
        Ok(config) => config,
        Err(error) if error == NOT_RUNNING => {
            let config = ServerConfig::load()?;
            json!({
                "name": config.name, "bind": config.bind, "listening": null, "discovery": config.discovery, "p2p": config.p2p,
                "tailcat": config.tailcat, "pwnat": config.pwnat, "publicEndpoint": config.public_endpoint,
                "pairedClients": config.paired_clients.len(), "path": ServerConfig::path().display().to_string(),
            })
        }
        Err(error) => return Err(error),
    };
    Ok(format!(
        "name:       {}\nbind:       {}{}\ndiscovery:  {}\np2p:        {}\ntailcat:    {}\npwnat:      {}\nendpoint:   {}\npaired:     {} device(s)\nfile:       {}",
        config["name"].as_str().unwrap_or("?"),
        config["bind"].as_str().unwrap_or("?"),
        match config["listening"].as_str() {
            Some(listening) if Some(listening) != config["bind"].as_str() =>
                format!(" (listening on {listening} until restarted)"),
            Some(_) => String::new(),
            None => " (not running)".into(),
        },
        if config["discovery"] == true {
            "on"
        } else {
            "off"
        },
        if config["p2p"] == true { "on" } else { "off" },
        if config["tailcat"] == true { "on" } else { "off" },
        if config["pwnat"] == true { "on" } else { "off" },
        config["publicEndpoint"].as_str().unwrap_or("auto"),
        config["pairedClients"],
        config["path"].as_str().unwrap_or("?"),
    ))
}

async fn config_set(change: Value) -> Result<String, String> {
    let restart = change.get("bind").is_some();
    match local("POST", "/api/local/config", Some(change.clone())).await {
        Ok(_) => {}
        Err(error) if error == NOT_RUNNING => {
            let mut config = ServerConfig::load()?;
            if let Some(bind) = change["bind"].as_str() {
                config.bind = parse_bind(bind)?.to_string();
            }
            if let Some(name) = change["name"].as_str() {
                validate_name(name)?;
                config.name = name.trim().to_owned();
            }
            if let Some(p2p) = change["p2p"].as_bool() {
                config.p2p = p2p;
            }
            if let Some(pwnat) = change["pwnat"].as_bool() {
                config.pwnat = pwnat;
            }
            if let Some(tailcat) = change["tailcat"].as_bool() {
                config.tailcat = tailcat;
            }
            if let Some(endpoint) = change.get("publicEndpoint") {
                config.public_endpoint = if endpoint.is_null() {
                    None
                } else {
                    Some(
                        endpoint
                            .as_str()
                            .ok_or("Invalid public endpoint")?
                            .parse()
                            .map_err(|_| "Invalid public endpoint")?,
                    )
                };
            }
            if let Some(discovery) = change["discovery"].as_bool() {
                config.discovery = discovery;
            }
            config.save()?;
            return Ok(format!("Saved.\n\n{}", config_show().await?));
        }
        Err(error) => return Err(error),
    }
    let shown = config_show().await?;
    Ok(if restart {
        format!("Saved; restart the server to listen there.\n\n{shown}")
    } else {
        format!("Saved.\n\n{shown}")
    })
}

async fn pair_list() -> Result<String, String> {
    let pairing = local("GET", "/api/local/pairing", None).await?;
    let mut lines = Vec::new();
    match pairing["pending"].as_array() {
        Some(pending) if !pending.is_empty() => {
            lines.push("Waiting to pair:".to_owned());
            for device in pending {
                let left = crate::network::PAIRING_EXPIRES.as_secs()
                    .saturating_sub(device["ageSeconds"].as_u64().unwrap_or(0));
                lines.push(format!(
                    "  {}  {} ({}), expires in {} min  — `ambra approve {}`",
                    device["code"].as_str().unwrap_or("?"),
                    device["clientName"].as_str().unwrap_or("?"),
                    device["address"].as_str().unwrap_or("?"),
                    left.div_ceil(60),
                    device["code"].as_str().unwrap_or("?"),
                ));
            }
        }
        _ => lines.push("No devices are waiting to pair.".into()),
    }
    match pairing["paired"].as_array() {
        Some(paired) if !paired.is_empty() => {
            lines.push(String::new());
            lines.push("Paired:".into());
            for device in paired {
                lines.push(format!(
                    "  {}  (ID {})",
                    device["name"].as_str().unwrap_or("?"),
                    device["id"].as_str().unwrap_or("?")
                ));
            }
        }
        _ => {}
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_command_shows_only_its_own_help() {
        let settings = help_for(&["set", "nonsense"]);
        assert!(settings.contains("ambra set bind <address>"));
        assert!(!settings.contains("ambra approve"));
        assert_eq!(help_for(&["nonsense"]), HELP);
        assert!(HELP.lines().filter(|line| line.starts_with("    ambra ")).all(|line| line.len() < 110));
    }

    #[tokio::test]
    async fn removed_commands_are_rejected() {
        for command in [
            "config set bind local",
            "network diagnose",
            "pair list",
            "spotify soloist key",
            "spotify soloist pair",
        ] {
            let arguments = command.split_whitespace().map(str::to_owned).collect();
            let error = run(arguments).await.unwrap_err();
            assert!(error.starts_with(&format!("Unknown command `{command}`.")));
        }
    }

    #[test]
    fn starting_is_explicit_and_serve_is_foreground() {
        assert!(matches!(parse(vec![]).unwrap(), Command::Run(words) if words == ["help"]));
        for name in ["start", "serve"] {
            let parsed = parse(vec![name.into()]).unwrap();
            assert!(matches!(
                parsed,
                Command::Start { bind: None }
                    | Command::Serve {
                        bind: None,
                        tray: false
                    }
            ));
            let parsed =
                parse(vec![name.into(), "--bind".into(), "127.0.0.1:39147".into()]).unwrap();
            assert!(
                matches!(parsed, Command::Start { bind: Some(address) } | Command::Serve { bind: Some(address), tray: false } if address == "127.0.0.1:39147")
            );
            assert!(parse(vec![name.into(), "--bind".into()]).is_err());
            assert!(parse(vec![name.into(), "--bind".into(), "invalid".into()]).is_err());
        }
        assert!(matches!(
            parse(vec!["serve".into(), "--tray".into()]).unwrap(),
            Command::Serve { tray: true, .. }
        ));
    }
}
