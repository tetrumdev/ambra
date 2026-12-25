//! The plugin's own directories. The server names them and keeps each plugin's apart.
use std::{env, fs, io::Write, path::{Path, PathBuf}};

pub const CONFIG_DIR: &str = "AMBRA_PLUGIN_CONFIG_DIR";
pub const DATA_DIR: &str = "AMBRA_PLUGIN_DATA_DIR";
pub const CACHE_DIR: &str = "AMBRA_PLUGIN_CACHE_DIR";

pub fn config_path(filename: &str) -> PathBuf {
    path_in(CONFIG_DIR, filename)
}

pub fn data_path(filename: &str) -> PathBuf {
    path_in(DATA_DIR, filename)
}

pub fn cache_path(filename: &str) -> PathBuf {
    path_in(CACHE_DIR, filename)
}

fn path_in(variable: &str, filename: &str) -> PathBuf {
    let directory = env::var_os(variable).filter(|value| !value.is_empty()).map_or_else(
        // Only tests run without a server. Never fall back to a directory with real accounts in it.
        || env::temp_dir().join(format!("ambra-plugin-{}", std::process::id())).join(variable),
        PathBuf::from,
    );
    let path = directory.join(filename);
    if let Some(parent) = path.parent()
        && let Err(error) = fs::create_dir_all(parent)
    {
        eprintln!("Could not create {}: {error}", parent.display());
    }
    path
}

/// Replaces `path` in one step, readable by this user only.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("The settings file has no directory")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| format!("Could not save {}: {error}", path.display()))
}
