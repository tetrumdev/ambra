//! Spotify, Connect and Soloist for Ambra Server.
mod browser_auth;
mod cli;
mod connect;
mod metadata_store;
mod playlists;
mod providers;
mod server_config;
mod service_auth;
mod soloist;

pub use ambra_provider_api::support::{http_client, storage};
pub use ambra_provider_api::{loudness, models};
pub use ambra_shared::live_pcm;

use ambra_provider_api::connect::Command;
use ambra_provider_api::live::{LivePreload, LivePromote, LiveReserve, LiveStatus, StreamInfo};
use ambra_provider_api::methods::LiveBody;
use ambra_provider_api::methods::{
    Account, Audio, ConnectSnapshot, Location, LoginStart, PlaybackSource, Quality,
};
use ambra_provider_api::models::{
    CatalogAlbumsPage, CatalogArtist, SearchPage, TrackMetadata,
    TrackPlaybackMetadata,
};
use ambra_provider_api::playlists::{
    PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist,
};
use ambra_provider_api::plugin::{Event, Host};
use ambra_provider_api::recommendations::{MixArtwork, Recommendations};
use ambra_provider_api::{Error, ErrorCode, Provider, ProviderId, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::Engine;
use futures_util::StreamExt;
use providers::spotify::SpotifyProvider;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

pub const SPOTIFY: ProviderId = ProviderId::from_static("spotify");
const CAPABILITIES: [&str; 10] = [
    "search",
    "catalog",
    "playback",
    "downloads",
    "playlists",
    "playlistEdit",
    "playlistCover",
    "recommendations",
    "connect",
    "live",
];

#[derive(Clone)]
struct Spotify {
    session: Arc<RwLock<Option<SpotifyProvider>>>,
    login: Arc<Mutex<()>>,
    pending_login: Arc<Mutex<Option<browser_auth::SpotifyLogin>>>,
    connect: Arc<connect::spotify::Connect>,
    connect_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    soloist: Arc<soloist::Manager>,
    host: Option<Host>,
    telling_live: Arc<Mutex<()>>,
}

impl Spotify {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            session: Arc::new(RwLock::new(None)),
            login: Arc::new(Mutex::new(())),
            pending_login: Arc::new(Mutex::new(None)),
            connect: Arc::default(),
            connect_task: Arc::new(Mutex::new(None)),
            soloist: soloist::Manager::new(),
            host: Host::from_env().ok(),
            telling_live: Arc::default(),
        })
    }
    fn current(&self) -> Option<SpotifyProvider> {
        self.session
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    fn set(&self, provider: Option<SpotifyProvider>) {
        self.soloist
            .set_account(provider.as_ref().map(SpotifyProvider::account_id));
        *self.session.write().unwrap_or_else(|e| e.into_inner()) = provider;
        self.connect.login_changed.notify_one();
    }
    fn account_now(&self) -> Account {
        if !self
            .current()
            .is_some_and(|provider| provider.is_connected() || provider.needs_reconnect())
        {
            return Account::default();
        }
        let mut capabilities: Vec<String> = CAPABILITIES
            .iter()
            .filter(|capability| **capability != "live" || self.soloist.status().capture.available)
            .map(|capability| (*capability).to_owned())
            .collect();
        capabilities.sort();
        Account {
            signed_in: true,
            capabilities,
            entitlements: None,
        }
    }
    async fn changed_account(&self) {
        if let Some(host) = &self.host {
            let _ = host.send(Event::Account(self.account_now())).await;
        }
    }
    fn live_now(&self) -> LiveStatus {
        self.live_from(&self.soloist.status())
    }
    fn live_from(&self, status: &soloist::Status) -> LiveStatus {
        LiveStatus {
            enabled: self.soloist.lossless_enabled(),
            ready: self.soloist.readiness().is_ok(),
            live_quality: json!({"playbackBackend":"soloist","requestedQuality":"lossless","preferredQuality":status.preferred_quality,"sourceFormatVerified":false}),
            ordinary_quality: json!({"playbackBackend":"librespot","requestedQuality":"high","preferredQuality":status.preferred_quality}),
            rate_changed_stream: self.soloist.rate_changed_stream(),
        }
    }
    async fn changed_live(&self) {
        if let Some(host) = &self.host {
            // In order, so the server never ends up with older news than it had.
            let _telling = self.telling_live.lock().await;
            let _ = host.send(Event::Live(self.live_now())).await;
        }
    }
    async fn provider(&self) -> Result<SpotifyProvider> {
        let unavailable = || Error::not_signed_in();
        let provider = self.current().ok_or_else(unavailable)?;
        if !provider.needs_reconnect() {
            return Ok(provider);
        }
        let _login = self.login.lock().await;
        let provider = self.current().ok_or_else(unavailable)?;
        if !provider.needs_reconnect() {
            return Ok(provider);
        }
        let provider = SpotifyProvider::authenticate_if_configured(false)
            .await?
            .ok_or_else(unavailable)?;
        self.set(Some(provider.clone()));
        self.changed_account().await;
        Ok(provider)
    }
    async fn connect_loop(self: Arc<Self>, host: Host, device_id: String) {
        let mut delay = Duration::from_secs(2);
        while !self.connect.shutdown.is_cancelled() {
            if self
                .current()
                .is_none_or(|provider| !provider.is_connected() && !provider.needs_reconnect())
            {
                self.connect.signed_out();
                self.connect.leave(&host).await;
                // Spotify took the login back. With no session at all there is no news: it may still be restoring.
                if self.current().is_some() {
                    self.changed_account().await;
                }
                let _ = host
                    .send(Event::Connect(Box::new(self.connect.snapshot())))
                    .await;
                tokio::select! { _ = self.connect.shutdown.cancelled() => break, _ = self.connect.login_changed.notified() => continue }
            }
            let started = Instant::now();
            let provider = tokio::select! { _ = self.connect.shutdown.cancelled() => break, result = self.provider() => result };
            if let Ok(provider) = provider {
                let result = self
                    .connect
                    .run(&provider, &device_id, &host, || {
                        self.current().is_none_or(|current| {
                            !provider.same_login(&current) || !provider.is_connected()
                        })
                    })
                    .await;
                if result.is_ok() {
                    delay = Duration::from_secs(2);
                    continue;
                }
                if result.is_err() {
                    eprintln!("Spotify Connect interrupted");
                }
            }
            self.connect
                .connecting(Some("Waiting to reconnect to Spotify".into()));
            let _ = host
                .send(Event::Connect(Box::new(self.connect.snapshot())))
                .await;
            if started.elapsed() > Duration::from_secs(60) {
                delay = Duration::from_secs(2);
            }
            tokio::select! {
                _ = self.connect.shutdown.cancelled() => break,
                _ = self.connect.login_changed.notified() => {},
                _ = tokio::time::sleep(delay) => { delay = (delay * 2).min(Duration::from_secs(30)); }
            }
        }
        self.connect.signed_out();
        self.connect.leave(&host).await;
    }
    async fn live_loop(self: Arc<Self>) {
        let mut previous = Value::Null;
        let mut capture_available = None;
        while !self.connect.shutdown.is_cancelled() {
            let soloist = self.soloist.status();
            let available = soloist.capture.available;
            if capture_available.replace(available).is_some_and(|old| old != available) {
                self.changed_account().await;
            }
            let status = self.live_from(&soloist);
            if let Ok(current) = serde_json::to_value(&status)
                && current != previous
            {
                previous = current;
                self.changed_live().await;
            }
            tokio::select! { _ = self.connect.shutdown.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(1)) => {} }
        }
    }
}

