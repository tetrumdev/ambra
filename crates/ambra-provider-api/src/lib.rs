//! The protocol between Ambra Server and its music provider plugins.
//!
//! A plugin is an executable that implements [`Provider`] and calls [`plugin::run`]. The server
//! starts it, then talks to it with [`host::Client`] over a Unix socket (a named pipe on
//! Windows). Control calls carry JSON; audio is the raw body of an HTTP response.
pub mod connect;
pub mod credits;
pub mod error;
pub mod host;
pub mod id;
pub mod live;
pub mod loudness;
pub mod manifest;
pub mod methods;
pub mod models;
pub mod playlists;
pub mod plugin;
pub mod range;
pub mod recommendations;
pub mod support;
mod transport;

pub use error::{Error, ErrorCode, Result};
pub use id::ProviderId;
pub use methods::Provider;

/// The protocol this crate speaks. A new major breaks older peers; a minor only adds.
pub const API: ApiVersion = ApiVersion { major: 1, minor: 0 };

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct ApiVersion {
    pub major: u32,
    pub minor: u32,
}

impl ApiVersion {
    /// Minor versions only add, so any two builds of one major can talk.
    pub fn compatible(self, other: Self) -> bool {
        self.major == other.major
    }
}

impl std::fmt::Display for ApiVersion {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}.{}", self.major, self.minor)
    }
}
