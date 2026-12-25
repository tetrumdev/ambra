//! Spotify commands invoked by `ambra spotify ...` through AMBRA_SERVER_URL.
use serde_json::{Value, json};
use std::time::Duration;

pub async fn run(words: &[String]) -> Result<String, String> {
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["status"] => pretty(local("GET", "/api/spotify/playback/status", None).await?),
        ["connect", "authorize", client_id] => {
            println!("Complete Spotify Web API authorization in the server's browser.");
            local("POST", "/api/local/spotify/connect/authorize", Some(json!({"clientId": client_id}))).await?;
            Ok("Spotify Web API access is connected.".into())
        }
        ["soloist", "setup"] => setup_soloist().await,
        ["soloist", "driver", "setup"] => setup_windows_driver().await,
        ["soloist", "disable"] => pretty(local("POST", "/api/local/spotify/playback", Some(json!({"losslessEnabled": false, "downloadConsent": false}))).await?),
        ["soloist", action @ ("reset" | "check" | "sign-out")] => pretty(local("POST", &format!("/api/local/spotify/soloist/{action}"), None).await?),
        _ => Err("Usage: ambra spotify status|connect authorize <client-id>|soloist setup|soloist driver setup|soloist disable|soloist reset|soloist check|soloist sign-out".into()),
    }
}
fn pretty(value: Value) -> Result<String, String> {
    serde_json::to_string_pretty(&value).map_err(|error| error.to_string())
}
fn local_url(path: &str) -> String {
    let root =
        std::env::var("AMBRA_SERVER_URL").unwrap_or_else(|_| "http://127.0.0.1:38147".into());
    format!("{}{path}", root.trim_end_matches('/'))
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
    println!(
        "Generate a personal Soloist API key at https://developer.spotify.com/dashboard/soloist"
    );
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
        return Err(
            "Soloist was disabled during setup. Run `ambra spotify soloist setup` to retry.".into(),
        );
    }
    if status["build"].is_null() || status["state"] == "expired" {
        let reason = status["error"]["message"]
            .as_str()
            .unwrap_or("Soloist installation did not finish.");
        return Err(format!(
            "{reason} Run `ambra spotify soloist setup` to retry."
        ));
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
    let result = local("POST", "/api/local/spotify/soloist/driver", None).await?;
    local("POST", "/api/local/spotify/soloist/check", None).await?;
    Ok(result["message"]
        .as_str()
        .unwrap_or("Windows audio driver setup completed.")
        .to_owned())
}

#[cfg(not(target_os = "windows"))]
async fn setup_windows_driver() -> Result<String, String> {
    Err("The optional audio driver is needed only on a Windows Ambra Server".into())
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
