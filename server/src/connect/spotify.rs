mod lan;

use std::{
    collections::{HashMap, HashSet},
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
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    providers::spotify::{ProviderResult, SpotifyProvider},
    session::Core,
};

use super::{
    Command, ConnectionState, Device, Playback, Status,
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
}

#[derive(Default)]
struct State {
    connection: Option<Connection>,
    status: Status,
    registered_devices: HashMap<String, DeviceInfo>,
    lan_speakers: Vec<lan::Speaker>,
    cluster_at: i64,
    playback_at: Option<Instant>,
    local_playback: Option<Playback>,
    local_playback_at: Option<Instant>,
    local_active: bool,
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
}

impl Connect {
    pub fn status(&self) -> Status {
        let state = self.state.lock().unwrap();
        let mut status = state.status.clone();
        if state.local_active {
            status.playback = state.local_playback.clone();
            status.active_device_id = state
                .connection
                .as_ref()
                .map(|connection| connection.session.device_id().to_owned());
            status.error = state.output_error.clone();
        }
        let at = if state.local_active {
            state.local_playback_at
        } else {
            state.playback_at
        };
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
        self.state.lock().unwrap().connection = Some(Connection {
            session: session.clone(),
            spirc: spirc.clone(),
        });
        tokio::pin!(task);
        let discovery = lan::discover(|speakers| self.update_lan_speakers(device_id, speakers));
        tokio::pin!(discovery);
        let mut discovering = true;
        let mut refresh = tokio::time::interval(Duration::from_secs(30));
        let mut registered = false;
        let registration_deadline = tokio::time::sleep(Duration::from_secs(25));
        tokio::pin!(registration_deadline);
        let error = loop {
            tokio::select! {
                _ = &mut task => break Some("Spotify Connect disconnected"),
                _ = self.shutdown.cancelled() => break None,
                _ = self.login_changed.notified() => if login_replaced() { break None; },
                result = &mut discovery, if discovering => {
                    discovering = false;
                    self.update_lan_speakers(device_id, Vec::new());
                    if let Err(error) = result {
                        eprintln!("Spotify Connect local discovery stopped: {error}");
                    }
                }
                _ = &mut registration_deadline, if !registered => break Some("Spotify Connect registration timed out"),
                Ok(()) = registration.changed() => {
                    if let Some(cluster) = registration.borrow_and_update().as_ref() {
                        registered = true;
                        self.cluster(device_id, cluster);
                    }
                }
                Some(Ok(update)) = updates.next() => {
                    if registered && let Some(cluster) = update.cluster.as_ref() {
                        self.cluster(device_id, cluster);
                    }
                }
                Some(event) = events.recv() => {
                    if self.player_event(event) { core.connect_changed(); }
                }
                _ = refresh.tick() => {
                    if login_replaced() { break None; }
                    // Run token refresh alongside Spirc, so OAuth latency cannot block its dealer.
                    let seeded = provider.seed_connect_token(&session);
                    tokio::select! {
                        _ = &mut task => break Some("Spotify Connect disconnected"),
                        _ = self.shutdown.cancelled() => break None,
                        result = seeded => if !provider.is_connected() && result.is_err() { break None; },
                    }
                }
            }
        };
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
        state.status.state = ConnectionState::Ready;
        state.status.error = None;
        state.registered_devices = cluster.device.clone();
        state.update_devices(own);
        state.status.active_device_id = Some(&cluster.active_device_id)
            .filter(|id| !id.is_empty())
            .cloned();
        state.status.playback = remote_playback(cluster);
        state.playback_at = Some(Instant::now());
    }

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
            _ => return false,
        }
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
        }
    }

    pub fn output_ready(&self) {
        self.state.lock().unwrap().output_error = None;
    }

    pub async fn command(&self, command: Command, core: &Core) -> ProviderResult<()> {
        let _commands = self.commands.lock().await;
        let status = self.status();
        let connection = self
            .state
            .lock()
            .unwrap()
            .connection
            .clone()
            .filter(|_| status.state == ConnectionState::Ready)
            .ok_or_else(|| io::Error::other("Spotify Connect is reconnecting"))?;
        let own = connection.session.device_id();
        let active = status
            .active_device_id
            .as_deref()
            .filter(|id| valid_device_id(id));
        let spirc = &connection.spirc;
        match command {
            Command::Transfer { device_id } => {
                let target = status
                    .devices
                    .iter()
                    .find(|device| device.id == device_id && device.can_transfer)
                    .ok_or_else(|| {
                        io::Error::other("This Spotify device can no longer receive playback")
                    })?;
                let handoff = core.spotify_handoff().await;
                if active == Some(target.id.as_str()) && handoff.is_none() {
                    return Ok(());
                }
                if target.local && !core.connect_output_ready().await {
                    return Err(io::Error::other(
                        "Choose a compatible output in Ambra Devices for the main shared session",
                    )
                    .into());
                }
                if let Some(handoff) = handoff {
                    let command = start_track(&handoff.track_id, handoff.position_ms);
                    send_command(&connection.session, &target.id, command).await?;
                    core.finish_spotify_handoff(&handoff).await;
                } else {
                    let from = active.ok_or_else(|| io::Error::other("Start playback in Spotify or play a Spotify track in Ambra before transferring"))?;
                    tokio::time::timeout(
                        IO_TIMEOUT,
                        connection
                            .session
                            .spclient()
                            .transfer(from, &target.id, None),
                    )
                    .await??;
                }
            }
            command if active == Some(own) => {
                if matches!(command, Command::Play) && !core.connect_output_ready().await {
                    return Err(io::Error::other(
                        "Choose a compatible output in Ambra Devices for the main shared session",
                    )
                    .into());
                }
                match command {
                    Command::Play => {
                        self.output_ready();
                        spirc.play()?;
                    }
                    Command::Pause => spirc.pause()?,
                    Command::Previous => spirc.prev()?,
                    Command::Next => spirc.next()?,
                    Command::Seek { position_ms } => spirc.set_position_ms(position_ms)?,
                    Command::Transfer { .. } => unreachable!(),
                }
            }
            command => {
                let target = active
                    .ok_or_else(|| io::Error::other("No Spotify Connect device is playing"))?;
                send_command(&connection.session, target, transport_command(command)).await?;
            }
        }
        Ok(())
    }
}

