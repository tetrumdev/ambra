//! Provider-neutral device and transport contract for the volume menu.
pub mod spotify;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Transfer {
        device_id: String,
    },
    Play,
    Pause,
    Previous,
    Next,
    Seek {
        position_ms: u32,
    },
    Volume {
        percent: u8,
    },
    Shuffle {
        enabled: bool,
    },
    Repeat {
        mode: RepeatMode,
    },
    Queue {
        uri: String,
    },
    Start {
        uri: String,
        position_ms: Option<u32>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum RepeatMode {
    Off,
    Context,
    Track,
}

impl RepeatMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Context => "context",
            Self::Track => "track",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Controls {
    volume_percent: Option<u8>,
    supports_volume: bool,
    shuffle: Option<bool>,
    repeat: Option<RepeatMode>,
    disallowed: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    id: String,
    name: String,
    local: bool,
    can_transfer: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    requires_activation: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    restricted: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    discovery_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playback {
    pub title: String,
    pub position_ms: u32,
    pub duration_ms: u32,
    pub playing: bool,
    pub buffering: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: ConnectionState,
    devices: Vec<Device>,
    active_device_id: Option<String>,
    playback: Option<Playback>,
    error: Option<String>,
    controls: Controls,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    web_authorization_required: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    #[default]
    SignedOut,
    Connecting,
    Ready,
}

mod audio;
