//! Paths and loopback addressing shared by the server and the desktop manager.
use std::{
    env,
    net::{IpAddr, Ipv6Addr, SocketAddr},
    path::PathBuf,
};

pub const APP_ID: &str = "com.tetrum.ambra";
pub const NETWORK_IDENTITY_FILE: &str = "network-identity.key";

pub fn configured(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn config_directory() -> PathBuf {
    if let Some(directory) = configured("AMBRA_CONFIG_DIR") {
        return directory;
    }

    #[cfg(target_os = "windows")]
    if let Some(directory) = env::var_os("APPDATA") {
        return PathBuf::from(directory).join(APP_ID).join("config");
    }

    #[cfg(target_os = "macos")]
    if let Some(directory) = env::var_os("HOME") {
        return PathBuf::from(directory)
            .join("Library/Application Support")
            .join(APP_ID)
            .join("config");
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(directory) = env::var_os("XDG_CONFIG_HOME") {
            return PathBuf::from(directory).join("ambra");
        }
        if let Some(directory) = env::var_os("HOME") {
            return PathBuf::from(directory).join(".config/ambra");
        }
    }

    env::temp_dir().join("ambra/config")
}

pub fn data_directory() -> PathBuf {
    if let Some(directory) = configured("AMBRA_DATA_DIR") {
        return directory;
    }

    #[cfg(target_os = "windows")]
    if let Some(directory) = env::var_os("APPDATA") {
        return PathBuf::from(directory).join(APP_ID).join("data");
    }

    #[cfg(target_os = "macos")]
    if let Some(directory) = env::var_os("HOME") {
        return PathBuf::from(directory)
            .join("Library/Application Support")
            .join(APP_ID)
            .join("data");
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(directory) = env::var_os("XDG_DATA_HOME") {
            return PathBuf::from(directory).join("ambra");
        }
        if let Some(directory) = env::var_os("HOME") {
            return PathBuf::from(directory).join(".local/share/ambra");
        }
    }

    env::temp_dir().join("ambra/data")
}

pub fn loopback(address: SocketAddr) -> SocketAddr {
    if address.ip().is_loopback() {
        return address;
    }
    if address.ip() == IpAddr::V6(Ipv6Addr::UNSPECIFIED) {
        return SocketAddr::new(Ipv6Addr::LOCALHOST.into(), address.port());
    }
    SocketAddr::from(([127, 0, 0, 1], address.port()))
}
