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
    ambra providers list                         Music providers, installed or not
    ambra providers info <provider>              Everything known about one, with its last log lines
    ambra providers install <provider>           Install one from its publisher's latest release
    ambra providers install <source> --key <key> Install one this server doesn't know
    ambra providers update <provider>|--all      Install a newer version
    ambra providers rollback <provider>          Go back to the version before the last update
    ambra providers enable|disable <provider>    Turn one on or off, keeping its login
    ambra providers restart <provider>           Start one afresh
    ambra providers uninstall <provider>         Remove one with its login; your library stays
    ambra login <provider>                       Sign in on the server machine
    ambra login complete <provider>              Enter the callback URL securely
    ambra logout <provider>                      Remove a server provider account
    ambra services status                        Provider connection status
    ambra <provider> help                        A music provider's own commands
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
        ["login", "complete", provider] => {
            let name = provider_name(provider).await?;
            let callback = rpassword::prompt_password("Callback URL (hidden): ")
                .map_err(|_| "Could not read the callback URL securely")?;
            local(
                "POST",
                &format!("/api/auth/{provider}/complete"),
                Some(json!({ "callbackUrl": callback })),
            )
            .await?;
            Ok(format!("{name} connected on the server."))
        }
        ["login", provider] => {
            let name = provider_name(provider).await?;
            println!("Signing in to {name}. If a page opens in the server's browser, finish there.");
            let reply = local("POST", &format!("/api/auth/{provider}/start"), None).await?;
            Ok(match reply["loginUrl"].as_str() {
                Some(url) => format!("Open {url}\nAfter signing in, run `ambra login complete {provider}` and paste the callback URL."),
                None => format!("{name} is connected."),
            })
        }
        ["logout", provider] => {
            let name = provider_name(provider).await?;
            local("POST", &format!("/api/auth/{provider}/disconnect"), None).await?;
            Ok(format!("Signed out of {name} on the server."))
        }
        ["services", "status"] => Ok(providers().await?.iter().map(|provider| format!(
            "{:<12}{}",
            provider["name"].as_str().unwrap_or_default(),
            if provider["account"]["signedIn"] == true { "connected" } else { "not connected" }
        )).collect::<Vec<_>>().join("\n")),
        ["providers"] | ["providers", "list"] => Ok(providers().await?.iter().map(|provider| {
            let version = if provider["state"] == "notInstalled" { "" } else { provider["version"].as_str().unwrap_or_default() };
            let update = provider["availableVersion"].as_str().map(|version| format!("  update to {version} available")).unwrap_or_default();
            format!("{:<14}{:<10}{}{update}", provider["id"].as_str().unwrap_or_default(), version, state_label(provider))
        }).collect::<Vec<_>>().join("\n")),
        ["providers", "info", id] => {
            let mut provider = known_provider(id).await?;
            provider["log"] = local("GET", &format!("/api/local/providers/{id}/log"), None).await?;
            pretty(provider)
        }
        ["providers", "install", source, "--key", key] => install_provider(json!({ "source": source, "publicKey": key })).await,
        ["providers", "install", id] => install_provider(json!({ "id": id })).await,
        ["providers", "update", "--all"] => {
            let mut lines = Vec::new();
            for provider in providers().await?.iter().filter(|provider| provider["state"] != "notInstalled") {
                let id = provider["id"].as_str().unwrap_or_default();
                lines.push(manage_provider(id, "update").await.unwrap_or_else(|error| format!("{id}: {error}")));
            }
            Ok(if lines.is_empty() { "No providers are installed.".into() } else { lines.join("\n") })
        }
        ["providers", action @ ("update" | "rollback" | "enable" | "disable" | "restart" | "uninstall"), id] => manage_provider(id, action).await,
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
        [provider, rest @ ..] if provider.parse().ok().and_then(crate::plugins::install::executable).is_some() => {
            let executable = provider.parse().ok().and_then(crate::plugins::install::executable).ok_or("The provider isn't installed")?;
            // It asks its own questions and prints its own answers.
            let status = tokio::process::Command::new(executable).arg("cli").args(rest)
                .env("AMBRA_SERVER_URL", local_url("")).status().await.map_err(|error| error.to_string())?;
            std::process::exit(status.code().unwrap_or(1));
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

async fn providers() -> Result<Vec<Value>, String> {
    let mut answer = local("GET", "/api/providers", None).await?;
    match answer["providers"].take() {
        Value::Array(providers) => Ok(providers),
        _ => Err("This server is from before provider plugins. Update it with `ambra update`.".into()),
    }
}

async fn known_provider(id: &str) -> Result<Value, String> {
    let providers = providers().await?;
    let ids = providers.iter().filter_map(|provider| provider["id"].as_str()).collect::<Vec<_>>().join(", ");
    providers.iter().find(|provider| provider["id"] == id).cloned().ok_or_else(|| format!("There is no provider '{id}'. This server knows: {ids}"))
}

async fn provider_name(id: &str) -> Result<String, String> {
    Ok(known_provider(id).await?["name"].as_str().unwrap_or(id).to_owned())
}

fn state_label(provider: &Value) -> String {
    let label = match provider["state"].as_str().unwrap_or_default() {
        "notInstalled" => "not installed",
        "disabled" => "off",
        "backingOff" => "restarting after a crash",
        "failed" => "failing",
        "incompatible" => "incompatible",
        _ if provider["account"]["signedIn"] == true => "signed in",
        _ => "signed out",
    };
    provider["error"].as_str().map_or_else(|| label.to_owned(), |error| format!("{label}: {error}"))
}

async fn install_provider(request: Value) -> Result<String, String> {
    println!("Downloading and checking the provider.");
    let installed = local("POST", "/api/local/providers/install", Some(request)).await?;
    let id = installed["id"].as_str().unwrap_or_default();
    Ok(format!("Installed {} {}. Sign in with `ambra login {id}`.", provider_name(id).await?, installed["version"].as_str().unwrap_or_default()))
}

async fn manage_provider(id: &str, action: &str) -> Result<String, String> {
    let name = provider_name(id).await?;
    let answer = local("POST", &format!("/api/local/providers/{id}/{action}"), None).await?;
    let version = answer["version"].as_str().unwrap_or_default();
    Ok(match action {
        "update" => format!("{name} is at {version}, the latest version."),
        "rollback" => format!("{name} is back at {version}."),
        "enable" => format!("{name} is on."),
        "disable" => format!("{name} is off. Its login and your library are kept."),
        "restart" => format!("{name} was restarted."),
        _ => format!("Removed {name} and its login. Your library, playlists and history are kept."),
    })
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

fn local_url(path: &str) -> String {
    let address = crate::server_process::local_address();
    format!("http://{address}{path}")
}

/// A local-only API call; `Err` says whether the server is running at all.
pub(crate) async fn local(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(match path {
            // Signing in on this computer waits for a person.
            _ if path.starts_with("/api/auth/") && path.ends_with("/start") => 180,
            _ if path.starts_with("/api/local/providers/") => 900,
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
        if error.is_connect() || error.is_timeout() {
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
