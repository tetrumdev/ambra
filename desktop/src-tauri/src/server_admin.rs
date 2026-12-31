//! Administration of the server on this computer, independent of the selected playback server.

use crate::{server_install, server_paths};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    net::{IpAddr, SocketAddr},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

static CHANGE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    installation: server_install::ServerCommand,
    config: Option<Value>,
    configuration_error: Option<String>,
    windows: bool,
}

/// A music service's ID, which goes into the server's paths: lowercase letters, digits and `-`.
#[derive(Deserialize)]
#[serde(try_from = "String")]
pub struct Provider(String);
impl TryFrom<String> for Provider {
    type Error = &'static str;
    fn try_from(id: String) -> Result<Self, Self::Error> {
        let valid = id.len() <= 31
            && id.starts_with(|first: char| first.is_ascii_lowercase())
            && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
        valid.then_some(Self(id)).ok_or("Invalid music service")
    }
}
impl Provider {
    fn slug(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderChange {
    Install,
    Enable,
    Disable,
    Update,
    Rollback,
    Restart,
    Uninstall,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case", tag = "type")]
pub enum Action {
    Start,
    Stop,
    Restart,
    Update,
    SaveConfig {
        change: Value,
    },
    Network,
    Identity,
    Pairing,
    PairingLink,
    Approve {
        code: String,
    },
    Deny {
        code: String,
    },
    Revoke {
        client: String,
    },
    Friends,
    InviteFriend {
        /// Passed on as it is: leaving `hours` out and setting it to null differ.
        invite: Value,
    },
    RemoveFriend {
        id: String,
    },
    ServiceStatus,
    Providers,
    ManageProvider {
        provider: Provider,
        change: ProviderChange,
    },
    SignIn {
        provider: Provider,
    },
    CompleteSignIn {
        provider: Provider,
        #[serde(rename = "callbackUrl")]
        callback_url: String,
        #[serde(rename = "attemptId")]
        attempt_id: String,
    },
    CancelSignIn {
        provider: Provider,
        #[serde(rename = "attemptId")]
        attempt_id: String,
    },
    SignOut {
        provider: Provider,
    },
    SpotifyConnect {
        #[serde(rename = "clientId")]
        client_id: String,
    },
    SpotifyStatus,
    SoloistSetup {
        #[serde(rename = "apiKey")]
        api_key: Option<String>,
    },
    SoloistPair,
    SoloistCheck,
    SoloistReset,
    SoloistSignOut,
    SoloistDisable,
    SoloistDriver,
}

fn read_json(path: &Path) -> Option<Value> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

pub(crate) fn local_address() -> SocketAddr {
    let default = SocketAddr::from(([127, 0, 0, 1], 38147));
    let configured = std::env::var("AMBRA_SERVER_ADDRESS")
        .ok()
        .and_then(|value| {
            let value = value.trim();
            value
                .parse()
                .ok()
                .or_else(|| {
                    value
                        .parse::<IpAddr>()
                        .ok()
                        .map(|ip| SocketAddr::new(ip, default.port()))
                })
                .or_else(|| {
                    matches!(
                        value.to_ascii_lowercase().as_str(),
                        "lan" | "network" | "all" | "local" | "localhost"
                    )
                    .then_some(default)
                })
        });
    let address = configured
        .or_else(|| {
            read_json(&server_paths::data_directory().join("server-runtime.json"))?["address"]
                .as_str()?
                .parse()
                .ok()
        })
        .or_else(|| {
            read_json(&server_paths::config_directory().join("server.json"))?["bind"]
                .as_str()?
                .parse()
                .ok()
        })
        .unwrap_or(default);
    server_paths::loopback(address)
}

/// None means the loopback listener refused the connection. Timeouts and HTTP errors are
/// surfaced so operations don't edit the offline config while a server might still own it.
async fn request(
    method: Method,
    path: &str,
    body: Option<Value>,
    seconds: u64,
) -> Result<Option<Value>, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(seconds))
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.request(method, format!("http://{}{path}", local_address()));
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) if error.is_connect() && !error.is_timeout() => return Ok(None),
        Err(error) if error.is_timeout() => return Err(
            "The local server took too long to respond. Refresh its status before trying again."
                .into(),
        ),
        Err(error) => return Err(error.without_url().to_string()),
    };
    let status = response.status();
    // A server from before services could be installed doesn't describe them.
    let undescribed = status == StatusCode::NOT_FOUND && path == "/api/providers";
    if status == StatusCode::NO_CONTENT || undescribed {
        return Ok(Some(Value::Null));
    }
    let value = response.json::<Value>().await;
    if status.is_success() {
        value
            .map(Some)
            .map_err(|_| "The local Ambra server returned an unreadable response.".into())
    } else {
        Err(value.ok().and_then(|value| value["error"].as_str().map(str::to_owned))
            .unwrap_or_else(|| if status == StatusCode::NOT_FOUND {
                "This Ambra server does not support that control. Install the latest build and restart the server.".into()
            } else { format!("The local server answered {status}.") }))
    }
}

