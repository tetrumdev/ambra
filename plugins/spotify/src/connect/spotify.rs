mod cast;
mod queue;
mod web;
mod zeroconf;

use ambra_connect_discovery::{self as lan, Receiver, valid_device_id};

use std::{
    collections::HashMap,
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use futures_util::StreamExt;
use librespot_core::{Session, dealer::protocol::Message};
use librespot_protocol::connect::{
    Capabilities, Cluster, ClusterUpdate, Device as ConnectDevice, DeviceInfo, MemberType,
    PutStateReason, PutStateRequest,
};
use protobuf::{EnumOrUnknown, MessageField};
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use crate::providers::spotify::{ProviderResult, SpotifyProvider};

use ambra_provider_api::methods::ConnectSnapshot;
use ambra_provider_api::plugin::{Event, Host};

use super::{
    Command, ConnectionState, Controls, Device, Playback, RepeatMode, SessionOutput,
    SessionPlayback, Status,
};

const IO_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_DEVICE_REFRESH: Duration = Duration::from_secs(10);
const BACKGROUND_DEVICE_REFRESH: Duration = Duration::from_secs(30);
const SEEK_CONFIRM_TIMEOUT: Duration = Duration::from_secs(8);
const CLUSTER_PLAYBACK_FRESHNESS: Duration = Duration::from_secs(8);

#[derive(Default)]
pub struct Connect {
    state: Mutex<State>,
    linked: AtomicBool,
    pub login_changed: Notify,
    pub shutdown: CancellationToken,
    commands: tokio::sync::Mutex<()>,
    changes: watch::Sender<u64>,
    refresh_web: Notify,
    refresh_devices: Notify,
    refresh_cluster: Notify,
    web_authorized: Notify,
}

#[derive(Default)]
struct State {
    connection: Option<Connection>,
    status: Status,
    registered_devices: HashMap<String, DeviceInfo>,
    lan_speakers: Vec<lan::Speaker>,
    receivers: Vec<Receiver>,
    web_devices: Vec<web::Device>,
    web_devices_at: Option<Instant>,
    web_playback: Option<web::Playback>,
    web_at: Option<Instant>,
    web_revision: u64,
    cluster_revision: u64,
    routes: HashMap<String, Route>,
    cluster_controls: Controls,
    cluster_at: i64,
    playback_at: Option<Instant>,
    cluster_playback_timestamp: Option<i64>,
    pending_seek: Option<PendingSeek>,
    own: String,
    selected: Option<String>,
    tracks: queue::Tracks,
}

struct PendingSeek {
    device_id: String,
    uri: String,
    position_ms: u32,
    accepted_at: Instant,
}

#[derive(Clone)]
struct Connection {
    session: Session,
    provider: SpotifyProvider,
    closed: CancellationToken,
}

#[derive(Clone, Default)]
struct Route {
    cluster: Option<String>,
    web: Option<String>,
    receiver: Option<Receiver>,
    restricted: bool,
}

impl Connect {
    fn linked(&self) -> bool {
        self.linked.load(Ordering::Acquire)
    }

    pub fn snapshot(&self) -> ConnectSnapshot {
        ConnectSnapshot::new(self.status(), self.session())
    }

    /// Whether the server would show something else after `snapshot` than it works out from the one
    /// `sent` before: it moves a playing song's position along by itself, so only a jump counts.
    fn tells_more(snapshot: &ConnectSnapshot, sent: &(Instant, ConnectSnapshot)) -> bool {
        const JUMP_MS: i64 = 1500;
        let (at, before) = sent;
        let without_position = |snapshot: &ConnectSnapshot| {
            let mut value = serde_json::to_value(snapshot).unwrap_or_default();
            for pointer in ["/status/playback", "/session/playback"] {
                if let Some(serde_json::Value::Object(playback)) = value.pointer_mut(pointer) {
                    playback.remove("positionMs");
                }
            }
            value
        };
        let jumped = match (&snapshot.status.playback, &before.status.playback) {
            (Some(now), Some(then)) => {
                let moved = if then.playing && !then.buffering { at.elapsed().as_millis() as i64 } else { 0 };
                (i64::from(now.position_ms) - i64::from(then.position_ms) - moved).abs() > JUMP_MS
            }
            _ => false,
        };
        jumped || without_position(snapshot) != without_position(before)
    }

    pub async fn leave(&self, host: &Host) {
        if host.connect_leave().await.is_ok() {
            self.linked.store(false, Ordering::Release);
        }
    }

    pub fn watch_devices(&self) -> watch::Receiver<u64> {
        let changes = self.changes.subscribe();
        self.refresh_devices.notify_one();
        self.refresh_cluster.notify_one();
        self.refresh_web.notify_one();
        changes
    }

    fn device_refresh_interval(&self) -> Duration {
        // The session and metadata workers have one subscription each.
        if self.changes.receiver_count() > 2 {
            OPEN_DEVICE_REFRESH
        } else {
            BACKGROUND_DEVICE_REFRESH
        }
    }

    pub fn web_authorized(&self) {
        self.web_authorized.notify_one();
    }

    fn changed(&self) {
        self.changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub fn status(&self) -> Status {
        let mut state = self.state.lock().unwrap();
        Self::status_from(&mut state)
    }

    fn status_from(state: &mut State) -> Status {
        let mut status = state.status.clone();
        let web = state.fresh_web_playback();
        let cluster_active = status.active_device_id.as_deref();
        let api_device = web.and_then(|playback| playback.device.as_ref());
        let web_device = api_device.or_else(|| {
            // The device list can still identify the active target when Spotify
            // omits its playback state or the playback request fails.
            state
                .web_devices_at
                .filter(|at| at.elapsed() < Duration::from_secs(45))?;
            (state.web_at.is_none() || state.web_at < state.web_devices_at)
                .then(|| state.web_devices.iter().find(|device| device.is_active))
                .flatten()
        });
        let web_id = web_device
            .and_then(|device| device.id.as_deref())
            .filter(|id| *id != state.own && valid_device_id(id));
        let same_device = web_id.is_some_and(|web_id| {
            cluster_active == Some(web_id)
                || cluster_active
                    .and_then(|id| state.routes.get(id))
                    .is_some_and(|route| route.web.as_deref() == Some(web_id))
        });
        let web_is_current = web.is_some_and(|playback| {
            match (playback.timestamp, state.cluster_playback_timestamp) {
                (Some(web), Some(cluster)) if web >= cluster => true,
                (None, _) | (_, None) if state.web_revision == state.cluster_revision => true,
                // Some devices keep an old cluster entry after a seek. A Web API sample
                // received well after the last cluster update can refresh that timeline.
                _ => state
                    .web_at
                    .zip(state.playback_at)
                    .is_some_and(|(web, cluster)| {
                        web.saturating_duration_since(cluster) >= CLUSTER_PLAYBACK_FRESHNESS
                    }),
            }
        });
        // Keep the cluster's device selection across old polls. On the same device the Web API
        // also reports seeks and track changes, even when the controller gets no cluster push.
        let web_target = web_id.is_some()
            && !same_device
            && (state.web_revision == state.cluster_revision
                || (api_device.is_none() && cluster_active.is_none()));
        let web_position = web.and_then(web_playback);
        let mut at = state.playback_at;
        status.controls = state.cluster_controls.clone();
        if web_target {
            status.active_device_id = web_id.map(str::to_owned);
            status.playback = web_position;
            at = state.web_at;
            status.controls = Controls::default();
        } else if same_device
            && web_position.is_some()
            && (web_is_current || status.playback.is_none())
        {
            status.playback = web_position;
            at = state.web_at;
        }
        let controls_web = web_device.filter(|_| web_target || same_device);
        if let Some(device) = controls_web
            && (web_target || web_is_current)
        {
            status.controls.volume_percent =
                device.volume_percent.or(status.controls.volume_percent);
            status.controls.supports_volume = device
                .supports_volume
                .unwrap_or(status.controls.supports_volume);
            if let Some(web) = web {
                status.controls.shuffle = web.shuffle_state.or(status.controls.shuffle);
                status.controls.repeat = web.repeat_state.or(status.controls.repeat);
                status.controls.disallowed.extend(
                    web.actions
                        .as_ref()
                        .into_iter()
                        .flat_map(|actions| &actions.disallows)
                        .filter(|(_, disallowed)| **disallowed)
                        .map(|(action, _)| action.clone()),
                );
                status.controls.disallowed.sort_unstable();
                status.controls.disallowed.dedup();
            }
        }
        if status.active_device_id.is_none() {
            status.active_device_id = state
                .selected
                .clone()
                .filter(|id| state.routes.contains_key(id));
        }
        if let Some(id) = &mut status.active_device_id
            && let Some((canonical, _)) = state
                .routes
                .iter()
                .find(|(_, route)| route.web.as_ref() == Some(id))
            && !state.routes.contains_key(id)
        {
            *id = canonical.clone();
        }
        if let Some(playback) = &mut status.playback
            && playback.playing
            && !playback.buffering
            && let Some(at) = at
        {
            playback.position_ms = playback
                .position_ms
                .saturating_add(ms(at.elapsed()))
                .min(playback.duration_ms);
        }
        state.apply_pending_seek(&mut status, at);
        status
    }

    pub fn signed_out(&self) {
        *self.state.lock().unwrap() = State::default();
        self.changed();
    }

    pub fn connecting(&self, error: Option<String>) {
        *self.state.lock().unwrap() = State {
            status: Status {
                state: ConnectionState::Connecting,
                error,
                ..Status::default()
            },
            ..State::default()
        };
        self.changed();
    }

    pub async fn run(
        &self,
        provider: &SpotifyProvider,
        device_id: &str,
        host: &Host,
        login_replaced: impl Fn() -> bool,
    ) -> ProviderResult<()> {
        self.connecting(None);
        let session = provider.connect_session(device_id.to_owned());
        let mut connection_ids =
            session
                .dealer()
                .listen_for("hm://pusher/v1/connections/", |message| {
                    message
                        .headers
                        .get("Spotify-Connection-Id")
                        .cloned()
                        .ok_or_else(|| {
                            librespot_core::Error::failed_precondition(
                                "Spotify did not send a connection ID",
                            )
                        })
                })?;
        let mut updates = session.dealer().listen_for(
            "hm://connect-state/v1/cluster",
            Message::from_raw::<ClusterUpdate>,
        )?;
        let login = tokio::time::timeout(Duration::from_secs(20), async {
            let credentials = provider.seed_connect_token(&session).await?;
            session.connect(credentials, false).await?;
            session.dealer().start().await?;
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        })
        .await;
        if !matches!(login, Ok(Ok(()))) {
            session.shutdown();
            login??;
        }
        let closed = CancellationToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.own = device_id.into();
            state.connection = Some(Connection {
                session: session.clone(),
                provider: provider.clone(),
                closed: closed.clone(),
            });
        }
        let discovery = self.discover_lan(device_id);
        tokio::pin!(discovery);
        let web = self.poll_web(provider, device_id, host);
        tokio::pin!(web);
        let cluster_refresh = self.poll_cluster(&session, device_id);
        tokio::pin!(cluster_refresh);
        let sync_queue = self.resolve_queue_metadata(provider, host);
        let mut changes = self.changes.subscribe();
        let initial = self.snapshot();
        let mut sent = (Instant::now(), initial.clone());
        let _ = host.send(Event::Connect(Box::new(initial))).await;
        tokio::pin!(sync_queue);
        let refresh_token = async {
            let mut timer = tokio::time::interval(Duration::from_secs(30));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            timer.tick().await;
            loop {
                timer.tick().await;
                if login_replaced()
                    || (provider.seed_connect_token(&session).await.is_err()
                        && !provider.is_connected())
                {
                    break;
                }
            }
        };
        tokio::pin!(refresh_token);
        let mut registered = false;
        let mut web_only = false;
        let registration_deadline = tokio::time::sleep(Duration::from_secs(25));
        tokio::pin!(registration_deadline);
        let error = loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break None,
                _ = self.login_changed.notified() => if login_replaced() { break None; },
                _ = &mut discovery => unreachable!("LAN discovery retries while connected"),
                _ = &mut web => unreachable!("Web polling runs while connected"),
                _ = &mut cluster_refresh => unreachable!("Connect refresh runs while connected"),
                _ = &mut registration_deadline, if !registered && !web_only => {
                    if self.status().state != ConnectionState::Ready {
                        break Some("Spotify Connect registration timed out");
                    }
                    web_only = true;
                }
                _ = &mut sync_queue => unreachable!("Spotify queue sync runs while connected"),
                Ok(()) = changes.changed() => {
                    let snapshot = self.snapshot();
                    if Self::tells_more(&snapshot, &sent) {
                        sent = (Instant::now(), snapshot.clone());
                        let _ = host.send(Event::Connect(Box::new(snapshot))).await;
                    }
                },
                connection_id = connection_ids.next() => {
                    let Some(Ok(connection_id)) = connection_id else { break Some("Spotify Connect disconnected"); };
                    session.set_connection_id(&connection_id);
                    if let Some(cluster) = fetch_cluster(&session, PutStateReason::NEW_DEVICE).await {
                        registered = true;
                        self.cluster(device_id, &cluster);
                    }
                }
                update = updates.next() => {
                    match update {
                        Some(Ok(update)) if registered => {
                            if let Some(cluster) = update.cluster.as_ref() {
                                self.cluster(device_id, cluster);
                            }
                        }
                        None => break Some("Spotify Connect device updates disconnected"),
                        _ => {}
                    }
                }
                _ = &mut refresh_token => break None,
            }
        };
        closed.cancel();
        self.connecting(error.map(str::to_owned));
        if login_replaced() && !self.shutdown.is_cancelled() {
            self.leave(host).await;
        }
        let _ = host.send(Event::Connect(Box::new(self.snapshot()))).await;
        if registered {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                session.spclient().delete_connect_state_request(),
            )
            .await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), session.dealer().close()).await;
        session.shutdown();
        error.map_or(Ok(()), |error| Err(io::Error::other(error).into()))
    }

    fn cluster(&self, own: &str, cluster: &Cluster) {
        let mut state = self.state.lock().unwrap();
        if cluster.changed_timestamp_ms != 0 && cluster.changed_timestamp_ms < state.cluster_at {
            return;
        }
        state.own = own.into();
        state.cluster_at = cluster.changed_timestamp_ms.max(state.cluster_at);
        state.cluster_revision = state.cluster_revision.wrapping_add(1);
        state.status.state = ConnectionState::Ready;
        state.status.error = None;
        state.registered_devices = cluster.device.clone();
        state.status.active_device_id = Some(&cluster.active_device_id)
            .filter(|id| !id.is_empty() && id.as_str() != own)
            .cloned();
        state.status.playback = state
            .status
            .active_device_id
            .as_ref()
            .and_then(|_| remote_playback(cluster));
        state.cluster_playback_timestamp = cluster
            .player_state
            .as_ref()
            .map(|player| player.timestamp)
            .filter(|timestamp| *timestamp > 0);
        state.tracks.cluster(cluster);
        state.cluster_controls = cluster_controls(cluster);
        state.playback_at = Some(Instant::now());
        state.update_devices(own);
        self.changed();
    }

    async fn poll_cluster(&self, session: &Session, own: &str) {
        let mut last_refresh = Instant::now();
        let mut due = last_refresh + self.device_refresh_interval();
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(due.into()) => {
                    last_refresh = Instant::now();
                    if !session.connection_id().is_empty()
                        && let Some(cluster) = fetch_cluster(session, PutStateReason::PICKER_OPENED).await
                    {
                        self.cluster(own, &cluster);
                    }
                    due = last_refresh + self.device_refresh_interval();
                }
                _ = self.refresh_cluster.notified() => {
                    // Reopening the picker can request a refresh without flooding Spotify.
                    due = due.min((last_refresh + Duration::from_secs(3)).max(Instant::now()));
                }
            }
        }
    }

    async fn discover_lan(&self, own: &str) {
        loop {
            let _ = lan::discover(|receivers| {
                let mut state = self.state.lock().unwrap();
                state.lan_speakers = receivers.iter().flat_map(Receiver::speakers).collect();
                state.receivers = receivers;
                if state.status.state == ConnectionState::Ready {
                    state.update_devices(own);
                    self.changed();
                }
            })
            .await;
            // A browser failure says nothing about the last discovered devices.
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    }

    #[cfg(test)]
    fn update_lan_speakers(&self, own: &str, speakers: Vec<lan::Speaker>) {
        let mut state = self.state.lock().unwrap();
        state.lan_speakers = speakers;
        if state.status.state == ConnectionState::Ready {
            state.update_devices(own);
        }
    }

    async fn poll_web(&self, provider: &SpotifyProvider, own: &str, _host: &Host) {
        let mut device_due = Instant::now();
        let mut playback_due = device_due;
        let mut queue_due = device_due;
        let mut playback_retry_at = device_due;
        let mut device_retry_at = device_due;
        let mut last_device_poll = device_due;
        loop {
            let now = Instant::now();
            if now >= device_due || now >= playback_due {
                let list = now >= device_due;
                let revision = self.state.lock().unwrap().cluster_revision;
                let error = if list {
                    last_device_poll = now;
                    device_due = now + self.device_refresh_interval();
                    match web::Request::devices(provider).await {
                        Ok(devices) => {
                            let mut state = self.state.lock().unwrap();
                            state.status.state = ConnectionState::Ready;
                            state.status.error = None;
                            state.status.web_authorization_required = false;
                            state.web_devices = devices;
                            state.web_devices_at = Some(Instant::now());
                            state.update_devices(own);
                            self.changed();
                            None
                        }
                        Err(error) => Some(error),
                    }
                } else {
                    let interval = if self.linked() || self.changes.receiver_count() > 2 {
                        4
                    } else {
                        20
                    };
                    playback_due = now + Duration::from_secs(interval);
                    match web::Request::playback(provider).await {
                        Ok(playback) => {
                            {
                                let mut state = self.state.lock().unwrap();
                                // Discard a poll that began before an active-device change.
                                if state.cluster_revision != revision
                                    && playback
                                        .as_ref()
                                        .and_then(|playback| playback.device.as_ref())
                                        .and_then(|device| device.id.as_deref())
                                        != state.status.active_device_id.as_deref()
                                {
                                    continue;
                                }
                                state.web_playback = playback;
                                state.web_at = Some(Instant::now());
                                state.web_revision = revision;
                                state.update_devices(own);
                                self.changed();
                            }
                            if self.linked() && now >= queue_due {
                                queue_due = now + Duration::from_secs(4);
                                match tokio::time::timeout(
                                    Duration::from_secs(2),
                                    web::Request::queue(provider),
                                )
                                .await
                                {
                                    Ok(Ok(queue)) => {
                                        self.state.lock().unwrap().tracks.web(queue);
                                        self.changed();
                                    }
                                    Ok(Err(error)) => queue_due = now + error.backoff(),
                                    Err(_) => queue_due = now + Duration::from_secs(10),
                                }
                            }
                            None
                        }
                        Err(error) => Some(error),
                    }
                };
                if let Some(error) = error {
                    let retry_at = Instant::now() + error.backoff();
                    if list {
                        device_retry_at = retry_at;
                        device_due = retry_at;
                    } else {
                        playback_retry_at = retry_at;
                        playback_due = retry_at;
                    }
                    let mut state = self.state.lock().unwrap();
                    state.status.web_authorization_required |= error.needs_authorization();
                    state.update_devices(own);
                    self.changed();
                }
                continue;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(device_due.min(playback_due).into()) => {},
                _ = self.refresh_web.notified() => {
                    playback_due = playback_due.min(Instant::now() + Duration::from_millis(450)).max(playback_retry_at);
                }
                _ = self.refresh_devices.notified() => {
                    device_due = device_due.min((last_device_poll + Duration::from_secs(3)).max(Instant::now())).max(device_retry_at);
                }
                _ = self.web_authorized.notified() => {
                    device_due = Instant::now();
                    device_retry_at = device_due;
                    playback_due = device_due;
                    playback_retry_at = device_due;
                }
            }
        }
    }

    pub(crate) fn session(&self) -> SessionPlayback {
        let mut state = self.state.lock().unwrap();
        let status = Self::status_from(&mut state);
        let item = state.fresh_web_playback().and_then(|web| web.item.as_ref());
        let queue = Arc::new(state.tracks.snapshot(status.playback.as_ref(), item));
        let device_name = status
            .devices
            .iter()
            .find(|device| Some(&device.id) == status.active_device_id.as_ref())
            .map(|device| device.name.clone());
        SessionPlayback {
            queue,
            playback: status.playback,
            error: status.error,
            output: SessionOutput {
                device_name,
                device_id: status.active_device_id,
                volume_percent: status
                    .controls
                    .volume_percent
                    .filter(|_| status.controls.supports_volume),
                disallowed: status.controls.disallowed,
            },
        }
    }

    async fn resolve_queue_metadata(&self, provider: &SpotifyProvider, _host: &Host) {
        let mut changes = self.changes.subscribe();
        while changes.changed().await.is_ok() {
            if !self.linked() {
                continue;
            }
            let missing = {
                let mut state = self.state.lock().unwrap();
                let status = Self::status_from(&mut state);
                status
                    .playback
                    .map_or_else(Vec::new, |p| state.tracks.missing(&p.uri))
            };
            let fetched = futures_util::stream::iter(missing)
                .map(|uri| async move {
                    let id = uri.rsplit(':').next().unwrap_or_default();
                    let result = tokio::time::timeout(IO_TIMEOUT, provider.track_metadata(id))
                        .await
                        .ok()
                        .and_then(Result::ok);
                    (uri, result)
                })
                .buffer_unordered(4);
            futures_util::pin_mut!(fetched);
            while let Some((uri, result)) = fetched.next().await {
                self.state
                    .lock()
                    .unwrap()
                    .tracks
                    .catalog
                    .insert(uri, result);
                self.changed();
            }
        }
    }

    async fn start(
        &self,
        route: &Route,
        connection: &Connection,
        uris: &[String],
        position_ms: u32,
    ) -> ProviderResult<()> {
        if !route.restricted
            && let Some(id) = &route.web
        {
            match web::Request::start(&connection.provider, id, uris, position_ms).await {
                Ok(()) => return Ok(()),
                Err(error) if route.cluster.is_none() || !error.rejected() => {
                    return Err(error.into());
                }
                Err(_) => {}
            }
        }
        send_command(
            &connection.session,
            cluster_target(route)?,
            play_uris(uris, position_ms),
        )
        .await
    }

    pub(crate) async fn change_queue(
        &self,
        host: &Host,
        base: u64,
        queue: &Value,
        play: Option<&str>,
    ) -> ProviderResult<bool> {
        let _commands = self.commands.lock().await;
        if !self.linked() || self.session().queue["revision"].as_u64() != Some(base) {
            return Ok(false);
        }
        let connection = self.connection()?;
        tokio::select! {
            _ = connection.closed.cancelled() => Err(io::Error::other("Spotify Connect is reconnecting").into()),
            result = self.send_queue(host, &connection, queue, play) => {
                result?;
                self.refresh_web.notify_one();
                Ok(true)
            }
        }
    }

    async fn send_queue(
        &self,
        host: &Host,
        connection: &Connection,
        queue: &Value,
        play: Option<&str>,
    ) -> ProviderResult<()> {
        let session = self.session();
        let old = &*session.queue;
        let route = session
            .output
            .device_id
            .as_deref()
            .and_then(|id| self.route(id))
            .ok_or_else(|| io::Error::other("No Spotify Connect device is active"))?;
        let current = &queue["current"];
        let track_id = current["globalTrackId"].as_str();
        if play.is_some() && play != track_id {
            return Err(
                io::Error::other("The selected song changed before playback started").into(),
            );
        }
        let tracks = queue["tracks"]
            .as_array()
            .ok_or_else(|| io::Error::other("Invalid Spotify queue"))?;
        let find = |entry: &Value| {
            tracks
                .iter()
                .find(|track| track["globalId"] == entry["globalTrackId"])
                .ok_or_else(|| io::Error::other("Song metadata is missing from the queue"))
        };
        let changed_song = play.is_some() || current != &old["current"];
        let upcoming = queue["upcoming"]
            .as_array()
            .ok_or_else(|| io::Error::other("Invalid Spotify queue"))?;
        if current.is_null() {
            return self.dispatch(Command::Pause, host, connection).await;
        }
        if !changed_song && queue["upcoming"] == old["upcoming"] {
            return Ok(());
        }
        let old_upcoming = old["upcoming"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if !changed_song && upcoming.starts_with(old_upcoming) {
            for entry in &upcoming[old_upcoming.len()..] {
                let uri = queue::match_uri(&connection.provider, find(entry)?).await?;
                self.dispatch(Command::Queue { uri }, host, connection)
                    .await?;
            }
            return Ok(());
        }
        let upcoming_tracks = upcoming
            .iter()
            .take(100)
            .map(|entry| find(entry).cloned())
            .collect::<Result<Vec<_>, _>>()?;
        let provider = &connection.provider;
        let next = futures_util::stream::iter(upcoming_tracks)
            .map(|track| async move { queue::match_uri(provider, &track).await })
            .buffered(4);
        futures_util::pin_mut!(next);
        if changed_song {
            let uri = queue::match_uri(&connection.provider, find(current)?).await?;
            let mut uris = vec![uri.clone()];
            let deadline = tokio::time::sleep(Duration::from_secs(3));
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    biased;
                    _ = &mut deadline => break,
                    candidate = next.next() => match candidate {
                        Some(Ok(next)) => uris.push(next),
                        Some(Err(_)) => {},
                        None => break,
                    }
                }
            }
            self.start(&route, connection, &uris, 0).await?;
            return self.wait_for_target(&route, Some(&uri)).await;
        }
        let id = route.cluster.as_deref().ok_or_else(|| {
            io::Error::other(
                "This Spotify device only supports adding songs to the end of its queue",
            )
        })?;
        let mut next_tracks = Vec::new();
        while let Some(uri) = next.next().await {
            next_tracks.push(json!({"uri": uri?, "metadata": {"is_queued": "true"}}));
        }
        let prev_tracks = old["history"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["globalTrackId"].as_str())
            .map(|id| {
                if id.starts_with("spotify:episode:") {
                    id.to_owned()
                } else {
                    format!("spotify:track:{}", id.trim_start_matches("spotify:"))
                }
            })
            .map(|uri| json!({"uri": uri}))
            .collect::<Vec<_>>();
        send_command(&connection.session, id, json!({
            "endpoint": "set_queue", "next_tracks": next_tracks, "prev_tracks": prev_tracks, "queue_revision": ""
        })).await
    }

    pub async fn command(&self, command: Command, host: &Host) -> ProviderResult<()> {
        let _commands = self.commands.lock().await;
        if matches!(command, Command::Disconnect) {
            let status = self.status();
            if self.linked() && status.playback.is_some_and(|p| p.playing || p.buffering) {
                let connection = self.connection()?;
                self.dispatch(Command::Pause, host, &connection).await?;
            }
            self.leave(host).await;
            self.state.lock().unwrap().selected = None;
            self.changed();
            return Ok(());
        }
        if !matches!(command, Command::Transfer { .. }) && !self.linked() {
            return Err(io::Error::other("Select a Spotify Connect device first").into());
        }
        let connection = self.connection()?;
        let seek = if let Command::Seek { position_ms } = command {
            let status = self.status();
            status
                .active_device_id
                .zip(status.playback)
                .map(|(device_id, playback)| PendingSeek {
                    device_id,
                    uri: playback.uri,
                    position_ms: position_ms.min(playback.duration_ms),
                    accepted_at: Instant::now(),
                })
        } else {
            None
        };
        tokio::select! {
            biased;
            _ = connection.closed.cancelled() => Err(io::Error::other("Spotify Connect is reconnecting").into()),
            result = self.dispatch(command, host, &connection) => {
                result?;
                if let Some(mut seek) = seek {
                    seek.accepted_at = Instant::now();
                    self.state.lock().unwrap().pending_seek = Some(seek);
                    self.changed();
                }
                self.refresh_web.notify_one();
                Ok(())
            }
        }
    }

    fn connection(&self) -> ProviderResult<Connection> {
        self.state
            .lock()
            .unwrap()
            .connection
            .clone()
            .ok_or_else(|| io::Error::other("Spotify Connect is reconnecting").into())
    }

    async fn dispatch(
        &self,
        command: Command,
        host: &Host,
        connection: &Connection,
    ) -> ProviderResult<()> {
        let status = self.status();
        if status.state != ConnectionState::Ready {
            return Err(io::Error::other("Spotify Connect is reconnecting").into());
        }
        let command = match command {
            Command::Volume { percent } => Command::Volume {
                percent: percent.min(100),
            },
            Command::Queue { ref uri } | Command::Start { ref uri, .. } if !track_uri(uri) => {
                return Err(io::Error::other("Invalid Spotify track or episode").into());
            }
            command => command,
        };
        let own = connection.session.device_id();
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id));
        if let Command::Transfer { device_id } = command {
            return self.transfer(&device_id, &status, host, connection).await;
        }
        let target =
            active.ok_or_else(|| io::Error::other("No Spotify Connect device is active"))?;
        let route = self.route(target).unwrap_or_else(|| Route {
            cluster: Some(target.into()),
            ..Route::default()
        });
        if !route.restricted
            && let Some(id) = &route.web
        {
            match web::Request::command(&connection.provider, id, &command).await {
                Ok(()) => return Ok(()),
                Err(error) if route.cluster.is_none() || !error.rejected() => {
                    return Err(error.into());
                }
                Err(_) => {}
            }
        }
        let id = route.cluster.as_deref().ok_or_else(|| {
            io::Error::other("This Spotify device only accepts commands from Spotify")
        })?;
        if let Command::Volume { percent } = command {
            let path = format!("/connect-state/v1/connect/volume/from/{own}/to/{id}");
            let body = serde_json::to_vec(&json!({ "volume": connect_volume(percent) }))?;
            tokio::time::timeout(
                IO_TIMEOUT,
                connection.session.spclient().request(
                    &reqwest::Method::PUT,
                    &path,
                    None,
                    Some(&body),
                ),
            )
            .await??;
            return Ok(());
        }
        send_command(&connection.session, id, transport_command(command)).await
    }

    fn route(&self, device_id: &str) -> Option<Route> {
        self.state.lock().unwrap().routes.get(device_id).cloned()
    }

    async fn transfer(
        &self,
        device_id: &str,
        status: &Status,
        host: &Host,
        connection: &Connection,
    ) -> ProviderResult<()> {
        status
            .devices
            .iter()
            .find(|device| device.id == device_id && device.can_transfer)
            .ok_or_else(|| {
                io::Error::other("This Spotify device can no longer receive playback")
            })?;
        let mut route = self
            .route(device_id)
            .ok_or_else(|| io::Error::other("This Spotify device is unavailable"))?;
        if let Some(receiver) = route.receiver.take() {
            let speaker = receiver
                .speakers()
                .into_iter()
                .find(|speaker| discovery_id(speaker) == device_id)
                .ok_or_else(|| {
                    io::Error::other("This Spotify receiver changed during discovery")
                })?;
            self.activate(connection, &receiver).await?;
            self.web_authorized.notify_one();
            route = self.wait_for_receiver(&speaker, connection).await?;
        }
        // Sample Ambra's queue after receiver activation so the handoff carries
        // the current track and position even if activation took several seconds.
        let handoff = host.connect_handoff().await?;
        let status = self.status();
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id) && status.playback.is_some());
        if let Some(current) = handoff.current.as_ref().filter(|track| {
            matches!(
                track["provider"].as_str(),
                Some("qobuz" | "tidal" | "spotify")
            )
        }) {
            let uri = tokio::time::timeout(
                Duration::from_secs(12),
                queue::match_uri(&connection.provider, current),
            )
            .await
            .map_err(|_| {
                io::Error::other("Spotify took too long to find the matching recording")
            })??;
            let position = host.connect_position(&handoff).await?.ok_or_else(|| {
                io::Error::other("Ambra playback changed. Choose the device again.")
            })?;
            self.start(&route, connection, std::slice::from_ref(&uri), position)
                .await?;
            self.wait_for_target(&route, Some(&uri)).await?;
        } else if let Some(source) = active.filter(|source| *source != device_id) {
            self.transfer_remote(connection, &route, source, &status)
                .await?;
        }
        host.connect_enter(&handoff).await?;
        self.linked.store(true, Ordering::Release);
        self.state.lock().unwrap().selected = route.cluster.or(route.web);
        self.changed();
        Ok(())
    }

    async fn transfer_remote(
        &self,
        connection: &Connection,
        route: &Route,
        source: &str,
        status: &Status,
    ) -> ProviderResult<()> {
        if !route.restricted
            && let Some(id) = &route.web
        {
            let playing = status
                .playback
                .as_ref()
                .is_some_and(|playback| playback.playing || playback.buffering);
            match web::Request::transfer(&connection.provider, id, playing).await {
                Ok(()) => return self.wait_for_target(route, None).await,
                Err(error) if route.cluster.is_none() || !error.rejected() => {
                    return Err(error.into());
                }
                Err(_) => {}
            }
        }
        let id = cluster_target(route)?;
        let source = self.route(source).and_then(|route| route.cluster);
        let (from, alternate) = if route.restricted {
            (
                id,
                source
                    .as_deref()
                    .filter(|source| *source != id)
                    .unwrap_or(connection.session.device_id()),
            )
        } else {
            (source.as_deref().unwrap_or(id), id)
        };
        let spclient = connection.session.spclient();
        let result = tokio::time::timeout(IO_TIMEOUT, spclient.transfer(from, id, None)).await?;
        if let Err(error) = result {
            // One of these routes uses the target ID as the source,
            // asking Spotify to transfer from whichever device is active.
            use librespot_core::error::ErrorKind;
            if from == alternate
                || !matches!(
                    error.kind,
                    ErrorKind::NotFound
                        | ErrorKind::FailedPrecondition
                        | ErrorKind::InvalidArgument
                        | ErrorKind::PermissionDenied
                )
            {
                return Err(error.into());
            }
            tokio::time::timeout(IO_TIMEOUT, spclient.transfer(alternate, id, None)).await??;
        }
        self.wait_for_target(route, None).await
    }

    async fn wait_for_target(&self, route: &Route, uri: Option<&str>) -> ProviderResult<()> {
        let mut changes = self.changes.subscribe();
        self.refresh_web.notify_one();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let status = self.status();
                if let Some(active) = status.active_device_id
                    && (route.cluster.as_ref() == Some(&active)
                        || route.web.as_ref() == Some(&active)
                        || self.route(&active).is_some_and(|active| {
                            active.cluster.is_some() && active.cluster == route.cluster
                                || active.web.is_some() && active.web == route.web
                        }))
                    && uri.is_none_or(|uri| {
                        status
                            .playback
                            .as_ref()
                            .is_some_and(|playback| playback.uri == uri)
                    })
                {
                    return Ok(());
                }
                changes.changed().await?;
            }
        })
        .await
        .map_err(|_| {
            io::Error::other(
                "Spotify did not confirm the transfer. Check the target device and try again",
            )
        })?
    }

    async fn activate(&self, connection: &Connection, receiver: &Receiver) -> ProviderResult<()> {
        match receiver {
            Receiver::Spotify { .. } if receiver.is_sonos() => Ok(()),
            Receiver::Spotify { endpoint, info } => {
                zeroconf::activate(endpoint, info, &connection.session)
                    .await
                    .map_err(|error| io::Error::other(error.to_string()).into())
            }
            Receiver::Cast { address, name, .. } => {
                let (address, name) = (*address, name.clone());
                let session = connection.session.clone();
                let closed = connection.closed.clone();
                let runtime = tokio::runtime::Handle::current();
                tokio::task::spawn_blocking(move || {
                    cast::start(address, &name, |client, device| {
                        runtime.block_on(async {
                            let token = tokio::select! {
                                biased;
                                _ = closed.cancelled() => anyhow::bail!("Spotify sign-in changed"),
                                token = cast::device_token(&session, client, device) => token?,
                            };
                            anyhow::ensure!(!closed.is_cancelled(), "Spotify sign-in changed");
                            Ok(token)
                        })
                    })
                })
                .await?
                .map_err(|error| io::Error::other(error.to_string()).into())
            }
        }
    }

    async fn wait_for_receiver(
        &self,
        speaker: &lan::Speaker,
        connection: &Connection,
    ) -> ProviderResult<Route> {
        let mut changes = self.changes.subscribe();
        self.refresh_web.notify_one();
        let route = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                {
                    let state = self.state.lock().unwrap();
                    if let Some(device) = state.status.devices.iter().find(|device| {
                        device.can_transfer
                            && (device.discovery_ids.contains(&discovery_id(speaker))
                                || (speaker.cast_key.is_some() && device.id == speaker.id))
                            && state
                                .routes
                                .get(&device.id)
                                .is_some_and(|route| route.receiver.is_none())
                    }) {
                        return state.routes.get(&device.id).cloned();
                    }
                }
                if changes.changed().await.is_err() || connection.closed.is_cancelled() {
                    return None;
                }
            }
        })
        .await
        .ok()
        .flatten();
        route.ok_or_else(|| io::Error::other("The receiver signed in but Spotify has not made it available yet. Try selecting it again").into())
    }
}