impl Provider for Spotify {
    async fn restore(&self) -> Result<Account> {
        let _login = self.login.lock().await;
        if self.current().is_none() {
            self.set(SpotifyProvider::authenticate_if_configured(false).await?);
        }
        self.changed_account().await;
        Ok(self.account_now())
    }
    async fn account(&self, live: bool) -> Result<Account> {
        if live && let Some(provider) = self.current() {
            let connected =
                tokio::time::timeout(Duration::from_secs(5), provider.check_connection())
                    .await
                    .unwrap_or_else(|_| provider.is_connected());
            if !connected && !provider.needs_reconnect() {
                return Ok(Account::default());
            }
        }
        Ok(self.account_now())
    }
    async fn login_start(&self, browser: bool) -> Result<LoginStart> {
        let _login = self.login.lock().await;
        if let Some(provider) = self.current() {
            if provider.check_connection().await {
                return Ok(LoginStart {
                    connected: true,
                    url: None,
                });
            }
        }
        if browser {
            let (login, url) = SpotifyProvider::start_browser_login()?;
            *self.pending_login.lock().await = Some(login);
            Ok(LoginStart {
                connected: false,
                url: Some(url),
            })
        } else {
            let was_disconnected = service_auth::disconnected("spotify");
            let provider = match SpotifyProvider::authenticate_if_configured(true).await {
                Ok(Some(provider)) => provider,
                Ok(None) => return Err(Error::not_signed_in()),
                Err(error) => {
                    if was_disconnected {
                        service_auth::set_disconnected("spotify", true)?;
                    }
                    return Err(error.into());
                }
            };
            self.set(Some(provider));
            self.changed_account().await;
            Ok(LoginStart {
                connected: true,
                url: None,
            })
        }
    }
    async fn login_complete(&self, callback_url: String) -> Result<Account> {
        let _login = self.login.lock().await;
        let login =
            self.pending_login.lock().await.take().ok_or_else(|| {
                Error::new(ErrorCode::InvalidRequest, "Start Spotify sign-in first")
            })?;
        let provider = SpotifyProvider::complete_browser_login(login, &callback_url).await?;
        self.set(Some(provider));
        self.changed_account().await;
        Ok(self.account_now())
    }
    async fn login_cancel(&self) -> Result<()> {
        self.pending_login.lock().await.take();
        Ok(())
    }
    async fn logout(&self) -> Result<()> {
        let _login = self.login.lock().await;
        self.pending_login.lock().await.take();
        service_auth::set_disconnected("spotify", true)?;
        let _credentials = service_auth::credentials_guard();
        if let Some(provider) = self.current() {
            provider.disconnect();
        }
        self.set(None);
        for file in [
            "spotify/oauth.json",
            "spotify/credentials.json",
            providers::spotify::CONNECT_WEB_AUTH_FILE,
        ] {
            service_auth::remove(storage::config_path(file))?;
        }
        drop(_credentials);
        self.soloist.disconnect().await.map_err(soloist_error)?;
        self.changed_account().await;
        self.changed_live().await;
        Ok(())
    }
    async fn track(&self, track_id: String) -> Result<TrackMetadata> {
        Ok(self.provider().await?.track_metadata(&track_id).await?)
    }
    async fn album_track_ids(&self, album_id: String) -> Result<Vec<String>> {
        Ok(self.provider().await?.album_track_ids(&album_id).await?)
    }
    async fn album_from_link(&self, link: String) -> Result<Option<String>> {
        Ok(spotify_album_id(&link))
    }
    async fn artist(&self, artist_id: String) -> Result<CatalogArtist> {
        Ok(self.provider().await?.artist_details(&artist_id).await?)
    }
    async fn artist_profile(&self, artist_id: String) -> Result<models::ArtistProfileMetadata> {
        Ok(self.provider().await?.artist_profile(&artist_id).await?)
    }
    async fn artist_albums(
        &self,
        artist_id: String,
        offset: u32,
        limit: u32,
    ) -> Result<CatalogAlbumsPage> {
        Ok(self
            .provider()
            .await?
            .artist_albums(&artist_id, offset, limit)
            .await?)
    }
    async fn search_tracks(&self, query: String, limit: u32, offset: u32) -> Result<SearchPage> {
        let mut ids = self
            .provider()
            .await?
            .search_track_ids(&query, limit as usize + 1, offset as usize)
            .await?;
        let next_offset = (ids.len() > limit as usize).then_some(offset.saturating_add(limit));
        ids.truncate(limit as usize);
        Ok(SearchPage {
            tracks: Vec::new(),
            track_ids: ids,
            next_offset,
        })
    }
    async fn playback_source(
        &self,
        _track_id: String,
        _quality: Option<Quality>,
        _duration_seconds: Option<u64>,
    ) -> Result<PlaybackSource> {
        // Asked before every read of a song, so it answers from what is known: the audio itself says
        // its exact format and quality (`open_audio`).
        self.provider().await?;
        Ok(PlaybackSource {
            location: Location::Stream,
            mime_type: "audio/ogg".into(),
            quality: String::new(),
            sampling_rate_khz: Some(44.1),
            bit_depth: None,
        })
    }
    async fn playback_metadata(&self, track_id: String) -> Result<TrackPlaybackMetadata> {
        let track = self.provider().await?.track_metadata(&track_id).await?;
        let quality = track.quality.unwrap_or_default();
        let bitrate_kbps = quality
            .split_whitespace()
            .find_map(|word| word.parse::<f64>().ok());
        Ok(TrackPlaybackMetadata {
            quality,
            maximum_sampling_rate_khz: track.maximum_sampling_rate_khz,
            maximum_bit_depth: track.maximum_bit_depth,
            bitrate_kbps,
            playback: track.playback,
        })
    }
    async fn open_audio(&self, track_id: String, quality: Option<Quality>) -> Result<Audio> {
        let provider = self.provider().await?;
        let mut prepared = if quality.is_some() {
            provider.prepare_download(&track_id).await?
        } else {
            provider.prepare_stream(&track_id).await?
        };
        let (prepared, loudness) = tokio::task::spawn_blocking(move || {
            let loudness = prepared.read_loudness();
            (prepared, loudness)
        })
        .await
        .map_err(|error| Error::new(ErrorCode::Internal, error.to_string()))?;
        Ok(Audio {
            mime_type: prepared.mime_type().into(),
            length: prepared.content_length(),
            quality: Some(prepared.quality_label().into()),
            container: Some(prepared.container().into()),
            loudness: Box::pin(async move { loudness }),
            read: Box::new(move |range| {
                tokio_stream::wrappers::ReceiverStream::new(
                    prepared.into_byte_stream(range.start, range.end - 1),
                )
                .boxed()
            }),
        })
    }
    async fn playlists(&self) -> Result<Vec<ServicePlaylist>> {
        Ok(self.provider().await?.playlists().await?)
    }
    async fn playlist(&self, id: String) -> Result<PlaylistContents> {
        Ok(self.provider().await?.playlist(&id).await?)
    }
    async fn playlist_add(&self, id: String, track_id: String, revision: String) -> Result<()> {
        Ok(self
            .provider()
            .await?
            .add_playlist_track(&id, &track_id, &revision)
            .await?)
    }
    async fn playlist_remove(
        &self,
        id: String,
        entries: Vec<PlaylistEntry>,
        revision: String,
    ) -> Result<()> {
        Ok(self
            .provider()
            .await?
            .remove_playlist_tracks(&id, &entries, &revision)
            .await?)
    }
    async fn playlist_move(
        &self,
        id: String,
        moves: Vec<PlaylistMove>,
        _entries: Vec<PlaylistEntry>,
        revision: String,
    ) -> Result<()> {
        Ok(self
            .provider()
            .await?
            .move_playlist_tracks(&id, &moves, &revision)
            .await?)
    }
    async fn playlist_rename(&self, id: String, name: String, revision: String) -> Result<()> {
        Ok(self
            .provider()
            .await?
            .rename_playlist(&id, &name, &revision)
            .await?)
    }
    async fn playlist_delete(&self, id: String) -> Result<()> {
        Ok(self.provider().await?.delete_playlist(&id).await?)
    }
    async fn playlist_set_cover(&self, id: String, jpeg: String) -> Result<()> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(jpeg)
            .map_err(|_| Error::new(ErrorCode::InvalidRequest, "Invalid playlist cover"))?;
        Ok(self
            .provider()
            .await?
            .set_playlist_cover(&id, &bytes)
            .await?)
    }
    async fn recommendations(&self) -> Result<Recommendations> {
        Ok(self.provider().await?.recommendations().await?)
    }
    async fn recommendation_tracks(
        &self,
        id: String,
        _recent_track_ids: Vec<String>,
    ) -> Result<Vec<TrackMetadata>> {
        Ok(self.provider().await?.recommendation_tracks(&id).await?)
    }
    async fn recommendation_artwork(
        &self,
        id: String,
        _recent_track_ids: Vec<String>,
    ) -> Result<MixArtwork> {
        if id != SpotifyProvider::DAYLIST {
            return Err(Error::unsupported("mix artwork"));
        }
        Ok(self.provider().await?.daylist_artwork().await?)
    }
    async fn connect_snapshot(&self) -> Result<ConnectSnapshot> {
        Ok(self.connect.snapshot())
    }
    async fn connect_command(&self, command: Command) -> Result<()> {
        let host = self
            .host
            .as_ref()
            .ok_or_else(|| Error::new(ErrorCode::Unavailable, "Ambra host is unavailable"))?;
        self.connect
            .command(command, host)
            .await
            .map_err(Error::from)
    }
    async fn connect_queue(&self, base: u64, queue: Value, play: Option<String>) -> Result<bool> {
        let host = self
            .host
            .as_ref()
            .ok_or_else(|| Error::new(ErrorCode::Unavailable, "Ambra host is unavailable"))?;
        Ok(self
            .connect
            .change_queue(host, base, &queue, play.as_deref())
            .await?)
    }
    async fn live_status(&self) -> Result<LiveStatus> {
        Ok(self.live_now())
    }
    async fn live_reserve(&self, request: LiveReserve) -> Result<StreamInfo> {
        let info = self
            .soloist
            .reserve(
                &request.track_id,
                request.generation,
                &request.endpoint,
                request.position_seconds,
                request.duration_seconds,
                request.restart,
            )
            .await
            .map_err(soloist_error)?;
        self.changed_live().await;
        Ok(info)
    }
    async fn live_preload(&self, request: LivePreload) -> Result<Option<StreamInfo>> {
        let info = self
            .soloist
            .set_preload(
                &request.current_stream_id,
                request
                    .track
                    .as_ref()
                    .map(|(id, duration)| (id.as_str(), *duration)),
                request.generation,
                &request.endpoint,
            )
            .await;
        self.changed_live().await;
        Ok(info)
    }
    async fn live_promote(&self, request: LivePromote) -> Result<bool> {
        let promoted = self
            .soloist
            .promote_preload(
                &request.stream_id,
                &request.track_id,
                request.generation,
                &request.endpoint,
            )
            .await;
        self.changed_live().await;
        Ok(promoted)
    }
    async fn live_stop(&self) -> Result<()> {
        // Not `stop`: that would end a pairing under way too.
        self.soloist.stop_playback().await;
        self.changed_live().await;
        Ok(())
    }
    async fn live_pause(&self) -> Result<()> {
        self.soloist.pause().await;
        self.changed_live().await;
        Ok(())
    }
    async fn live_retry(&self) -> Result<()> {
        self.soloist.retry_playback().await;
        self.changed_live().await;
        Ok(())
    }
    async fn live_interrupt(&self) -> Result<()> {
        self.soloist.interrupt();
        self.changed_live().await;
        Ok(())
    }
    async fn live_report(&self, live: Option<bool>) -> Result<()> {
        if let Some(live) = live {
            self.soloist.report_renderer(live);
        } else {
            self.soloist.clear_effective_renderer();
        }
        self.changed_live().await;
        Ok(())
    }
    async fn open_live(
        &self,
        stream_id: String,
        client: Option<String>,
        compressed: bool,
    ) -> Result<LiveBody> {
        Ok(self
            .soloist
            .open(&stream_id, client, compressed)
            .await
            .map_err(soloist_error)?
            .boxed())
    }
    fn routes(&self) -> Router {
        let app = Router::new()
            .route(
                "/shared/connect/spotify",
                get(connect_status).post(connect_command),
            )
            .route("/shared/connect/spotify/events", get(connect_events))
            .route("/local/spotify/connect/authorize", post(connect_authorize))
            .with_state(self.clone());
        // The Soloist router retains the exact API response shapes.
        app.merge(soloist::router(self.soloist.clone()))
    }
    async fn shutdown(&self) {
        self.connect.shutdown.cancel();
        let task = self.connect_task.lock().await.take();
        let connect = async {
            if let Some(task) = task {
                let _ = task.await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(4), async {
            tokio::join!(connect, self.soloist.shutdown());
        })
        .await;
        if let Some(provider) = self.current() {
            provider.disconnect();
        }
    }
}

