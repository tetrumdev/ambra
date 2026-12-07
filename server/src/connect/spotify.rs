mod cast;
mod web;
mod zeroconf;

use ambra_connect_discovery::{self as lan, Receiver, valid_device_id};

use std::{
    collections::HashMap,
    io,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use futures_util::StreamExt;
use librespot_connect::{ConnectConfig, Spirc};
use librespot_core::{Session, dealer::protocol::Message};
use librespot_playback::{
    config::PlayerConfig,
    mixer::{Mixer, MixerConfig, softmixer::SoftMixer},
    player::{Player, PlayerEvent},
};
use librespot_protocol::connect::{Cluster, ClusterUpdate, DeviceInfo};
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    providers::spotify::{ProviderResult, SpotifyProvider},
    session::Core,
};

use super::{
    Command, ConnectionState, Controls, Device, Playback, RepeatMode, Status,
    audio::{Audio, PcmSink, Source},
};

const IO_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct Connect {
    audio: Arc<Audio>,
    state: Mutex<State>,
    pub login_changed: Notify,
    pub shutdown: CancellationToken,
    commands: tokio::sync::Mutex<()>,
    changes: watch::Sender<u64>,
    refresh_web: Notify,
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
    local_playback: Option<Playback>,
    local_playback_at: Option<Instant>,
    local_active: bool,
    local_controls: Controls,
    local_track: Option<LocalTrack>,
    output_error: Option<String>,
}

struct LocalTrack {
    uri: String,
    title: String,
    duration_ms: u32,
}