pub(crate) async fn run_server(args: &[&str], input: Option<Value>) -> Result<String, String> {
    let path = server_install::installed_path()
        .ok_or("Download the Ambra server before using this control.")?;
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = Command::new(path);
        command
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("Could not open the Ambra server: {error}"))?;
        if let Some((mut stdin, value)) = child.stdin.take().zip(input) {
            let bytes = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
            stdin.write_all(&bytes).map_err(|error| error.to_string())?;
        }
        let output = child
            .wait_with_output()
            .map_err(|error| error.to_string())?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.starts_with("Unknown command") || stderr.contains("USAGE:") {
                return Err(
                    "Install the latest Ambra server to edit settings while it is stopped.".into(),
                );
            }
            Err(stderr.trim().to_owned())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn offline_config(change: Option<Value>) -> Result<Value, String> {
    let output = if change.is_some() {
        run_server(&["desktop-config", "save"], change).await?
    } else {
        run_server(&["desktop-config"], None).await?
    };
    serde_json::from_str(&output)
        .map_err(|_| "Install the latest Ambra server to edit settings while it is stopped.".into())
}

#[tauri::command]
pub async fn local_server_overview() -> Result<Overview, String> {
    let installation = server_install::server_command_status()?;
    let (config, configuration_error) =
        match request(Method::GET, "/api/local/config", None, 5).await? {
            Some(config) => (Some(config), None),
            None if installation.installed => match offline_config(None).await {
                Ok(config) => (Some(config), None),
                Err(error) => (None, Some(error)),
            },
            None => (None, None),
        };
    Ok(Overview {
        installation,
        config,
        configuration_error,
        windows: cfg!(windows),
    })
}