impl State {
    fn update_devices(&mut self, own: &str) {
        let registered: Vec<_> = self
            .registered_devices
            .iter()
            .filter(|(id, info)| valid_device_id(id) && !info.is_offline)
            .collect();
        let mut devices: Vec<_> = registered
            .iter()
            .map(|(id, info)| Device {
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
            })
            .collect();
        if !devices.iter().any(|device| device.local) {
            devices.push(Device {
                id: own.into(),
                name: "Ambra".into(),
                local: true,
                can_transfer: true,
                requires_activation: false,
            });
        }
        let mut seen_lan = HashSet::new();
        devices.extend(self.lan_speakers.iter().filter_map(|speaker| {
            let registered_here = registered.iter().any(|(id, info)| {
                (id.as_str() == speaker.id
                    || info.device_id == speaker.id
                    || info.deduplication_id == speaker.id)
                    && speaker.alias_id.as_ref().is_none_or(|alias_id| {
                        info.name == speaker.name
                            || alias_id.parse().ok() == Some(info.selected_alias_id)
                    })
            });
            if speaker.id == own
                || registered_here
                || !seen_lan.insert((&speaker.id, &speaker.alias_id))
            {
                return None;
            }
            let alias_id = speaker.alias_id.as_deref().unwrap_or_default();
            Some(Device {
                id: format!("lan:{}:{alias_id}", speaker.id),
                name: speaker.name.clone(),
                local: false,
                can_transfer: false,
                requires_activation: true,
            })
        }));
        devices.sort_by(|a, b| {
            b.local
                .cmp(&a.local)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
        self.status.devices = devices;
    }
}

fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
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
        Command::Transfer { .. } => unreachable!(),
    }
}

fn start_track(track_id: &str, position_ms: u32) -> Value {
    let uri = format!("spotify:track:{track_id}");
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

    fn cluster(active: &str, changed_at: i64, paused: bool) -> Cluster {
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