impl State {
    fn apply_pending_seek(&mut self, status: &mut Status, sample_at: Option<Instant>) {
        let Some(seek) = &self.pending_seek else {
            return;
        };
        if let Some(playback) = &mut status.playback
            && status.active_device_id.as_ref() == Some(&seek.device_id)
            && playback.uri == seek.uri
        {
            let elapsed = if playback.playing && !playback.buffering {
                ms(seek.accepted_at.elapsed())
            } else {
                0
            };
            let expected = seek
                .position_ms
                .saturating_add(elapsed)
                .min(playback.duration_ms);
            // Keep the accepted seek if Spotify has sent no new sample. Give a newer
            // sample a short window to catch up before letting it override the seek.
            if sample_at.is_none_or(|at| at < seek.accepted_at)
                || (seek.accepted_at.elapsed() < SEEK_CONFIRM_TIMEOUT
                    && playback.position_ms.abs_diff(expected) > 1500)
            {
                playback.position_ms = expected;
                return;
            }
        }
        self.pending_seek = None;
    }

    fn fresh_web_playback(&self) -> Option<&web::Playback> {
        self.web_at
            .filter(|at| at.elapsed() < Duration::from_secs(45))?;
        self.web_playback.as_ref()
    }

    fn update_devices(&mut self, own: &str) {
        let mut devices: Vec<Device> = Vec::new();
        let mut routes = HashMap::new();
        let mut seen = HashMap::<_, usize>::new();
        let mut registered: Vec<_> = self
            .registered_devices
            .iter()
            .filter(|(id, info)| {
                id.as_str() != own
                    && valid_device_id(id)
                    && !info.is_offline
                    && (!info.capabilities.hidden
                        || info.can_play
                        || info.capabilities.can_be_player)
            })
            .collect();
        registered.sort_by_key(|(id, _)| (self.status.active_device_id.as_ref() != Some(*id), *id));
        let shown = |info: &DeviceInfo| {
            let alias = info.selected_alias_id;
            let group = [&info.deduplication_id, &info.device_id]
                .into_iter()
                .find(|id| valid_device_id(id));
            group.map(|id| (id.clone(), alias))
        };
        for (id, info) in &registered {
            let group = shown(info);
            let mut discovery_ids = vec![discovery_key(id, None)];
            if info.selected_alias_id != 0 {
                let alias = info.selected_alias_id.to_string();
                for id in [id.as_str(), &info.device_id, &info.deduplication_id] {
                    if valid_device_id(id) {
                        discovery_ids
                            .extend([discovery_key(id, None), discovery_key(id, Some(&alias))]);
                    }
                }
            } else {
                for id in [&info.device_id, &info.deduplication_id] {
                    if valid_device_id(id) {
                        discovery_ids.push(discovery_key(id, None));
                    }
                }
            }
            if let Some(group) = group {
                match seen.entry(group) {
                    std::collections::hash_map::Entry::Occupied(entry) => {
                        devices[*entry.get()].discovery_ids.extend(discovery_ids);
                        continue;
                    }
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        entry.insert(devices.len());
                    }
                }
            }
            devices.push(Device {
                id: (*id).clone(),
                name: if info.name.is_empty() {
                    "Spotify device".into()
                } else {
                    info.name.clone()
                },
                can_transfer: info.disallow_transfer_reasons.is_empty()
                    && (info.can_play || info.capabilities.can_be_player),
                requires_activation: false,
                restricted: false,
                discovery_ids,
            });
            routes.insert(
                (*id).clone(),
                Route {
                    cluster: Some((*id).clone()),
                    ..Route::default()
                },
            );
        }
        let web_active = self
            .fresh_web_playback()
            .and_then(|playback| playback.device.as_ref());
        for web in self.web_devices.iter().chain(web_active) {
            let Some(id) = web.id.as_deref().filter(|id| valid_device_id(id)) else {
                if self.web_revision == self.cluster_revision
                    && (web.is_active || web_active.is_some_and(|active| std::ptr::eq(active, web)))
                {
                    if let Some(route) = self
                        .status
                        .active_device_id
                        .as_ref()
                        .and_then(|id| routes.get_mut(id))
                    {
                        route.restricted = true;
                        if let Some(device) = devices.iter_mut().find(|device| {
                            Some(&device.id) == self.status.active_device_id.as_ref()
                        }) {
                            device.restricted = true;
                        }
                    }
                }
                continue;
            };
            if id == own {
                continue;
            }
            let key = discovery_key(id, None);
            let exact = devices.iter().position(|device| device.id == id);
            let mut aliases = devices
                .iter()
                .enumerate()
                .filter(|(_, device)| device.discovery_ids.contains(&key));
            let alias = aliases
                .next()
                .filter(|_| aliases.next().is_none())
                .map(|(i, _)| i);
            if let Some(index) = exact.or(alias) {
                let device = &mut devices[index];
                let route = routes.get_mut(&device.id).unwrap();
                if route.web.is_none() || id == device.id || web.is_active {
                    route.web = Some(id.into());
                }
                route.restricted |= web.is_restricted;
                device.restricted = route.restricted;
            } else {
                devices.push(Device {
                    id: id.into(),
                    name: web.name.clone(),
                    can_transfer: !web.is_restricted,
                    requires_activation: false,
                    restricted: web.is_restricted,
                    discovery_ids: vec![key],
                });
                routes.insert(
                    id.into(),
                    Route {
                        web: Some(id.into()),
                        restricted: web.is_restricted,
                        ..Route::default()
                    },
                );
            }
        }