#[derive(Clone)]
struct Connection {
    session: Session,
    spirc: Arc<Spirc>,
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
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        let changes = self.changes.subscribe();
        if self.changes.receiver_count() == 1 {
            self.refresh_web.notify_one();
        }
        changes
    }

    pub fn web_authorized(&self) {
        self.web_authorized.notify_one();
    }

    fn changed(&self) {
        self.changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub fn status(&self) -> Status {
        let state = self.state.lock().unwrap();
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
            .filter(|id| valid_device_id(id));
        let use_web = web_id.is_some()
            && ((api_device.is_none() && cluster_active.is_none() && web_device.is_some())
                || (state.web_revision == state.cluster_revision
                    && (cluster_active != web_id || status.playback.is_none())));
        let controls_web =
            web_device.filter(|device| use_web || device.id.as_deref() == cluster_active);
        let mut at = state.playback_at;
        status.controls = state.cluster_controls.clone();
        if use_web {
            status.active_device_id = web_id.map(str::to_owned);
            status.playback = web.and_then(web_playback);
            at = state.web_at;
            status.controls = Controls::default();
        }
        if let Some(device) = controls_web
            && (use_web || state.web_revision == state.cluster_revision)
        {
            status.controls.volume_percent =
                device.volume_percent.or(status.controls.volume_percent);
            status.controls.supports_volume = device
                .supports_volume
                .unwrap_or(status.controls.supports_volume);
            if let Some(web) = web {
                status.controls.shuffle = web.shuffle_state.or(status.controls.shuffle);
                status.controls.repeat = web.repeat_state.or(status.controls.repeat);
                status.controls.disallowed = web
                    .actions
                    .as_ref()
                    .into_iter()
                    .flat_map(|actions| &actions.disallows)
                    .filter(|(_, disallowed)| **disallowed)
                    .map(|(action, _)| action.clone())
                    .collect();
                status.controls.disallowed.sort_unstable();
            }
        }
        if state.local_active {
            status.playback = state.local_playback.clone();
            status.active_device_id = state
                .connection
                .as_ref()
                .map(|connection| connection.session.device_id().to_owned());
            status.error = state.output_error.clone();
            status.controls = state.local_controls.clone();
            at = state.local_playback_at;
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
        status
    }

    pub fn signed_out(&self) {
        self.audio.stop();
        *self.state.lock().unwrap() = State::default();
        self.changed();
    }

    pub fn connecting(&self, error: Option<String>) {
        self.audio.stop();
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
        core: &Core,
        login_replaced: impl Fn() -> bool,
    ) -> ProviderResult<()> {
        self.connecting(None);
        let session = provider.connect_session(device_id.to_owned());
        let credentials = provider.seed_connect_token(&session).await?;
        let mixer: Arc<dyn Mixer> = Arc::new(SoftMixer::open(MixerConfig::default())?);
        let config = PlayerConfig {
            bitrate: provider.connect_bitrate(),
            position_update_interval: Some(Duration::from_secs(2)),
            ..PlayerConfig::default()
        };
        let audio = self.audio.clone();
        let player = Player::new(
            config,
            session.clone(),
            mixer.get_soft_volume(),
            move || Box::new(PcmSink::new(audio)),
        );
        let mut events = player.get_player_event_channel();
        let mut registration = session.spclient().connect_registration();
        let mut updates = session.dealer().listen_for(
            "hm://connect-state/v1/cluster",
            Message::from_raw::<ClusterUpdate>,
        )?;
        let config = ConnectConfig {
            name: "Ambra".into(),
            initial_volume: u16::MAX,
            ..ConnectConfig::default()
        };
        let spirc = tokio::time::timeout(
            Duration::from_secs(20),
            Spirc::new(config, session.clone(), credentials, player, mixer),
        )
        .await;
        let (spirc, task) = match spirc {
            Ok(Ok(ready)) => ready,
            Ok(Err(error)) => {
                session.shutdown();
                return Err(error.into());
            }
            Err(error) => {
                session.shutdown();
                return Err(error.into());
            }
        };
        let spirc = Arc::new(spirc);
        let closed = CancellationToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.connection = Some(Connection {
                session: session.clone(),
                spirc: spirc.clone(),
                provider: provider.clone(),
                closed: closed.clone(),
            });
            state.local_controls = Controls {
                volume_percent: Some(100),
                supports_volume: true,
                shuffle: Some(false),
                repeat: Some(RepeatMode::Off),
                ..Controls::default()
            };
        }
        tokio::pin!(task);
        let discovery = self.discover_lan(device_id);
        tokio::pin!(discovery);
        let web = self.poll_web(provider, device_id);
        tokio::pin!(web);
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
        let registration_deadline = tokio::time::sleep(Duration::from_secs(25));
        tokio::pin!(registration_deadline);
        let error = loop {
            tokio::select! {
                _ = &mut task => break Some("Spotify Connect disconnected"),
                _ = self.shutdown.cancelled() => break None,
                _ = self.login_changed.notified() => if login_replaced() { break None; },
                _ = &mut discovery => unreachable!("LAN discovery retries while connected"),
                _ = &mut web => unreachable!("Web polling runs while connected"),
                _ = &mut registration_deadline, if !registered => break Some("Spotify Connect registration timed out"),
                Ok(()) = registration.changed() => {
                    if let Some(cluster) = registration.borrow_and_update().as_ref() {
                        registered = true;
                        self.cluster(device_id, cluster);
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
                Some(event) = events.recv() => {
                    if self.player_event(event) { core.connect_changed(); }
                }
                _ = &mut refresh_token => break None,
            }
        };
        closed.cancel();
        self.connecting(error.map(str::to_owned));
        core.connect_changed();
        if error != Some("Spotify Connect disconnected") {
            let _ = spirc.shutdown();
            let _ = tokio::time::timeout(Duration::from_secs(3), &mut task).await;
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
        state.cluster_at = cluster.changed_timestamp_ms.max(state.cluster_at);
        state.cluster_revision = state.cluster_revision.wrapping_add(1);
        state.status.state = ConnectionState::Ready;
        state.status.error = None;
        state.registered_devices = cluster.device.clone();
        state.status.active_device_id = Some(&cluster.active_device_id)
            .filter(|id| !id.is_empty())
            .cloned();
        state.status.playback = remote_playback(cluster);
        state.cluster_controls = cluster_controls(cluster);
        state.playback_at = Some(Instant::now());
        state.update_devices(own);
        self.changed();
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
            {
                let mut state = self.state.lock().unwrap();
                state.lan_speakers.clear();
                state.receivers.clear();
                state.update_devices(own);
                self.changed();
            }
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

    fn player_event(&self, event: PlayerEvent) -> bool {
        let playing_event = matches!(event, PlayerEvent::Playing { .. });
        let mut state = self.state.lock().unwrap();
        match event {
            PlayerEvent::SessionConnected { .. } => {
                state.local_active = true;
                state.local_playback = None;
                state.output_error = None;
            }
            PlayerEvent::SessionDisconnected { .. } => {
                state.local_active = false;
                state.local_track = None;
                state.local_playback = None;
                state.output_error = None;
                self.audio.stop();
            }
            PlayerEvent::TrackChanged { audio_item } => {
                state.local_track = Some(LocalTrack {
                    uri: audio_item.uri,
                    title: audio_item.name,
                    duration_ms: audio_item.duration_ms,
                });
                return false;
            }
            PlayerEvent::Loading { position_ms, .. } if state.local_active => {
                self.audio.stop();
                set_local_playback(&mut state, position_ms, false, true);
            }
            PlayerEvent::Playing {
                track_id,
                position_ms,
                ..
            }
            | PlayerEvent::Seeked {
                track_id,
                position_ms,
                ..
            } if state.local_active => {
                let playing =
                    playing_event || state.local_playback.as_ref().is_some_and(|p| p.playing);
                set_local_playback(&mut state, position_ms, playing, false);
                if playing {
                    let duration = state
                        .local_track
                        .as_ref()
                        .map_or(0, |track| track.duration_ms);
                    self.audio.start(
                        track_id.to_uri().unwrap_or_else(|_| "spotify:track".into()),
                        duration,
                        position_ms,
                    );
                }
            }
            PlayerEvent::PositionChanged { position_ms, .. }
            | PlayerEvent::PositionCorrection { position_ms, .. }
                if state.local_active =>
            {
                if let Some(playback) = &mut state.local_playback {
                    playback.position_ms = position_ms;
                }
                state.local_playback_at = Some(Instant::now());
                self.changed();
                return false;
            }
            PlayerEvent::Paused { position_ms, .. } if state.local_active => {
                self.audio.stop();
                set_local_playback(&mut state, position_ms, false, false);
            }
            PlayerEvent::Stopped { .. }
            | PlayerEvent::EndOfTrack { .. }
            | PlayerEvent::Unavailable { .. }
                if state.local_active =>
            {
                self.audio.stop();
                state.local_playback = None;
            }
            PlayerEvent::VolumeChanged { volume } => {
                state.local_controls.volume_percent = Some(volume_percent(u32::from(volume)));
                state.local_controls.supports_volume = true;
                self.changed();
                return false;
            }
            PlayerEvent::ShuffleChanged { shuffle } => {
                state.local_controls.shuffle = Some(shuffle);
                self.changed();
                return false;
            }
            PlayerEvent::RepeatChanged { context, track } => {
                state.local_controls.repeat = Some(repeat_mode(context, track));
                self.changed();
                return false;
            }
            _ => return false,
        }
        self.changed();
        true
    }

    pub fn active_here(&self) -> bool {
        self.state.lock().unwrap().local_active
    }

    pub fn audio_source(&self) -> Option<Source> {
        self.audio.source()
    }

    pub fn allow_audio(&self, source: &Source, endpoint: &str) -> bool {
        self.audio.allow(source, endpoint)
    }

    pub fn owns_audio(&self, id: &str) -> bool {
        self.audio.owns(id)
    }

    pub fn open_audio(
        &self,
        id: &str,
        caller: &crate::access::Caller,
    ) -> Result<axum::response::Response, axum::http::StatusCode> {
        self.audio.open(id, caller)
    }

    pub fn restart_output(&self) {
        let position = self.status().playback.map(|p| p.position_ms);
        let state = self.state.lock().unwrap();
        self.audio.stop();
        if let (Some(connection), Some(position)) = (&state.connection, position) {
            let _ = connection.spirc.set_position_ms(position);
        }
    }

    pub fn release_output(&self) {
        let mut state = self.state.lock().unwrap();
        if state.local_active {
            // Immediately detach the output. Late events from this play are ignored after release.
            state.local_active = false;
            state.local_playback = None;
            if state.status.active_device_id.as_deref()
                == state.connection.as_ref().map(|c| c.session.device_id())
            {
                state.status.active_device_id = None;
                state.status.playback = None;
            }
            self.audio.stop();
            if let Some(connection) = &state.connection {
                let _ = connection.spirc.disconnect(true);
            }
            self.changed();
        }
    }

    pub fn pause_output(&self, error: String) {
        let mut state = self.state.lock().unwrap();
        if state.local_active {
            state.output_error = Some(error);
            self.audio.stop();
            if let Some(connection) = &state.connection {
                let _ = connection.spirc.pause();
            }
            self.changed();
        }
    }

    pub fn output_ready(&self) {
        self.state.lock().unwrap().output_error = None;
        self.changed();
    }

    async fn poll_web(&self, provider: &SpotifyProvider, own: &str) {
        let mut device_due = Instant::now();
        let mut playback_due = device_due;
        let mut retry_at = device_due;
        loop {
            let now = Instant::now();
            if now >= retry_at && (now >= device_due || now >= playback_due) {
                let list = now >= device_due;
                let revision = self.state.lock().unwrap().cluster_revision;
                let error = if list {
                    device_due = now + Duration::from_secs(20);
                    match web::Request::devices(provider).await {
                        Ok(devices) => {
                            let mut state = self.state.lock().unwrap();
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
                    let interval = if self.changes.receiver_count() > 0 {
                        4
                    } else {
                        20
                    };
                    playback_due = now + Duration::from_secs(interval);
                    match web::Request::playback(provider).await {
                        Ok(playback) => {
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
                            None
                        }
                        Err(error) => Some(error),
                    }
                };
                if let Some(error) = error {
                    retry_at = Instant::now() + error.backoff();
                    let mut state = self.state.lock().unwrap();
                    state.status.web_authorization_required = error.needs_authorization();
                    state.update_devices(own);
                    self.changed();
                }
                continue;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(now.max(retry_at.max(device_due.min(playback_due))).into()) => {},
                _ = self.refresh_web.notified() => {
                    playback_due = playback_due.min(Instant::now() + Duration::from_millis(450));
                }
                _ = self.web_authorized.notified() => {
                    retry_at = Instant::now();
                    device_due = retry_at;
                    playback_due = retry_at;
                }
            }
        }
    }

    pub async fn command(&self, command: Command, core: &Core) -> ProviderResult<()> {
        let _commands = self.commands.lock().await;
        let connection = self
            .state
            .lock()
            .unwrap()
            .connection
            .clone()
            .ok_or_else(|| io::Error::other("Spotify Connect is reconnecting"))?;
        tokio::select! {
            biased;
            _ = connection.closed.cancelled() => Err(io::Error::other("Spotify Connect is reconnecting").into()),
            result = self.dispatch(command, core, &connection) => {
                if result.is_ok() {
                    self.refresh_web.notify_one();
                }
                result
            }
        }
    }

    async fn dispatch(
        &self,
        command: Command,
        core: &Core,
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
                return Err(io::Error::other("Enter a Spotify track or episode URI").into());
            }
            command => command,
        };
        let own = connection.session.device_id();
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id));
        if let Command::Transfer { device_id } = command {
            return self.transfer(&device_id, &status, core, connection).await;
        }
        let target =
            active.ok_or_else(|| io::Error::other("No Spotify Connect device is active"))?;
        if target == own {
            if matches!(command, Command::Play | Command::Start { .. })
                && !core.connect_output_ready().await
            {
                return Err(output_not_ready().into());
            }
            let spirc = &connection.spirc;
            match command {
                Command::Play => {
                    self.output_ready();
                    spirc.play()?;
                }
                Command::Pause => spirc.pause()?,
                Command::Previous => spirc.prev()?,
                Command::Next => spirc.next()?,
                Command::Seek { position_ms } => spirc.set_position_ms(position_ms)?,
                Command::Volume { percent } => spirc.set_volume(connect_volume(percent) as u16)?,
                Command::Shuffle { enabled } => spirc.shuffle(enabled)?,
                Command::Repeat { mode } => {
                    spirc.repeat(mode == RepeatMode::Context)?;
                    spirc.repeat_track(mode == RepeatMode::Track)?;
                }
                Command::Queue { .. } | Command::Start { .. } => {
                    send_command(&connection.session, target, transport_command(command)).await?;
                }
                Command::Transfer { .. } => unreachable!(),
            }
            return Ok(());
        }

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
        core: &Core,
        connection: &Connection,
    ) -> ProviderResult<()> {
        let target = status
            .devices
            .iter()
            .find(|device| device.id == device_id && device.can_transfer)
            .ok_or_else(|| {
                io::Error::other("This Spotify device can no longer receive playback")
            })?;
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id));
        let starting_in_ambra = core.spotify_handoff().await.is_some();
        if active == Some(device_id) && !starting_in_ambra {
            return Ok(());
        }
        if target.local && !core.connect_output_ready().await {
            return Err(output_not_ready().into());
        }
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
            route = self.wait_for_receiver(&speaker, connection).await?;
            if active.is_none() && !starting_in_ambra {
                return Ok(());
            }
        }
        // Sample Ambra's queue after receiver activation so the handoff carries
        // the current track and position even if activation took several seconds.
        let handoff = core.spotify_handoff().await;
        let status = self.status();
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id));
        if let Some(handoff) = handoff {
            let mut sent = false;
            if !target.local
                && !route.restricted
                && let Some(id) = &route.web
            {
                let start = Command::Start {
                    uri: format!("spotify:track:{}", handoff.track_id),
                    position_ms: Some(handoff.position_ms),
                };
                match web::Request::command(&connection.provider, id, &start).await {
                    Ok(()) => sent = true,
                    Err(error) if route.cluster.is_none() || !error.rejected() => {
                        return Err(error.into());
                    }
                    Err(_) => {}
                }
            }
            if !sent {
                let id = cluster_target(&route)?;
                send_command(
                    &connection.session,
                    id,
                    start_track(&handoff.track_id, handoff.position_ms),
                )
                .await?;
            }
            self.wait_for_target(&route).await?;
            core.finish_spotify_handoff(&handoff).await;
        } else {
            let source = active.ok_or_else(|| io::Error::other(
                "Start playback in Spotify or play a Spotify track in Ambra before transferring",
            ))?;
            if !target.local
                && !route.restricted
                && let Some(id) = &route.web
            {
                let playing = status
                    .playback
                    .as_ref()
                    .is_some_and(|playback| playback.playing || playback.buffering);
                match web::Request::transfer(&connection.provider, id, playing).await {
                    Ok(()) => return self.wait_for_target(&route).await,
                    Err(error) if route.cluster.is_none() || !error.rejected() => {
                        return Err(error.into());
                    }
                    Err(_) => {}
                }
            }
            let id = cluster_target(&route)?;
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
            let result =
                tokio::time::timeout(IO_TIMEOUT, spclient.transfer(from, id, None)).await?;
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
            self.wait_for_target(&route).await?;
        }
        Ok(())
    }

    async fn wait_for_target(&self, route: &Route) -> ProviderResult<()> {
        let mut changes = self.subscribe();
        self.refresh_web.notify_one();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(active) = self.status().active_device_id
                    && (route.cluster.as_ref() == Some(&active)
                        || route.web.as_ref() == Some(&active)
                        || self.route(&active).is_some_and(|active| {
                            active.cluster.is_some() && active.cluster == route.cluster
                                || active.web.is_some() && active.web == route.web
                        }))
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
        let mut changes = self.subscribe();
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
            .filter(|(id, info)| valid_device_id(id) && !info.is_offline)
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
            if id.as_str() != own
                && let Some(group) = group
            {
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
                local: id.as_str() == own,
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
        if !routes.contains_key(own) {
            devices.push(Device {
                id: own.into(),
                name: "Ambra".into(),
                local: true,
                can_transfer: true,
                requires_activation: false,
                restricted: false,
                discovery_ids: Vec::new(),
            });
            routes.insert(
                own.into(),
                Route {
                    cluster: Some(own.into()),
                    ..Route::default()
                },
            );
        }

        let web_active = self
            .fresh_web_playback()
            .and_then(|playback| playback.device.as_ref());
        let web_devices = self.web_devices.iter().filter(|_| {
            self.web_devices_at
                .is_some_and(|at| at.elapsed() < Duration::from_secs(90))
        });
        for web in web_devices.chain(web_active) {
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
                    local: false,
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
                local: false,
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
        devices.sort_by(|a, b| {
            b.local
                .cmp(&a.local)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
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

fn output_not_ready() -> io::Error {
    io::Error::other("Choose a compatible output in Ambra Devices for the main shared session")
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
        title: item.name.clone(),
        position_ms: playback
            .progress_ms
            .unwrap_or_default()
            .min(item.duration_ms),
        duration_ms: item.duration_ms,
        playing: playback.is_playing,
        buffering: false,
    })
}

fn cluster_controls(cluster: &Cluster) -> Controls {
    let device = cluster.device.get(&cluster.active_device_id);
    let options = cluster
        .player_state
        .as_ref()
        .and_then(|player| player.options.as_ref());
    Controls {
        volume_percent: device.map(|device| volume_percent(device.volume)),
        supports_volume: device.is_some_and(|device| device.capabilities.volume_steps > 0),
        shuffle: options.map(|options| options.shuffling_context),
        repeat: options
            .map(|options| repeat_mode(options.repeating_context, options.repeating_track)),
        disallowed: Vec::new(),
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

fn set_local_playback(state: &mut State, position_ms: u32, playing: bool, buffering: bool) {
    let Some(track) = &state.local_track else {
        return;
    };
    state.local_playback = Some(Playback {
        title: if track.title.is_empty() {
            track.uri.clone()
        } else {
            track.title.clone()
        },
        duration_ms: track.duration_ms,
        position_ms,
        playing,
        buffering,
    });
    state.local_playback_at = Some(Instant::now());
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
        Command::Start { uri, position_ms } => play_uri(&uri, position_ms.unwrap_or_default()),
        Command::Transfer { .. } | Command::Volume { .. } => unreachable!(),
    }
}

fn start_track(track_id: &str, position_ms: u32) -> Value {
    play_uri(&format!("spotify:track:{track_id}"), position_ms)
}

fn play_uri(uri: &str, position_ms: u32) -> Value {
    json!({
        "endpoint": "play",
        "context": { "uri": uri, "url": format!("context://{uri}"), "pages": [{"tracks": [{"uri": uri}]}] },
        "play_origin": { "feature_identifier": "ambra" },
        "options": { "skip_to": { "track_uri": uri }, "seek_to": position_ms },
    })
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
    use librespot_core::{SpotifyUri, dealer::protocol};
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
            ["ambra", "speaker"]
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

    #[test]
    fn selecting_ambra_and_transferring_away_releases_the_audio_and_restores_remote_state() {
        let connect = Connect::default();
        let track = SpotifyUri::from_uri("spotify:track:4uLU6hMCjMI75M1A2tKUQC").unwrap();
        connect.player_event(PlayerEvent::SessionConnected {
            connection_id: String::new(),
            user_name: String::new(),
        });
        connect.state.lock().unwrap().local_track = Some(LocalTrack {
            uri: track.to_uri().unwrap(),
            title: "Track".into(),
            duration_ms: 180_000,
        });
        connect.player_event(PlayerEvent::Playing {
            play_request_id: 1,
            track_id: track,
            position_ms: 16_000,
        });
        assert_eq!(connect.audio_source().unwrap().position, 16.0);
        assert!(connect.status().playback.unwrap().playing);

        connect.cluster("ambra", &cluster("speaker", 20, true));
        connect.player_event(PlayerEvent::SessionDisconnected {
            connection_id: String::new(),
            user_name: String::new(),
        });
        assert!(!connect.active_here());
        assert!(connect.audio_source().is_none());
        assert_eq!(
            connect.status().active_device_id.as_deref(),
            Some("speaker")
        );
        assert!(!connect.status().playback.unwrap().playing);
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
        assert_eq!(status.devices.len(), 3);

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
        assert_eq!(status.devices.len(), 3);

        connect.cluster("ambra", &cluster("speaker", 30, false));
        connect.update_lan_speakers("ambra", Vec::new());
        assert_eq!(connect.status().devices.len(), 2);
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
        assert_eq!(status.devices.len(), 3);
        let route = connect.route("speaker").unwrap();
        assert_eq!(route.cluster.as_deref(), Some("speaker"));
        assert_eq!(route.web.as_deref(), Some("duplicate"));
        assert!(route.restricted);
        assert!(connect.route("another").is_some());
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
                .wait_for_target(&Route {
                    cluster: Some("other".into()),
                    ..Route::default()
                })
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
            start_track("4uLU6hMCjMI75M1A2tKUQC", 12345),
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
