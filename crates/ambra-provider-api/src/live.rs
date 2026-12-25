//! A provider's optional live renderer: audio captured as it plays, one track at a time, for
//! sources that can't be fetched as a file. The server's session keeps the queue and position.
use serde::{Deserialize, Serialize};

pub use ambra_shared::live_pcm::StreamInfo;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveStatus {
    /// The listener turned this renderer on.
    pub enabled: bool,
    /// It could start a track right now.
    pub ready: bool,
    /// What the apps show for a track played this way, and for one of this provider's played the
    /// ordinary way: a JSON object added to the output's own report, unread by the server.
    pub live_quality: serde_json::Value,
    pub ordinary_quality: serde_json::Value,
    /// The stream whose capture rate just changed; the server reloads it instead of giving up on it.
    pub rate_changed_stream: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveReserve {
    pub track_id: String,
    pub generation: u64,
    /// The output that may open the stream.
    pub endpoint: String,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    /// Start again even if this track is already rendering.
    pub restart: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePreload {
    pub current_stream_id: String,
    /// The next track and its duration; none drops a prepared one.
    pub track: Option<(String, f64)>,
    pub generation: u64,
    pub endpoint: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePromote {
    pub stream_id: String,
    pub track_id: String,
    pub generation: u64,
    pub endpoint: String,
}