async fn stop() -> Result<(), String> {
    if request(Method::POST, "/api/local/stop", None, 5)
        .await?
        .is_none()
    {
        return Ok(());
    }
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(server_paths::data_directory().join("server.lock"))
        .map_err(|error| {
            format!("Could not check whether the server finished stopping: {error}")
        })?;
    for _ in 0..150 {
        if lock.try_lock().is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("The Ambra server is still stopping. Wait a moment and refresh its status.".into())
}

#[tauri::command]
pub async fn local_server_action(action: Action) -> Result<Value, String> {
    use Action::*;
    // Keep shutdown, restart, startup and offline writes ordered across app windows.
    match action {
        Start | Stop | Restart | Update | SaveConfig { .. } => {
            let _change = CHANGE.lock().await;
            match action {
                SaveConfig { change } => {
                    return match request(
                        Method::POST,
                        "/api/local/config",
                        Some(change.clone()),
                        10,
                    )
                    .await?
                    {
                        Some(config) => Ok(config),
                        None => offline_config(Some(change)).await,
                    };
                }
                Stop => {
                    stop().await?;
                }
                Update => {
                    // Stopped first: an older installed server can't restart itself cleanly.
                    let running = request(Method::GET, "/api/local/config", None, 5)
                        .await?
                        .is_some();
                    if running {
                        stop().await?;
                    }
                    let updated = run_server(&["update"], None).await;
                    if running {
                        run_server(&["start"], None).await?;
                    }
                    return updated.map(Value::String);
                }
                Start | Restart => {
                    if matches!(action, Restart) {
                        server_install::installed_path()
                            .ok_or("Install Ambra Server before restarting it.")?;
                        stop().await?;
                    }
                    run_server(&["start"], None).await?;
                }
                _ => unreachable!(),
            }
            return Ok(Value::Null);
        }
        Identity => {
            return if let Some(status) = request(Method::GET, "/api/local/network", None, 5).await?
            {
                Ok(status["publicKey"].clone())
            } else {
                run_server(&["network", "identity"], None)
                    .await
                    .map(Value::String)
            };
        }
        _ => {}
    }
    let (method, path, body, seconds) = match action {
        Network => (Method::GET, "/api/local/network".into(), None, 5),
        Pairing => (Method::GET, "/api/local/pairing".into(), None, 5),
        PairingLink => (Method::GET, "/api/local/pairing/qr".into(), None, 5),
        Approve { code } => (
            Method::POST,
            "/api/local/pairing/approve".into(),
            Some(json!({ "code": code })),
            10,
        ),
        Deny { code } => (
            Method::POST,
            "/api/local/pairing/deny".into(),
            Some(json!({ "code": code })),
            10,
        ),
        Revoke { client } => (
            Method::POST,
            "/api/local/pairing/revoke".into(),
            Some(json!({ "client": client })),
            10,
        ),
        Friends => (Method::GET, "/api/local/friends".into(), None, 5),
        InviteFriend { invite } => (
            Method::POST,
            "/api/local/friends/invite".into(),
            Some(invite),
            30,
        ),
        RemoveFriend { id } => (
            Method::POST,
            "/api/local/friends/remove".into(),
            Some(json!({ "id": id })),
            10,
        ),
        ServiceStatus => (Method::GET, "/api/auth/status".into(), None, 10),
        Providers => (Method::GET, "/api/providers".into(), None, 10),
        ManageProvider { provider, change } => {
            let (path, body) = match change {
                ProviderChange::Install => ("install".into(), Some(json!({ "id": provider.slug() }))),
                ProviderChange::Enable => (format!("{}/enable", provider.slug()), None),
                ProviderChange::Disable => (format!("{}/disable", provider.slug()), None),
                ProviderChange::Update => (format!("{}/update", provider.slug()), None),
                ProviderChange::Rollback => (format!("{}/rollback", provider.slug()), None),
                ProviderChange::Restart => (format!("{}/restart", provider.slug()), None),
                ProviderChange::Uninstall => (format!("{}/uninstall", provider.slug()), None),
            };
            (Method::POST, format!("/api/local/providers/{path}"), body, 360)
        }
        SignIn { provider } => (
            Method::POST,
            format!("/api/auth/{}/start?browser=true", provider.slug()),
            None,
            30,
        ),
        CompleteSignIn {
            provider,
            callback_url,
            attempt_id,
        } => (
            Method::POST,
            format!("/api/auth/{}/complete", provider.slug()),
            Some(json!({ "callbackUrl": callback_url, "attemptId": attempt_id })),
            45,
        ),
        CancelSignIn {
            provider,
            attempt_id,
        } => (
            Method::POST,
            format!("/api/auth/{}/cancel", provider.slug()),
            Some(json!({ "attemptId": attempt_id })),
            10,
        ),
        SignOut { provider } => (
            Method::POST,
            format!("/api/auth/{}/disconnect", provider.slug()),
            None,
            30,
        ),
        SpotifyConnect { client_id } => (
            Method::POST,
            "/api/local/spotify/connect/authorize".into(),
            Some(json!({ "clientId": client_id })),
            180,
        ),
        SpotifyStatus => (Method::GET, "/api/spotify/playback/status".into(), None, 10),
        SoloistSetup { api_key } => (
            Method::POST,
            "/api/local/spotify/playback?waitForInstall=true".into(),
            Some(json!({ "losslessEnabled": true, "downloadConsent": true, "apiKey": api_key })),
            360,
        ),
        SoloistPair => (
            Method::POST,
            "/api/local/spotify/soloist/pair".into(),
            None,
            30,
        ),
        SoloistCheck => (
            Method::POST,
            "/api/local/spotify/soloist/check".into(),
            None,
            10,
        ),
        SoloistReset => (
            Method::POST,
            "/api/local/spotify/soloist/reset".into(),
            None,
            30,
        ),
        SoloistSignOut => (
            Method::POST,
            "/api/local/spotify/soloist/sign-out".into(),
            None,
            30,
        ),
        SoloistDisable => (
            Method::POST,
            "/api/local/spotify/playback".into(),
            Some(json!({ "losslessEnabled": false, "downloadConsent": false })),
            30,
        ),
        SoloistDriver => (
            Method::POST,
            "/api/local/spotify/soloist/driver".into(),
            None,
            360,
        ),
        _ => unreachable!(),
    };
    request(method, &path, body, seconds)
        .await?
        .ok_or_else(|| "Start the Ambra server on this computer to use this control.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_provider_is_a_plain_id_that_cannot_change_the_path() {
        let action = |id: &str| serde_json::from_value::<Action>(json!({ "type": "manage-provider", "provider": id, "change": "restart" }));
        assert!(action("spotify").is_ok() && action("my-service2").is_ok());
        for id in ["", "../stop", "a/b", "Tidal", "2fast", "a?b", &"a".repeat(32)] {
            assert!(action(id).is_err(), "{id}");
        }
    }
}
