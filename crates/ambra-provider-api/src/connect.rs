//! Provider-neutral device and transport contract for the volume menu.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Transfer {
        device_id: String,
    },
    Disconnect,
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
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Context => "context",
            Self::Track => "track",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Controls {
    pub volume_percent: Option<u8>,
    pub supports_volume: bool,
    pub shuffle: Option<bool>,
    pub repeat: Option<RepeatMode>,
    pub disallowed: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub can_transfer: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub requires_activation: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub restricted: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub discovery_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playback {
    pub uri: String,
    pub title: String,
    pub position_ms: u32,
    pub duration_ms: u32,
    pub playing: bool,
    pub buffering: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: ConnectionState,
    pub devices: Vec<Device>,
    pub active_device_id: Option<String>,
    pub playback: Option<Playback>,
    pub error: Option<String>,
    pub controls: Controls,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub web_authorization_required: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPlayback {
    pub playback: Option<Playback>,
    pub output: SessionOutput,
    pub queue: std::sync::Arc<serde_json::Value>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOutput {
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub volume_percent: Option<u8>,
    pub disallowed: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    #[default]
    SignedOut,
    Connecting,
    Ready,
}