        for speaker in &self.lan_speakers {
            if speaker.id == own {
                continue;
            }
            let key = discovery_id(speaker);
            let receiver = self.receivers.iter().find(|receiver| {
                receiver
                    .speakers()
                    .iter()
                    .any(|candidate| discovery_id(candidate) == key)
            });
            let cast_duplicate = speaker.cast_key.is_some()
                && self.lan_speakers.iter().any(|other| {
                    other.id == speaker.id
                        && other.cast_key.is_some()
                        && other.cast_key != speaker.cast_key
                });
            let matched = devices.iter_mut().find(|device| {
                device.discovery_ids.contains(&key)
                    || (!cast_duplicate
                        && device
                            .discovery_ids
                            .contains(&discovery_key(&speaker.id, None))
                        && (speaker.alias_id.is_none()
                            || device.name.eq_ignore_ascii_case(&speaker.name)))
            });
            if let Some(device) = matched {
                if !device.discovery_ids.contains(&key) {
                    device.discovery_ids.push(key);
                }
                if receiver.is_some_and(Receiver::is_sonos) {
                    device.restricted = true;
                    if let Some(route) = routes.get_mut(&device.id) {
                        route.restricted = true;
                        if route.cluster.is_none() {
                            route.cluster = Some(speaker.id.clone());
                            device.can_transfer = true;
                        }
                    }
                }
                continue;
            }
            if routes.contains_key(&key) {
                continue;
            }
            let sonos = receiver.is_some_and(Receiver::is_sonos);
            devices.push(Device {
                id: key.clone(),
                name: speaker.name.clone(),
                can_transfer: receiver.is_some(),
                requires_activation: !sonos,
                restricted: sonos,
                discovery_ids: vec![key.clone()],
            });
            routes.insert(
                key,
                Route {
                    cluster: sonos.then(|| speaker.id.clone()),
                    restricted: sonos,
                    receiver: receiver.filter(|_| !sonos).cloned(),
                    ..Route::default()
                },
            );
        }
        devices.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
        self.status.devices = devices;
        self.routes = routes;
    }
}

