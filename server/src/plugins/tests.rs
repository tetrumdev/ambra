use super::*;
use ambra_provider_api::{live::{LivePreload, LivePromote, LiveReserve, StreamInfo}, plugin, support::random_hex};
use std::sync::atomic::Ordering;

/// Plugins with `provider` running, in this process but behind a real socket.
pub(crate) async fn running<P: ambra_provider_api::Provider>(id: ProviderId, provider: Arc<P>, directory: &Path) -> Arc<Plugins> {
    let plugins = Plugins::at(directory.join("plugins"), directory.join("config/plugins"), directory.join("cache/plugins"), Vec::new()).unwrap();
    also_running(&plugins, id, provider).await;
    plugins
}

/// Starts another one, which renders live whatever the real provider does.
pub(crate) async fn also_running<P: ambra_provider_api::Provider>(plugins: &Arc<Plugins>, id: ProviderId, provider: Arc<P>) {
    let mut manifest = plugins.get(id).unwrap().manifest.clone();
    if !manifest.has("live") { manifest.capabilities.push("live".into()); }
    let plugin = Arc::new(plugins.plugin(manifest, None));
    plugins.known.write().unwrap().insert(id, plugin.clone());
    let address = ambra_provider_api::host::address(plugins.sockets.path(), id.as_str());
    let app = plugin::router(provider, "token".into());
    tokio::spawn({
        let address = address.clone();
        async move { plugin::serve(&address, app).await.unwrap() }
    });
    let client = Client::new(&address, "token").unwrap();
    while client.account(false).await.is_err_and(|error| error.code == ErrorCode::Unavailable) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let live = client.live_status().await.unwrap_or_default();
    let mut runtime = plugin.runtime();
    runtime.live = live;
    runtime.client = Some(client);
    runtime.phase = Phase::Running;
}

/// A live renderer that reserves streams the way a real one does, without rendering anything.
pub(crate) struct FakeRenderer {
    pub operation: Mutex<()>,
    enabled: AtomicBool,
    active: SyncMutex<Option<(StreamInfo, String)>>,
    preload: SyncMutex<Option<(StreamInfo, String)>>,
}

impl Default for FakeRenderer {
    fn default() -> Self {
        Self { operation: Mutex::new(()), enabled: AtomicBool::new(true), active: SyncMutex::default(), preload: SyncMutex::default() }
    }
}

impl FakeRenderer {
    /// Turned on or off, and the server told so.
    pub(crate) async fn enable(&self, core: &crate::session::Core, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        core.plugins().get(crate::SPOTIFY).unwrap().runtime().live = self.status();
    }

    pub(crate) fn active(&self) -> Option<String> {
        lock(&self.active).as_ref().map(|(info, _)| info.stream_id.clone())
    }

    fn status(&self) -> LiveStatus {
        let enabled = self.enabled.load(Ordering::SeqCst);
        LiveStatus {
            enabled,
            ready: enabled,
            live_quality: serde_json::json!({ "playbackBackend": "soloist", "requestedQuality": "lossless", "sourceFormatVerified": false }),
            ordinary_quality: serde_json::json!({ "playbackBackend": "librespot", "requestedQuality": "high" }),
            rate_changed_stream: None,
        }
    }
}

fn stream(track_id: String, generation: u64, start_position_seconds: f64, duration_seconds: f64) -> StreamInfo {
    StreamInfo {
        stream_id: random_hex(16), track_id, generation, format: Default::default(), start_position_seconds, duration_seconds,
        created_at_ms: 0, requested_quality: "lossless".into(), source_format_verified: false,
    }
}

