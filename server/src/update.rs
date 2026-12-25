//! Replaces the installed server with the latest GitHub release build, then restarts it:
//! `ambra update` on the server's computer, or `/api/local/update` from a paired device.

use std::{path::{Path, PathBuf}, process::{Command, Stdio}, time::Duration};

use serde_json::{Value, json};

/// Set for the background server by `ambra start`: the installed executable it was copied
/// from, which is what an update has to replace.
pub const SOURCE: &str = "AMBRA_SERVER_SOURCE";
const CURRENT: &str = env!("CARGO_PKG_VERSION");

const LATEST: &str = "https://api.github.com/repos/tetrumdev/ambra-server/releases/latest";

/// The release asset built for this platform, if the release workflow publishes one.
fn asset_name() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("ambra-server-x86_64-pc-windows-msvc.exe"),
        ("macos", "aarch64") => Some("ambra-server-aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("ambra-server-x86_64-apple-darwin"),
        ("linux", "x86_64") if cfg!(target_env = "gnu") => Some("ambra-server-x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") if cfg!(target_env = "gnu") => Some("ambra-server-aarch64-unknown-linux-gnu"),
        _ => None,
    }
}

fn version(text: &str) -> Vec<u64> {
    text.trim_start_matches('v').split('.').map(|part| part.parse().unwrap_or(0)).collect()
}

fn client() -> Result<reqwest::Client, String> {
    crate::http_client::builder()
        .user_agent(concat!("ambra-server/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())
}

async fn latest(client: &reqwest::Client) -> Result<(String, Value), String> {
    let release: Value = client.get(LATEST).send().await
        .and_then(|response| response.error_for_status())
        .map_err(|e| format!("Could not check for updates: {e}"))?
        .json().await.map_err(|e| e.to_string())?;
    let tag = release["tag_name"].as_str().ok_or("The latest release has no tag")?.trim_start_matches('v').to_owned();
    Ok((tag, release))
}

/// Installs the latest release over `executable` and returns its version, or None when this
/// build is already the latest.
async fn install(executable: &Path) -> Result<Option<String>, String> {
    let name = asset_name().ok_or("No release build is published for this platform; build from source.")?;
    let client = client()?;
    let (tag, release) = latest(&client).await?;
    if version(&tag) <= version(CURRENT) { return Ok(None); }
    let asset = release["assets"].as_array().into_iter().flatten()
        .find(|asset| asset["name"] == name)
        .ok_or_else(|| format!("Release {tag} has no {name}"))?;
    let url = asset["browser_download_url"].as_str().ok_or("The release asset has no download link")?;
    let bytes = client.get(url).send().await
        .and_then(|response| response.error_for_status())
        .map_err(|e| format!("Download failed: {e}"))?
        .bytes().await.map_err(|e| format!("Download failed: {e}"))?;
    if asset["size"].as_u64() != Some(bytes.len() as u64) {
        return Err("Download was incomplete; nothing was changed.".into());
    }
    replace(executable, &bytes).map_err(|e| format!("Could not replace {}: {e}", executable.display()))?;
    Ok(Some(tag))
}

/// `ambra update`.
pub async fn run() -> Result<String, String> {
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let Some(tag) = install(&executable).await? else {
        return Ok(format!("Ambra server {CURRENT} is up to date."));
    };
    let mut message = format!("Updated Ambra server {CURRENT} to {tag}.");
    if crate::server_process::stop_running().await? {
        message += &format!("\n{}", crate::server_process::start(None).await?);
    }
    Ok(message)
}

/// Why the running server can't update itself, if it can't.
fn blocked() -> Option<&'static str> {
    if asset_name().is_none() {
        Some("No release build is published for this server's platform. Build it from source to update it.")
    } else if std::env::var_os(SOURCE).is_none() {
        Some("This server wasn't started with `ambra start`. Run `ambra update` on its computer.")
    } else {
        None
    }
}

/// What the running server can update to.
pub async fn check() -> Result<Value, String> {
    let (tag, _) = latest(&client()?).await?;
    Ok(json!({ "version": CURRENT, "available": version(&tag) > version(CURRENT), "latest": tag, "blocked": blocked() }))
}

/// Updates the running server. Answers once the new build is in place; the new build then
/// stops this server and starts itself.
pub async fn install_and_restart() -> Result<Value, String> {
    static UPDATING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _updating = UPDATING.try_lock().map_err(|_| "An update is already being installed.")?;
    if let Some(reason) = blocked() { return Err(reason.into()); }
    let source = PathBuf::from(std::env::var_os(SOURCE).unwrap_or_default());
    let Some(tag) = install(&source).await? else { return Ok(json!({ "version": CURRENT })); };
    let mut command = Command::new(&source);
    // This server runs as `serve --tray [--bind <address>]`: keep listening on the same address.
    command.arg("restart").args(std::env::args().skip(3)).stdin(Stdio::null());
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000 | 0x0000_0200); // no console; own process group
    }
    command.spawn().map_err(|e| format!("Installed {tag}, but could not restart the server: {e}"))?;
    Ok(json!({ "version": tag }))
}

/// Swaps in the new build. A running executable can't be overwritten on Windows, but it
/// can be renamed, so the old one is moved aside and removed on the next update.
fn replace(executable: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let new = executable.with_extension("new");
    let old = executable.with_extension("old");
    let _ = std::fs::remove_file(&old);
    std::fs::write(&new, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755))?;
    }
    std::fs::rename(executable, &old)?;
    if let Err(error) = std::fs::rename(&new, executable) {
        let _ = std::fs::rename(&old, executable);
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::version;

    #[test]
    fn compares_release_tags_numerically() {
        assert!(version("v0.6.10") > version("0.6.9"));
        assert!(version("v0.6.1") <= version("0.6.1"));
        assert!(version("v1.0.0") > version("0.9.9"));
    }
}
