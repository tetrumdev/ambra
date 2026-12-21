//! `ambra update`: replaces this executable with the latest GitHub release build, then
//! restarts the background server if one was running.

use std::{path::Path, time::Duration};

const LATEST: &str = "https://api.github.com/repos/tetrumdev/ambra/releases/latest";

/// The release asset built for this platform, if the release workflow publishes one.
fn asset_name() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("ambra-server-x86_64-pc-windows-msvc.exe"),
        ("macos", "aarch64") => Some("ambra-server-aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("ambra-server-x86_64-apple-darwin"),
        _ => None,
    }
}

fn version(text: &str) -> Vec<u64> {
    text.trim_start_matches('v').split('.').map(|part| part.parse().unwrap_or(0)).collect()
}

pub async fn run() -> Result<String, String> {
    let name = asset_name().ok_or("No release build is published for this platform; build from source.")?;
    let client = crate::http_client::builder()
        .user_agent(concat!("ambra-server/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?;
    let release: serde_json::Value = client.get(LATEST).send().await
        .and_then(|response| response.error_for_status())
        .map_err(|e| format!("Could not check for updates: {e}"))?
        .json().await.map_err(|e| e.to_string())?;
    let tag = release["tag_name"].as_str().ok_or("The latest release has no tag")?;
    let current = env!("CARGO_PKG_VERSION");
    if version(tag) <= version(current) {
        return Ok(format!("Ambra server {current} is up to date."));
    }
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
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    replace(&executable, &bytes).map_err(|e| format!("Could not replace {}: {e}", executable.display()))?;

    let mut message = format!("Updated Ambra server {current} to {tag}.");
    if crate::cli::local("POST", "/api/local/stop", None).await.is_ok() {
        // `start` refuses while the old server still answers, so wait for it to exit.
        for _ in 0..100 {
            if crate::cli::local("GET", "/api/local/config", None).await.is_err_and(|e| e == crate::cli::NOT_RUNNING) { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        message += &format!("\n{}", crate::server_process::start(None).await?);
    }
    Ok(message)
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