fn discovery_key(id: &str, alias: Option<&str>) -> String {
    format!("lan:{id}:{}", alias.unwrap_or_default())
}

fn discovery_id(speaker: &lan::Speaker) -> String {
    speaker
        .cast_key
        .clone()
        .unwrap_or_else(|| discovery_key(&speaker.id, speaker.alias_id.as_deref()))
}

fn cluster_target(route: &Route) -> io::Result<&str> {
    route
        .cluster
        .as_deref()
        .ok_or_else(|| io::Error::other("This Spotify device cannot accept a Connect transfer"))
}

fn track_uri(uri: &str) -> bool {
    uri.strip_prefix("spotify:track:")
        .or_else(|| uri.strip_prefix("spotify:episode:"))
        .is_some_and(|id| id.len() == 22 && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

fn connect_volume(percent: u8) -> u32 {
    u32::from(percent.min(100)) * u32::from(u16::MAX) / 100
}

fn volume_percent(volume: u32) -> u8 {
    ((volume.min(u32::from(u16::MAX)) * 100 + 32767) / u32::from(u16::MAX)) as u8
}

fn web_playback(playback: &web::Playback) -> Option<Playback> {
    let item = playback.item.as_ref()?;
    Some(Playback {
        uri: item.uri.clone(),
        title: item.name.clone(),
        position_ms: playback.progress_ms?.min(item.duration_ms),
        duration_ms: item.duration_ms,
        playing: playback.is_playing,
        buffering: false,
    })
}

fn cluster_controls(cluster: &Cluster) -> Controls {
    let device = cluster.device.get(&cluster.active_device_id);
    let player = cluster.player_state.as_ref();
    let options = player.and_then(|player| player.options.as_ref());
    let disallowed = player
        .and_then(|player| player.restrictions.as_ref())
        .map_or_else(Vec::new, |r| {
            [
                ("pausing", &r.disallow_pausing_reasons),
                ("resuming", &r.disallow_resuming_reasons),
                ("seeking", &r.disallow_seeking_reasons),
                ("skipping_prev", &r.disallow_skipping_prev_reasons),
                ("skipping_next", &r.disallow_skipping_next_reasons),
                (
                    "toggling_repeat_context",
                    &r.disallow_toggling_repeat_context_reasons,
                ),
                (
                    "toggling_repeat_track",
                    &r.disallow_toggling_repeat_track_reasons,
                ),
                ("toggling_shuffle", &r.disallow_toggling_shuffle_reasons),
            ]
            .into_iter()
            .filter(|(_, reasons)| !reasons.is_empty())
            .map(|(action, _)| action.into())
            .collect()
        });
    Controls {
        volume_percent: device.map(|device| volume_percent(device.volume)),
        supports_volume: device.is_some_and(|device| device.capabilities.volume_steps > 0),
        shuffle: options.map(|options| options.shuffling_context),
        repeat: options
            .map(|options| repeat_mode(options.repeating_context, options.repeating_track)),
        disallowed,
    }
}

fn repeat_mode(context: bool, track: bool) -> RepeatMode {
    if track {
        RepeatMode::Track
    } else if context {
        RepeatMode::Context
    } else {
        RepeatMode::Off
    }
}

fn remote_playback(cluster: &Cluster) -> Option<Playback> {
    if cluster.active_device_id.is_empty() {
        return None;
    }
    let player = cluster.player_state.as_ref()?;
    let track = player.track.as_ref()?;
    let playing = player.is_playing && !player.is_paused;
    let progressed = if playing && !player.is_buffering && player.timestamp > 0 {
        cluster
            .server_timestamp_ms
            .saturating_sub(player.timestamp)
            .clamp(0, player.duration.max(0))
    } else {
        0
    };
    let duration_ms = player.duration.clamp(0, i64::from(u32::MAX)) as u32;
    Some(Playback {
        uri: track.uri.clone(),
        title: track
            .metadata
            .get("title")
            .or_else(|| track.metadata.get("name"))
            .cloned()
            .unwrap_or_else(|| "Spotify playback".into()),
        position_ms: player
            .position_as_of_timestamp
            .saturating_add(progressed)
            .clamp(0, i64::from(duration_ms)) as u32,
        duration_ms,
        playing,
        buffering: player.is_buffering,
    })
}

fn transport_command(command: Command) -> Value {
    match command {
        Command::Play => json!({"endpoint": "resume"}),
        Command::Pause => json!({"endpoint": "pause"}),
        Command::Previous => json!({"endpoint": "skip_prev"}),
        Command::Next => json!({"endpoint": "skip_next"}),
        Command::Seek { position_ms } => {
            json!({"endpoint": "seek_to", "value": position_ms, "position": position_ms})
        }
        Command::Shuffle { enabled } => {
            json!({"endpoint": "set_shuffling_context", "value": enabled})
        }
        Command::Repeat { mode } => json!({"endpoint": "set_options",
            "repeating_context": mode == RepeatMode::Context, "repeating_track": mode == RepeatMode::Track}),
        Command::Queue { uri } => json!({"endpoint": "add_to_queue", "track": {"uri": uri}}),
        Command::Start { uri, position_ms } => play_uris(&[uri], position_ms.unwrap_or_default()),
        Command::Transfer { .. } | Command::Disconnect | Command::Volume { .. } => unreachable!(),
    }
}

fn play_uris(uris: &[String], position_ms: u32) -> Value {
    let uri = &uris[0];
    let tracks: Vec<_> = uris.iter().map(|uri| json!({"uri": uri})).collect();
    json!({
        "endpoint": "play",
        "context": { "uri": uri, "url": format!("context://{uri}"), "pages": [{"tracks": tracks}] },
        "play_origin": { "feature_identifier": "ambra" },
        "options": { "skip_to": { "track_uri": uri }, "seek_to": position_ms },
    })
}

async fn fetch_cluster(session: &Session, reason: PutStateReason) -> Option<Cluster> {
    let request = controller_state(session, reason);
    let bytes = tokio::time::timeout(
        Duration::from_secs(5),
        session.spclient().put_connect_state_request(&request),
    )
    .await
    .ok()?
    .ok()?;
    if bytes.is_empty() {
        return None;
    }
    <Cluster as protobuf::Message>::parse_from_bytes(&bytes).ok()
}

fn controller_state(session: &Session, reason: PutStateReason) -> PutStateRequest {
    PutStateRequest {
        member_type: EnumOrUnknown::new(MemberType::CONNECT_STATE),
        put_state_reason: EnumOrUnknown::new(reason),
        device: MessageField::some(ConnectDevice {
            device_info: MessageField::some(DeviceInfo {
                device_id: session.device_id().into(),
                client_id: session.client_id(),
                capabilities: MessageField::some(Capabilities {
                    hidden: true,
                    needs_full_player_state: true,
                    supports_gzip_pushes: true,
                    ..Capabilities::default()
                }),
                ..DeviceInfo::default()
            }),
            ..ConnectDevice::default()
        }),
        client_side_timestamp: epoch_ms(),
        ..PutStateRequest::default()
    }
}

async fn send_command(session: &Session, target: &str, mut command: Value) -> ProviderResult<()> {
    command["logging_params"] = json!({
        "device_identifier": session.device_id(),
        "command_id": uuid::Uuid::new_v4().simple().to_string(),
        "command_initiated_time": epoch_ms()
    });
    let body = serde_json::to_vec(&json!({ "command": command }))?;
    tokio::time::timeout(
        IO_TIMEOUT,
        session.spclient().connect_player_command(target, &body),
    )
    .await??;
    Ok(())
}

fn ms(duration: Duration) -> u32 {
    duration.as_millis().min(u128::from(u32::MAX)) as u32
}

pub(super) fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_hears_of_a_seek_on_the_device_but_not_of_time_passing() {
        let at = |position_ms: u32, playing: bool| {
            let playback = crate::connect::Playback { uri: "spotify:track:1".into(), title: "Song".into(), position_ms, duration_ms: 200_000, playing, buffering: false };
            ConnectSnapshot { status: Status { playback: Some(playback), ..Status::default() }, session: SessionPlayback::default() }
        };
        let sent = |position, playing| (Instant::now() - Duration::from_secs(10), at(position, playing));
        assert!(!Connect::tells_more(&at(40_000, true), &sent(30_000, true)));
        assert!(Connect::tells_more(&at(90_000, true), &sent(30_000, true)));
        assert!(Connect::tells_more(&at(30_100, true), &sent(30_000, true)), "a seek back");
        assert!(Connect::tells_more(&at(40_000, false), &sent(30_000, true)), "a pause");
        assert!(!Connect::tells_more(&at(30_000, false), &sent(30_000, false)));
    }

    use librespot_core::dealer::protocol;
    use librespot_protocol::player::{PlayerState, ProvidedTrack};

    pub(super) fn cluster(active: &str, changed_at: i64, paused: bool) -> Cluster {
        Cluster {
            active_device_id: active.into(),
            changed_timestamp_ms: changed_at,
            server_timestamp_ms: 10_750,
            device: [
                (
                    "speaker".into(),
                    DeviceInfo {
                        name: "Living Room".into(),
                        can_play: true,
                        ..DeviceInfo::default()
                    },
                ),
                (
                    "offline".into(),
                    DeviceInfo {
                        is_offline: true,
                        ..DeviceInfo::default()
                    },
                ),
            ]
            .into(),
            player_state: Some(PlayerState {
                track: Some(ProvidedTrack {
                    metadata: [("title".into(), "Test track".into())].into(),
                    ..ProvidedTrack::default()
                })
                .into(),
                position_as_of_timestamp: 16_000,
                timestamp: 10_000,
                duration: 180_000,
                is_playing: true,
                is_paused: paused,
                ..PlayerState::default()
            })
            .into(),
            ..Cluster::default()
        }
    }

    #[test]
    fn cluster_updates_follow_the_active_device_and_ignore_stale_state() {
        let connect = Connect::default();
        connect.cluster("ambra", &cluster("speaker", 20, true));
        connect.cluster("ambra", &cluster("offline", 10, false));
        let status = connect.status();
        assert_eq!(status.state, ConnectionState::Ready);
        assert_eq!(status.active_device_id.as_deref(), Some("speaker"));
        assert_eq!(
            status
                .devices
                .iter()
                .map(|d| d.id.as_str())
                .collect::<Vec<_>>(),
            ["speaker"]
        );
        let playback = status.playback.unwrap();
        assert_eq!(playback.position_ms, 16_000);
        assert!(!playback.playing);
        assert_eq!(
            remote_playback(&cluster("speaker", 20, false))
                .unwrap()
                .position_ms,
            16_750
        );
    }

    #[tokio::test]
    async fn controller_registration_cannot_receive_playback() {
        let session = Session::new(librespot_core::SessionConfig::default(), None);
        let state = controller_state(&session, PutStateReason::PICKER_OPENED);
        assert_eq!(
            state.member_type.enum_value().unwrap(),
            MemberType::CONNECT_STATE
        );
        assert_eq!(
            state.put_state_reason.enum_value().unwrap(),
            PutStateReason::PICKER_OPENED
        );
        assert!(!state.is_active);
        assert!(state.device.player_state.is_none());
        assert!(!state.device.device_info.can_play);
        assert!(!state.device.device_info.capabilities.can_be_player);
        assert!(!state.device.device_info.capabilities.is_controllable);
        assert!(state.device.device_info.capabilities.hidden);
    }

    #[test]
    fn inventory_refresh_keeps_playable_clients_and_replaces_departed_devices() {
        let connect = Connect::default();
        let mut update = cluster("", 20, true);
        update.device.insert(
            "ambra".into(),
            DeviceInfo {
                name: "Ambra".into(),
                can_play: true,
                ..DeviceInfo::default()
            },
        );
        update.device.insert(
            "phone".into(),
            DeviceInfo {
                name: "Phone".into(),
                capabilities: MessageField::some(Capabilities {
                    hidden: true,
                    can_be_player: true,
                    ..Capabilities::default()
                }),
                ..DeviceInfo::default()
            },
        );
        connect.cluster("ambra", &update);
        assert!(connect.route("ambra").is_none());
        assert!(
            connect
                .status()
                .devices
                .iter()
                .any(|device| device.id == "phone" && device.can_transfer)
        );

        update.changed_timestamp_ms = 30;
        update.device.remove("phone");
        update.device.insert(
            "computer".into(),
            DeviceInfo {
                name: "Computer".into(),
                can_play: true,
                ..DeviceInfo::default()
            },
        );
        connect.cluster("ambra", &update);
        assert!(connect.route("phone").is_none());
        assert!(
            connect
                .status()
                .devices
                .iter()
                .any(|device| device.id == "computer" && device.can_transfer)
        );
    }

    #[test]
    fn session_queue_follows_spotify_and_keeps_duplicate_tracks_in_order() {
        let connect = Connect::default();
        let mut state = cluster("speaker", 20, false);
        let player = state.player_state.as_mut().unwrap();
        let current = "spotify:track:4uLU6hMCjMI75M1A2tKUQC";
        let upcoming = "spotify:track:6rqhFgbbKwnb9MLmUQDhG6";
        player.track.as_mut().unwrap().uri = current.into();
        player.next_tracks = vec![
            ProvidedTrack {
                uri: upcoming.into(),
                ..ProvidedTrack::default()
            };
            2
        ];
        connect.cluster("ambra", &state);
        let first = connect.session();
        assert_eq!(first.output.device_name.as_deref(), Some("Living Room"));
        assert_eq!(
            first.queue["current"]["globalTrackId"],
            "spotify:4uLU6hMCjMI75M1A2tKUQC"
        );
        assert_eq!(first.queue["upcoming"].as_array().unwrap().len(), 2);
        assert_ne!(
            first.queue["upcoming"][0]["source"],
            first.queue["upcoming"][1]["source"]
        );

        let player = state.player_state.as_mut().unwrap();
        player.track = Some(player.next_tracks.remove(0)).into();
        connect.cluster("ambra", &state);
        let second = connect.session();
        assert_eq!(second.playback.unwrap().uri, upcoming);
        assert_eq!(second.queue["upcoming"].as_array().unwrap().len(), 1);
        assert_ne!(first.queue["revision"], second.queue["revision"]);
    }

    #[test]
    fn reconnect_clears_old_devices_until_a_fresh_registration() {
        let connect = Connect::default();
        connect.cluster("ambra", &cluster("speaker", 20, false));
        connect.connecting(Some("Waiting to reconnect".into()));
        assert_eq!(connect.status().state, ConnectionState::Connecting);
        assert!(connect.status().devices.is_empty());
        assert!(connect.status().playback.is_none());
        connect.cluster("ambra", &cluster("speaker", 10, true));
        assert_eq!(connect.status().state, ConnectionState::Ready);
        assert_eq!(
            connect.status().active_device_id.as_deref(),
            Some("speaker")
        );
    }

    #[test]
    fn local_speakers_follow_discovery_and_use_the_registered_transfer_target() {
        let connect = Connect::default();
        connect.connecting(None);
        let speaker = || lan::Speaker {
            id: "echo-device".into(),
            name: "Echo Dot".into(),
            alias_id: Some("1".into()),
            cast_key: None,
        };
        connect.update_lan_speakers("ambra", vec![speaker(), speaker()]);
        assert!(connect.status().devices.is_empty());

        connect.cluster("ambra", &cluster("speaker", 10, false));
        let status = connect.status();
        let echo = status
            .devices
            .iter()
            .find(|device| device.name == "Echo Dot")
            .unwrap();
        assert!(!echo.can_transfer);
        assert!(echo.requires_activation);
        assert_eq!(status.devices.len(), 2);

        let mut update = cluster("echo-connect", 20, false);
        update.device.insert(
            "echo-connect".into(),
            DeviceInfo {
                deduplication_id: "echo-device".into(),
                name: "Echo Dot".into(),
                selected_alias_id: 1,
                can_play: true,
                ..DeviceInfo::default()
            },
        );
        connect.cluster("ambra", &update);
        let status = connect.status();
        let echo = status
            .devices
            .iter()
            .find(|device| device.name == "Echo Dot")
            .unwrap();
        assert_eq!(echo.id, "echo-connect");
        assert!(echo.can_transfer);
        assert!(!echo.requires_activation);
        assert_eq!(status.devices.len(), 2);

        connect.cluster("ambra", &cluster("speaker", 30, false));
        connect.update_lan_speakers("ambra", Vec::new());
        assert_eq!(connect.status().devices.len(), 1);
    }

    #[test]
    fn web_discovery_merges_with_cluster_identity_and_preserves_restricted_routing() {
        let connect = Connect::default();
        let mut cluster = cluster("speaker", 20, false);
        cluster.device.get_mut("speaker").unwrap().deduplication_id = "hardware".into();
        cluster.device.insert(
            "duplicate".into(),
            DeviceInfo {
                name: "Living Room".into(),
                deduplication_id: "hardware".into(),
                can_play: true,
                ..DeviceInfo::default()
            },
        );
        connect.cluster("ambra", &cluster);
        {
            let mut state = connect.state.lock().unwrap();
            state.web_devices = serde_json::from_value(json!([
                {"id": "duplicate", "name": "Living Room", "is_restricted": true},
                {"id": "another", "name": "Living Room", "is_restricted": false},
            ]))
            .unwrap();
            state.web_devices_at = Some(Instant::now());
            state.update_devices("ambra");
        }
        let status = connect.status();
        assert_eq!(status.active_device_id.as_deref(), Some("speaker"));
        assert_eq!(status.devices.len(), 2);
        let route = connect.route("speaker").unwrap();
        assert_eq!(route.cluster.as_deref(), Some("speaker"));
        assert_eq!(route.web.as_deref(), Some("duplicate"));
        assert!(route.restricted);
        assert!(connect.route("another").is_some());
    }

    #[test]
    fn web_seek_updates_the_position_on_the_same_device() {
        let connect = Connect::default();
        let mut native = cluster("speaker", 20, false);
        let uri = "spotify:track:4uLU6hMCjMI75M1A2tKUQC";
        native
            .player_state
            .as_mut()
            .unwrap()
            .track
            .as_mut()
            .unwrap()
            .uri = uri.into();
        native
            .player_state
            .as_mut()
            .unwrap()
            .position_as_of_timestamp = 180_000;
        connect.cluster("ambra", &native);
        assert_eq!(connect.status().playback.unwrap().position_ms, 180_000);
        let before_ack = Instant::now() - Duration::from_secs(1);
        {
            let mut state = connect.state.lock().unwrap();
            state.pending_seek = Some(PendingSeek {
                device_id: "speaker".into(),
                uri: uri.into(),
                position_ms: 22_000,
                accepted_at: before_ack,
            });
        }
        let pending = connect.status().playback.unwrap();
        assert!((23_000..23_500).contains(&pending.position_ms));
        assert!(pending.playing);
        {
            let mut state = connect.state.lock().unwrap();
            state.web_playback = Some(
                serde_json::from_value(json!({
                    "device": {"id":"speaker", "name":"Living Room"},
                    "item": {"name":"Test track", "uri":uri, "duration_ms":180000},
                    "progress_ms":23400, "is_playing":true, "timestamp":11000
                }))
                .unwrap(),
            );
            state.web_at = Some(Instant::now());
            state.web_revision = state.cluster_revision;
            state.update_devices("ambra");
        }
        let confirmed = connect.status().playback.unwrap();
        assert!((23_400..24_000).contains(&confirmed.position_ms));
        assert!(connect.state.lock().unwrap().pending_seek.is_none());

        // A newer player-state push takes over from a stale Web API sample.
        native.player_state.as_mut().unwrap().timestamp = 12_000;
        native
            .player_state
            .as_mut()
            .unwrap()
            .position_as_of_timestamp = 40_000;
        native.changed_timestamp_ms = 30;
        connect.cluster("ambra", &native);
        assert!((40_000..40_500).contains(&connect.status().playback.unwrap().position_ms));
    }

    #[test]
    fn stale_web_playback_cannot_restore_the_previous_active_device() {
        let connect = Connect::default();
        connect.cluster("ambra", &cluster("", 20, true));
        {
            let mut state = connect.state.lock().unwrap();
            state.web_playback = Some(
                serde_json::from_value(json!({
                    "device": {"id": "remote-only", "name": "Remote"},
                    "item": {"name":"Remote song", "duration_ms": 120000},
                    "progress_ms": 60000
                }))
                .unwrap(),
            );
            state.web_at = Some(Instant::now());
            state.web_revision = state.cluster_revision;
            state.update_devices("ambra");
        }
        assert_eq!(
            connect.status().active_device_id.as_deref(),
            Some("remote-only")
        );
        connect.cluster("ambra", &cluster("", 30, true));
        assert_eq!(connect.status().active_device_id, None);
    }

    #[tokio::test]
    async fn transfer_confirmation_waits_for_the_target() {
        let connect = Arc::new(Connect::default());
        connect.cluster("ambra", &cluster("speaker", 20, true));
        let observer = connect.clone();
        let wait = tokio::spawn(async move {
            observer
                .wait_for_target(
                    &Route {
                        cluster: Some("other".into()),
                        ..Route::default()
                    },
                    None,
                )
                .await
        });
        tokio::task::yield_now().await;
        assert!(!wait.is_finished());
        connect.cluster("ambra", &cluster("other", 30, false));
        assert!(wait.await.unwrap().is_ok());
    }

    #[test]
    fn native_commands_preserve_the_handoff_track_and_position() {
        let commands = [
            play_uris(&["spotify:track:4uLU6hMCjMI75M1A2tKUQC".into()], 12345),
            transport_command(Command::Seek { position_ms: 45678 }),
        ];
        let parsed = commands.map(|mut command| {
            command["logging_params"] = json!({});
            serde_json::from_value::<protocol::Command>(command).unwrap()
        });
        let [
            protocol::Command::Play(play),
            protocol::Command::SeekTo(seek),
        ] = parsed
        else {
            panic!("expected native play and seek commands");
        };
        assert_eq!(
            play.context.pages[0].tracks[0].uri.as_deref(),
            Some("spotify:track:4uLU6hMCjMI75M1A2tKUQC")
        );
        assert_eq!(play.options.seek_to, Some(12345));
        assert_eq!(seek.position, 45678);
    }
}