fn soloist_error(error: soloist::Error) -> Error {
    Error::new(ErrorCode::Unavailable, error.message)
}

fn spotify_album_id(link: &str) -> Option<String> {
    let link = link.trim();
    let id = if let Some(id) = link.strip_prefix("spotify:album:") {
        id.to_owned()
    } else {
        let url = reqwest::Url::parse(link).ok()?;
        if !matches!(url.host_str()?, "open.spotify.com" | "play.spotify.com") {
            return None;
        }
        let path: Vec<_> = url.path_segments()?.collect();
        let album = path.iter().position(|part| *part == "album")?;
        path.get(album + 1)?.to_string()
    };
    (id.len() == 22 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())).then_some(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectAuthorization {
    client_id: String,
}

struct ConnectRouteError {
    status: StatusCode,
    message: String,
}
impl ConnectRouteError {
    fn signed_out() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: "Spotify isn't signed in on this server".into(),
        }
    }
    fn upstream(error: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            message: error.to_string(),
        }
    }
}
impl IntoResponse for ConnectRouteError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error": self.message}))).into_response()
    }
}

async fn connect_authorize(
    State(app): State<Spotify>,
    Json(request): Json<ConnectAuthorization>,
) -> std::result::Result<StatusCode, ConnectRouteError> {
    let _login = app.login.lock().await;
    let provider = app
        .current()
        .filter(SpotifyProvider::is_connected)
        .ok_or_else(ConnectRouteError::signed_out)?;
    provider
        .authorize_connect_web(request.client_id)
        .await
        .map_err(ConnectRouteError::upstream)?;
    app.connect.web_authorized();
    Ok(StatusCode::NO_CONTENT)
}
async fn connect_status(State(app): State<Spotify>) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(app.connect.status()),
    )
}
async fn connect_command(
    State(app): State<Spotify>,
    Json(command): Json<Command>,
) -> std::result::Result<StatusCode, ConnectRouteError> {
    let host = app
        .host
        .as_ref()
        .ok_or_else(|| ConnectRouteError::upstream("Ambra host is unavailable"))?;
    app.connect
        .command(command, host)
        .await
        .map_err(ConnectRouteError::upstream)?;
    Ok(StatusCode::NO_CONTENT)
}
async fn connect_events(State(app): State<Spotify>) -> Response {
    let connect = app.connect;
    let mut receiver = connect.watch_devices();
    receiver.borrow_and_update();
    let lines = futures_util::stream::unfold(
        (connect, receiver, true),
        |(connect, mut receiver, first)| async move {
            if !first {
                tokio::select! { result = receiver.changed() => result.ok()?, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
            }
            let mut line = serde_json::to_vec(&connect.status()).ok()?;
            line.push(b'\n');
            Some((
                Ok::<_, std::convert::Infallible>(line),
                (connect, receiver, false),
            ))
        },
    );
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(lines),
    )
        .into_response()
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "cli") {
        match cli::run(&args[1..]).await {
            Ok(output) => println!("{output}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return Ok(());
    }
    let plugin = Spotify::new();
    if let Some(host) = plugin.host.clone() {
        if let Ok(device_id) = std::env::var("AMBRA_PLUGIN_DEVICE_ID") {
            let task = tokio::spawn(plugin.clone().connect_loop(host.clone(), device_id));
            *plugin.connect_task.lock().await = Some(task);
        }
        tokio::spawn(plugin.clone().live_loop());
    }
    ambra_provider_api::plugin::run(SPOTIFY, env!("CARGO_PKG_VERSION"), plugin).await
}

#[cfg(test)]
mod tests {
    use super::spotify_album_id;
    #[test]
    fn extracts_spotify_album_id_from_supported_links() {
        for link in [
            "https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy?si=test",
            "https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy",
            "spotify:album:4aawyAB9vmqN3uQ7FjRGTy",
        ] {
            assert_eq!(
                spotify_album_id(link).as_deref(),
                Some("4aawyAB9vmqN3uQ7FjRGTy")
            );
        }
    }
    #[test]
    fn rejects_non_spotify_and_non_album_links() {
        assert_eq!(
            spotify_album_id("https://example.com/album/4aawyAB9vmqN3uQ7FjRGTy"),
            None
        );
        assert_eq!(
            spotify_album_id("https://open.spotify.com/track/4aawyAB9vmqN3uQ7FjRGTy"),
            None
        );
    }
}