impl ambra_provider_api::Provider for FakeRenderer {
    async fn live_status(&self) -> Result<LiveStatus> {
        Ok(self.status())
    }
    async fn live_reserve(&self, request: LiveReserve) -> Result<StreamInfo> {
        let _operation = self.operation.lock().await;
        if let Some((info, endpoint)) = &*lock(&self.active)
            && !request.restart && *endpoint == request.endpoint && info.track_id == request.track_id && info.generation == request.generation
        {
            return Ok(info.clone());
        }
        if !self.enabled.load(Ordering::SeqCst) {
            return Err(Error::new(ErrorCode::Unavailable, "The renderer is off"));
        }
        let info = stream(request.track_id, request.generation, request.position_seconds, request.duration_seconds);
        lock(&self.preload).take();
        *lock(&self.active) = Some((info.clone(), request.endpoint));
        Ok(info)
    }
    async fn live_preload(&self, request: LivePreload) -> Result<Option<StreamInfo>> {
        let _operation = self.operation.lock().await;
        let current = lock(&self.active).as_ref().is_some_and(|(info, endpoint)| info.stream_id == request.current_stream_id && *endpoint == request.endpoint);
        let mut preload = lock(&self.preload);
        let Some((track, duration)) = request.track.filter(|_| current) else {
            *preload = None;
            return Ok(None);
        };
        if let Some((info, _)) = &*preload && info.track_id == track && info.generation == request.generation {
            return Ok(Some(info.clone()));
        }
        let info = stream(track, request.generation, 0.0, duration);
        *preload = Some((info.clone(), request.endpoint));
        Ok(Some(info))
    }
    async fn live_promote(&self, request: LivePromote) -> Result<bool> {
        let _operation = self.operation.lock().await;
        let mut preload = lock(&self.preload);
        let matches = preload.as_ref().is_some_and(|(info, endpoint)| info.stream_id == request.stream_id && info.track_id == request.track_id
            && info.generation == request.generation && *endpoint == request.endpoint);
        if matches {
            *lock(&self.active) = preload.take();
        }
        Ok(matches)
    }
    async fn live_stop(&self) -> Result<()> {
        let _operation = self.operation.lock().await;
        lock(&self.active).take();
        lock(&self.preload).take();
        Ok(())
    }
    async fn live_pause(&self) -> Result<()> {
        self.live_stop().await
    }
    async fn live_retry(&self) -> Result<()> {
        self.live_stop().await
    }
    async fn live_interrupt(&self) -> Result<()> {
        Ok(())
    }
    async fn live_report(&self, _live: Option<bool>) -> Result<()> {
        Ok(())
    }
}

#[test]
fn a_provider_that_keeps_crashing_waits_longer_and_then_stays_down() {
    let delays: Vec<_> = (1..=5).map(|crashes| process::restart_delay(crashes, CRASHES_ALLOWED).map(|delay| delay.as_secs())).collect();
    assert_eq!(delays, [Some(1), Some(4), Some(16), Some(60), None]);
}

#[test]
fn registered_providers_are_known_before_they_are_installed() {
    let directory = tempfile::tempdir().unwrap();
    let plugins = Plugins::at(directory.path().join("p"), directory.path().join("c"), directory.path().join("k"), Vec::new()).unwrap();
    assert_eq!(plugins.all().iter().map(|plugin| plugin.manifest.id.to_string()).collect::<Vec<_>>(), ["qobuz", "tidal", "spotify"]);
    assert_eq!(registry::all().iter().filter_map(registry::Registered::manifest).count(), registry::all().len());

    // Covers of songs saved from them still load, small and large.
    assert!(plugins.trusts_artwork(crate::SPOTIFY, "https://image-cdn-ak.spotifycdn.com/image/id"));
    assert!(!plugins.trusts_artwork(crate::TIDAL, "https://i.scdn.co/image/id"));
    assert!(!plugins.trusts_artwork(crate::TIDAL, "http://resources.tidal.com/images/id/1280x1280.jpg"));
    let thumbnail = |id, url: &str| plugins.thumbnail(id, url);
    assert_eq!(thumbnail(crate::TIDAL, "https://resources.tidal.com/images/id/1280x1280.jpg").unwrap(), "https://resources.tidal.com/images/id/320x320.jpg");
    assert_eq!(thumbnail(crate::QOBUZ, "https://static.qobuz.com/images/id_max.jpg").unwrap(), "https://static.qobuz.com/images/id_300.jpg");
    assert!(thumbnail(crate::QOBUZ, "https://static.qobuz.com/images/artists/artist_portrait.jpg").is_none());
    assert!(thumbnail(crate::SPOTIFY, "https://i.scdn.co/image/id").is_none());
    assert_eq!(plugins.largest_artwork(crate::QOBUZ, "https://static.qobuz.com/images/covers/32/24/0634904032432_600.jpg").unwrap(),
        "https://static.qobuz.com/images/covers/32/24/0634904032432_max.jpg");
    assert!(plugins.largest_artwork(crate::QOBUZ, "https://example.com/cover_600.jpg").is_none());
    assert_eq!(plugins.for_link("https://play.qobuz.com/album/abc"), [crate::QOBUZ]);
    assert_eq!(plugins.for_link("spotify:album:4aawyAB9vmqN3uQ7FjRGTy"), [crate::SPOTIFY]);
}
