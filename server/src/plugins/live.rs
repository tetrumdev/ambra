//! The session's side of a provider that renders some tracks live, and of one whose own devices
//! can take over playback (Connect). The provider's plugin does the work; this asks it.
use super::*;
use ambra_provider_api::{
    connect::{Command, SessionPlayback},
    live::{LivePreload, LivePromote, LiveReserve, StreamInfo},
};
use std::sync::atomic::Ordering;

/// Where the server serves a live stream from.
pub const LIVE_PATH: &str = "/api/playback/live/";

/// A running provider that can render live.
#[derive(Clone)]
pub struct Live {
    pub provider: ProviderId,
    pub name: String,
    plugin: Arc<Plugin>,
    client: Client,
}

impl Plugins {
    /// Every running provider that can render live.
    pub fn lives(&self) -> Vec<Live> {
        self.all().into_iter().filter_map(|plugin| {
            let client = plugin.runtime().client.clone().filter(|_| plugin.manifest.has("live"))?;
            Some(Live { provider: plugin.id(), name: plugin.manifest.name.clone(), plugin, client })
        }).collect()
    }

    /// The renderer that reserved this stream.
    pub fn live_stream(&self, stream_id: &str) -> Option<Live> {
        self.lives().into_iter().find(|live| lock(&live.plugin.streams).iter().any(|id| id == stream_id))
    }

    pub fn connect(&self, provider: ProviderId) -> Option<Connect> {
        let plugin = self.get(provider)?;
        let client = plugin.runtime().client.clone().filter(|_| plugin.manifest.has("connect"))?;
        Some(Connect { provider, plugin, client })
    }
}

impl Live {
    pub fn status(&self) -> LiveStatus {
        self.plugin.runtime().live.clone()
    }

    pub fn source(info: &StreamInfo) -> String {
        format!("{LIVE_PATH}{}", info.stream_id)
    }

    fn stream_id(source: &str) -> String {
        source.strip_prefix(LIVE_PATH).unwrap_or(source).to_owned()
    }

    pub async fn reserve(&self, request: LiveReserve) -> Result<StreamInfo> {
        // Set first: a reservation whose answer is lost must still be stopped.
        self.plugin.rendering.store(true, Ordering::SeqCst);
        self.client.live_reserve(request).await.inspect(|info| self.remember(info))
    }

    /// The stream's address doesn't say whose it is: apps from before plugins check its form.
    fn remember(&self, info: &StreamInfo) {
        let mut streams = lock(&self.plugin.streams);
        streams.retain(|id| *id != info.stream_id);
        streams.push_back(info.stream_id.clone());
        // The playing one, the next, and a few an output may still ask for after a queue edit.
        if streams.len() > 8 { streams.pop_front(); }
    }

    pub async fn preload(&self, current: &str, track: Option<(String, f64)>, generation: u64, endpoint: &str) -> Option<StreamInfo> {
        let request = LivePreload { current_stream_id: Self::stream_id(current), track, generation, endpoint: endpoint.to_owned() };
        self.client.live_preload(request).await.ok().flatten().inspect(|info| self.remember(info))
    }

    pub async fn promote(&self, source: &str, track_id: &str, generation: u64, endpoint: &str) -> bool {
        let request = LivePromote { stream_id: Self::stream_id(source), track_id: track_id.to_owned(), generation, endpoint: endpoint.to_owned() };
        self.client.live_promote(request).await.unwrap_or(false)
    }

    /// Asked on every step of a session, so it costs nothing while nothing renders.
    pub async fn stop(&self) {
        if self.plugin.rendering.swap(false, Ordering::SeqCst) {
            let _ = self.client.live_stop().await;
        }
    }

    pub async fn pause(&self) {
        if self.plugin.rendering.swap(false, Ordering::SeqCst) {
            let _ = self.client.live_pause().await;
        }
    }

    pub async fn retry(&self) {
        self.plugin.rendering.store(false, Ordering::SeqCst);
        let _ = self.client.live_retry().await;
    }

    /// Awaited, so it can never cancel the stream reserved after it.
    pub async fn interrupt(&self) {
        if self.plugin.rendering.load(Ordering::SeqCst) {
            // A plugin that hangs must not hold up a pause.
            let _ = tokio::time::timeout(Duration::from_secs(2), self.client.live_interrupt()).await;
        }
    }

    pub async fn report(&self, live: Option<bool>) {
        let changed = std::mem::replace(&mut self.plugin.runtime().reported, live) != live;
        if changed {
            let _ = self.client.live_report(live).await;
        }
    }

    pub async fn open(&self, stream_id: &str, client: Option<&str>, compressed: bool) -> Result<reqwest::Response> {
        self.client.live(stream_id, client, compressed).await
    }

    /// Whether `source` failed only because its sample rate changed. Asked afresh: the output can
    /// report the failure before the plugin's own event arrives.
    pub async fn rate_changed(&self, source: &str) -> bool {
        self.client.live_status().await.is_ok_and(|status| status.rate_changed_stream.is_some_and(|id| id == Self::stream_id(source)))
    }
}

/// A running provider whose devices can take over the main session.
#[derive(Clone)]
pub struct Connect {
    pub provider: ProviderId,
    plugin: Arc<Plugin>,
    client: Client,
}

impl Connect {
    pub fn session(&self) -> SessionPlayback {
        self.now().session
    }
    /// The last snapshot, with the position a playing song has reached since.
    fn now(&self) -> ConnectSnapshot {
        let (taken, mut snapshot) = self.plugin.connect.borrow().clone();
        for playback in [&mut snapshot.status.playback, &mut snapshot.session.playback].into_iter().flatten() {
            if playback.playing && !playback.buffering {
                let elapsed = taken.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
                playback.position_ms = playback.position_ms.saturating_add(elapsed).min(playback.duration_ms.max(playback.position_ms));
            }
        }
        snapshot
    }
    pub async fn command(&self, command: Command) -> Result<()> {
        self.client.connect_command(command).await
    }
    /// False: the queue moved on from revision `base` meanwhile.
    pub async fn change_queue(&self, base: u64, queue: serde_json::Value, play: Option<String>) -> Result<bool> {
        self.client.connect_queue(base, queue, play).await
    }
}
