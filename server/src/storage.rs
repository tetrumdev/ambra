use std::{
    env, fs,
    path::PathBuf,
};

use crate::server_paths::{config_directory, configured, data_directory};
#[cfg(any(target_os = "windows", target_os = "macos"))]
use crate::server_paths::APP_ID;

pub fn config_path(filename: &str) -> PathBuf {
    path_in(config_directory(), filename, "config")
}

pub fn data_path(filename: &str) -> PathBuf {
    path_in(data_directory(), filename, "data")
}

pub fn cache_path(filename: &str) -> PathBuf {
    path_in(cache_directory(), filename, "cache")
}

/// A directory (created on demand) inside the cache root.
pub fn cache_subdirectory(name: &str) -> PathBuf {
    let directory = cache_directory().join(name);
    if let Err(error) = fs::create_dir_all(&directory) {
        eprintln!(
            "Could not create Ambra cache directory {}: {error}",
            directory.display()
        );
    }
    directory
}

fn path_in(directory: PathBuf, filename: &str, kind: &str) -> PathBuf {
    let path = directory.join(filename);
    let parent = path.parent().unwrap_or(&directory);
    if let Err(error) = fs::create_dir_all(parent) {
        eprintln!(
            "Could not create Ambra {kind} directory {}: {error}",
            parent.display()
        );
    }
    path
}

fn cache_directory() -> PathBuf {
    if let Some(directory) = configured("AMBRA_CACHE_DIR") {
        return directory;
    }

    #[cfg(target_os = "windows")]
    if let Some(directory) = env::var_os("LOCALAPPDATA") {
        return PathBuf::from(directory).join(APP_ID).join("cache");
    }

    #[cfg(target_os = "macos")]
    if let Some(directory) = env::var_os("HOME") {
        return PathBuf::from(directory)
            .join("Library/Caches")
            .join(APP_ID)
            .join("server");
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(directory) = env::var_os("XDG_CACHE_HOME") {
            return PathBuf::from(directory).join("ambra");
        }
        if let Some(directory) = env::var_os("HOME") {
            return PathBuf::from(directory).join(".cache/ambra");
        }
    }

    env::temp_dir().join("ambra/cache")
}

#[cfg(test)]
mod tests {
    use super::{cache_path, config_path, data_path};

    #[test]
    fn storage_kinds_use_distinct_directories() {
        let config = config_path("session.json");
        let data = data_path("library.json");
        let cache = cache_path("metadata.json");

        assert_ne!(config.parent(), data.parent());
        assert_ne!(data.parent(), cache.parent());
        assert_ne!(config.parent(), cache.parent());
    }
}
