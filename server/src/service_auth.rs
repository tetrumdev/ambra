//! Explicit sign-out survives restarts, including installations with environment tokens.
use ambra_provider_api::ProviderId;
use std::io;

pub fn disconnected(provider: &str) -> bool {
    provider.parse::<ProviderId>().is_ok()
        && crate::storage::config_path(&format!("{provider}-disconnected")).is_file()
}

pub fn set_disconnected(provider: &str, disconnected: bool) -> io::Result<()> {
    provider.parse::<ProviderId>().map_err(io::Error::other)?;
    let path = crate::storage::config_path(&format!("{provider}-disconnected"));
    if disconnected { std::fs::write(path, b"signed out") } else { remove(path) }
}

fn remove(path: impl AsRef<std::path::Path>) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
