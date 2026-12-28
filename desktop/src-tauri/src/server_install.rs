//! Installs the independent server from the release matching this desktop version.
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const RELEASES: &str = "https://github.com/tetrumdev/ambra/releases/download";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCommand {
    path: String,
    pub(crate) installed: bool,
    /// False when this platform has no published server build.
    available: bool,
}

/// The release asset name CI uploads for this computer, if there is one.
fn asset_name() -> Option<&'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("ambra-server-aarch64-apple-darwin")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("ambra-server-x86_64-apple-darwin")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("ambra-server-x86_64-pc-windows-msvc.exe")
    } else {
        None
    }
}

/// A per-user directory, so installing never needs administrator rights.
fn install_dir() -> Result<PathBuf, String> {
    if cfg!(windows) {
        dirs::data_local_dir().map(|dir| dir.join("Ambra").join("bin"))
    } else {
        dirs::home_dir().map(|dir| dir.join(".local").join("bin"))
    }
    .ok_or_else(|| "Could not find this user's home directory".into())
}

fn command_path() -> Result<PathBuf, String> {
    Ok(install_dir()?.join(if cfg!(windows) { "ambra.exe" } else { "ambra" }))
}

pub(crate) fn installed_path() -> Option<PathBuf> {
    let preferred = command_path().ok();
    let executable = if cfg!(windows) { "ambra.exe" } else { "ambra" };
    preferred
        .into_iter()
        .chain(
            std::env::var_os("PATH")
                .into_iter()
                .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(executable)),
        )
        .chain(dirs::home_dir().map(|dir| dir.join(".cargo").join("bin").join(executable)))
        .find(|path| path.is_file())
}

#[tauri::command]
pub fn server_command_status() -> Result<ServerCommand, String> {
    let installed = installed_path();
    let path = installed.clone().map_or_else(command_path, Ok)?;
    Ok(ServerCommand {
        installed: installed.is_some(),
        path: path.display().to_string(),
        available: asset_name().is_some(),
    })
}

#[tauri::command]
pub async fn install_server_command(app: AppHandle) -> Result<ServerCommand, String> {
    let _install = INSTALL.lock().await;
    let asset = asset_name().ok_or("No server build is published for this computer")?;
    let url = format!("{RELEASES}/v{}/{asset}", app.package_info().version);
    tauri::async_runtime::spawn_blocking(move || install(&url))
        .await
        .map_err(|error| error.to_string())??;
    // Adds `ambra` to new terminals. Servers before 0.7.1 don't know how, and work without it.
    #[cfg(windows)]
    let _ = crate::server_admin::run_server(&["install"], None).await;
    server_command_status()
}

fn install(url: &str) -> Result<(), String> {
    let response = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .and_then(|client| client.get(url).send())
        .and_then(|response| response.error_for_status())
        .map_err(|error| format!("Could not download the server: {error}"))?;
    let bytes = response
        .bytes()
        .map_err(|error| format!("Could not download the server: {error}"))?;

    let destination = command_path()?;
    let dir = destination.parent().ok_or("Invalid install directory")?;
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create {}: {error}", dir.display()))?;
    let partial = destination.with_extension("download");
    write_executable(&partial, &bytes)?;
    // A running server keeps its old file; Windows only lets a running executable be renamed.
    let previous = destination.with_extension("old");
    let _ = fs::remove_file(&previous);
    if destination.exists() {
        fs::rename(&destination, &previous)
            .map_err(|error| format!("Could not replace the installed server: {error}"))?;
    }
    if let Err(error) = fs::rename(&partial, &destination) {
        if previous.exists() {
            fs::rename(&previous, &destination).map_err(|restore| {
                format!(
                    "Could not install the server ({error}) or restore its executable ({restore})"
                )
            })?;
        }
        return Err(format!("Could not install the server: {error}"));
    }
    let _ = fs::remove_file(&previous);
    Ok(())
}

fn write_executable(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::File::create(path)
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .map_err(|error| format!("Could not make the server executable: {error}"))?;
    }
    Ok(())
}
