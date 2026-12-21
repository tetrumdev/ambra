//! This computer's outputs, for the server's core to play through (like a Roon bridge).
//!
//! While the app runs, it reports its outputs and playback status to the server, and carries
//! out what the core asks for: load this song, play, pause, seek, the volume, and output
//! settings that any computer can change (`endpoints.rs` and `session.rs` on the server).
//! When the app leaves, it withdraws its outputs so the server stops playback.
//!
//! Songs arrive as URLs on the server's address as it was saved; they're moved onto this
//! app's own address and token before playing, and reported back as the core sent them.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Listener, Manager};

use crate::native_audio::{self, NativeAudioPlayer};

/// Often while playing, so the core hears of a song ending or moving on promptly.
const REPORT_PLAYING: Duration = Duration::from_millis(500);
const REPORT_IDLE: Duration = Duration::from_secs(1);
const DEVICES_EVERY: Duration = Duration::from_secs(5);
const COMMANDS_WAIT_SECONDS: u64 = 25;
/// How often the engine is looked at between reports, for a change the core must hear of at once.
const WATCH_EVERY: Duration = Duration::from_millis(20);
/// The same look at an engine that isn't playing. Nothing changes there by itself: what the
/// listener or the core asks of it wakes the watch at once (`Agent::wake`).
const WATCH_IDLE_EVERY: Duration = Duration::from_millis(250);
/// Report round trips remembered; the quickest is the one least delayed by anything but the network.
const ROUND_TRIPS_KEPT: usize = 8;

/// How often this app's own screens hear the engine's position while it's the shared output.
const LOCAL_STATUS_EVERY: Duration = Duration::from_millis(100);
/// An unchanged status (paused, or nothing loaded) is repeated only this often: enough for a
/// screen that just began listening, and for the screens to know the engine still reports.
const LOCAL_STATUS_REPEAT: Duration = Duration::from_millis(400);

/// Where `monotonic_ms` counts from.
fn clock_start() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now)
}

/// Milliseconds on a clock that only moves forward, from an arbitrary start in this process.
fn monotonic_ms() -> f64 {
    clock_start().elapsed().as_secs_f64() * 1000.0
}

/// How often the server's clock is read again, to follow the two clocks drifting apart.
const CLOCK_EVERY: Duration = Duration::from_secs(2);
/// Readings compared: long enough to see the two clocks drift apart, short enough that a
/// change in the network path soon stops mattering.
const CLOCK_WINDOW: Duration = Duration::from_secs(60);
/// Real clocks drift far less than this (parts per million); a steeper line is noise.
const CLOCK_MAX_SKEW: f64 = 2e-4;
/// A drift is only fitted over readings spanning at least this long.
const CLOCK_MIN_SKEW_SPAN_MS: f64 = 10_000.0;

/// The server's clock less this one's at `now_ms`, from `(at_ms, round_trip_ms, offset_ms)`
/// readings. A reading is true to within half its round trip, so only those nearly as quick
/// as the quickest count, and a weighted line through them gives the offset and its drift: the
/// estimate moves smoothly instead of jumping whenever a quicker reading arrives. Mirrors
/// `desktop/src/utils/clockEstimate.ts`.
fn estimate_clock_offset(readings: &[(f64, f64, f64)], now_ms: f64) -> Option<f64> {
    let valid: Vec<_> = readings.iter().copied().filter(|(at, trip, offset)| at.is_finite() && offset.is_finite() && *trip >= 0.0).collect();
    let quickest = valid.iter().map(|reading| reading.1).fold(f64::INFINITY, f64::min);
    let good: Vec<_> = valid.into_iter().filter(|reading| reading.1 <= quickest * 1.5 + 1.0).collect();
    if good.is_empty() { return None; }
    let weight = |trip: f64| 1.0 / (trip / 2.0 + 0.25).powi(2);
    let total: f64 = good.iter().map(|reading| weight(reading.1)).sum();
    let mean_at = good.iter().map(|reading| weight(reading.1) * reading.0).sum::<f64>() / total;
    let mean_offset = good.iter().map(|reading| weight(reading.1) * reading.2).sum::<f64>() / total;
    let first = good.iter().map(|reading| reading.0).fold(f64::INFINITY, f64::min);
    let last = good.iter().map(|reading| reading.0).fold(f64::NEG_INFINITY, f64::max);
    let mut skew = 0.0;
    if good.len() >= 4 && last - first >= CLOCK_MIN_SKEW_SPAN_MS {
        let variance: f64 = good.iter().map(|reading| weight(reading.1) * (reading.0 - mean_at).powi(2)).sum();
        let covariance: f64 = good.iter().map(|reading| weight(reading.1) * (reading.0 - mean_at) * (reading.2 - mean_offset)).sum();
        if variance > 0.0 { skew = (covariance / variance).clamp(-CLOCK_MAX_SKEW, CLOCK_MAX_SKEW); }
    }
    Some(mean_offset + skew * (now_ms - mean_at))
}
/// A reading this far from the estimate means the server restarted (its clock starts anew).
const CLOCK_JUMP_MS: f64 = 1000.0;

struct Agent {
    app: AppHandle,
    client: reqwest::Client,
    base_url: String,
    token: Option<String>,
    id: String,
    name: String,
    /// Stable for this agent's lifetime, not across app restarts.
    instance_id: String,
    /// The URL each source was sent as, by the URL it plays as here.
    sent_as: Mutex<HashMap<String, String>>,
    device_report: Mutex<Value>,
    /// The plays, pauses and seeks made here, which the core takes on from the reports.
    control: Mutex<Control>,
    /// Signalled when something was asked of the engine, so its report doesn't wait for the
    /// next look at it.
    wake: tokio::sync::Notify,
    /// The server's clock less this app's (`monotonic_ms`), once measured: synced groups start
    /// and keep time on the server's clock.
    clock_offset_ms: Mutex<Option<f64>>,
    /// A spare player for each other output of this computer the core plays at once with the
    /// app's own, by device (`native_audio::spawn_satellite`).
    satellites: tokio::sync::Mutex<HashMap<String, std::sync::Arc<NativeAudioPlayer>>>,
}

/// This device's own latest play, pause or seek: `seq` counts them, `playing` is what it left.
#[derive(Clone, Copy, Default)]
struct Control {
    seq: u64,
    playing: bool,
}

impl Control {
    /// A play, pause or seek the core decided before it heard of this device's latest own one.
    /// Commands from servers that don't send `control` are always carried out.
    fn overrules(self, args: &Value) -> bool {
        args["control"].as_u64().is_some_and(|known| known < self.seq)
    }
}

struct Running {
    tasks: [tauri::async_runtime::JoinHandle<()>; 6],
    agent: std::sync::Arc<Agent>,
}

#[derive(Default)]
pub struct SharedOutput(tokio::sync::Mutex<Option<Running>>);

/// Only an explicit shared session may report or control this device's player.
#[tauri::command]
pub async fn set_shared_output(app: AppHandle, enabled: bool) -> Result<(), String> {
    let link = app.state::<crate::server_link::ServerLink>();
    let _transition = link.transition.lock().await;
    stop_shared_output(&app).await;
    let state = app.state::<SharedOutput>();
    let mut tasks = state.0.lock().await;
    if enabled {
        let link = app.state::<crate::server_link::ServerLink>();
        let connection = link.connection();
        if connection.server.is_none() { return Err("No paired server selected".into()); }
        *tasks = Some(start(app.clone(), connection.base_url, connection.token, connection.client_id, connection.client_name)?);
    }
    Ok(())
}

pub async fn stop_shared_output(app: &AppHandle) {
    let state = app.state::<SharedOutput>();
    let mut tasks = state.0.lock().await;
    if let Some(previous) = tasks.take() {
        for task in previous.tasks { task.abort(); let _ = task.await; }
        // Playing on alone from here.
        let _ = native_audio::dispatch_sync(&app.state::<NativeAudioPlayer>(), native_audio::SyncCommand::Clear);
        let satellites = std::mem::take(&mut *previous.agent.satellites.lock().await);
        close_players(satellites.into_values().collect());
        let _ = previous.agent.request(reqwest::Method::POST, "departure")
            .timeout(Duration::from_secs(1))
            .json(&json!({ "instanceId": previous.agent.instance_id }))
            .send().await;
    }
}

/// Plays, pauses or seeks this device's engine at once, for the listener in front of it. The
/// core takes it on from the next report, which leaves straight away; no trip to the server is
/// needed first, so a slow or lost connection never keeps this device from pausing.
#[tauri::command]
pub async fn shared_output_control(app: AppHandle, action: String, position_seconds: Option<f64>) -> Result<(), String> {
    let agent = app.state::<SharedOutput>().0.lock().await.as_ref().map(|running| running.agent.clone())
        .ok_or("This device isn't playing for the server")?;
    let player = app.state::<NativeAudioPlayer>();
    // Silences the song being left while a skip goes to the core. Not this listener's own
    // pause: the core's load of the next song (or seek, for a restart) plays on as asked.
    if action == "hold" {
        return native_audio::pause_native_audio(player).await;
    }
    let playing = match action.as_str() {
        "play" => true,
        "pause" => false,
        "seek" => {
            position_seconds.ok_or("`positionSeconds` is missing")?;
            let status = agent.status().await;
            status["isPlaying"] == true || status["buffering"] == true
        }
        _ => return Err(format!("Unknown action `{action}`")),
    };
    // Played here alone: this device leaves any synced group until the core starts one again.
    native_audio::dispatch_sync(&player, native_audio::SyncCommand::Clear)?;
    // Counted before the engine acts, so a report showing the change also carries it.
    if let Ok(mut control) = agent.control.lock() {
        control.seq += 1;
        control.playing = playing;
    }
    agent.wake.notify_one();
    let result = match (action.as_str(), position_seconds) {
        ("play", _) => native_audio::play_native_audio(player).await,
        ("pause", _) => native_audio::pause_native_audio(player).await,
        (_, Some(position)) => native_audio::seek_native_audio(player, position).await,
        _ => Ok(()),
    };
    agent.wake.notify_one();
    result
}

/// Skips to the next song at once when this device already has it ready, the core following
/// from the next report as it does when a song ends. False when it isn't ready; the app then
/// asks the core to skip instead.
#[tauri::command]
pub async fn shared_output_skip(app: AppHandle) -> Result<bool, String> {
    if app.state::<SharedOutput>().0.lock().await.is_none() {
        return Err("This device isn't playing for the server".into());
    }
    native_audio::skip_to_next_native_audio(app.state::<NativeAudioPlayer>()).await
}

fn start(app: AppHandle, base_url: String, token: Option<String>, id: String, name: String) -> Result<Running, String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(COMMANDS_WAIT_SECONDS + 10)).build().map_err(|error| error.to_string())?;
    let mut instance = [0_u8; 16];
    getrandom::fill(&mut instance).expect("the operating system's random source is available");
    let instance_id = instance.iter().map(|byte| format!("{byte:02x}")).collect();
    // Another server, or the same one again: its clock is measured anew.
    native_audio::sync::set_server_clock_offset(None);
    let agent = std::sync::Arc::new(Agent {
        app, client, base_url, token, id, name, instance_id,
        sent_as: Mutex::new(HashMap::new()), device_report: Mutex::new(json!({})), control: Mutex::new(Control::default()),
        wake: tokio::sync::Notify::new(),
        clock_offset_ms: Mutex::new(None),
        satellites: tokio::sync::Mutex::new(HashMap::new()),
    });
    let tasks = [tauri::async_runtime::spawn(report(agent.clone())), tauri::async_runtime::spawn(refresh_devices(agent.clone())), tauri::async_runtime::spawn(serve(agent.clone())), tauri::async_runtime::spawn(show_local_status(agent.clone())), tauri::async_runtime::spawn(follow_clock(agent.clone())), tauri::async_runtime::spawn(forward_settings(agent.clone()))];
    Ok(Running { tasks, agent })
}

impl Agent {
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let request = self.client.request(method, format!("{}/api/endpoints/{}/{path}", self.base_url, self.id));
        match &self.token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    fn local_source(&self, source: &str) -> String {
        // A song downloaded to this device plays from that copy, sparing the network.
        let local = crate::downloads::offline_source_for_url(source)
            .unwrap_or_else(|| local_source(&self.base_url, self.token.as_deref(), source));
        if local == source {
            return local;
        }
        if let Ok(mut sent_as) = self.sent_as.lock() {
            if sent_as.len() > 256 {
                sent_as.clear();
            }
            sent_as.insert(local.clone(), source.to_owned());
        }
        local
    }

    fn sent_source(&self, local: &str) -> String {
        self.sent_as
            .lock()
            .ok()
            .and_then(|sent_as| sent_as.get(local).cloned())
            .unwrap_or_else(|| local.to_owned())
    }

    fn arg_source(&self, args: &Value, key: &str) -> Option<String> {
        args[key].as_str().map(|source| self.local_source(source))
    }

    fn control(&self) -> Control {
        self.control.lock().map(|control| *control).unwrap_or_default()
    }

    /// The engine's status, with its song named as the core sent it, and this device's own
    /// latest play, pause or seek.
    async fn status(&self) -> Value {
        let mut status = self.player_status(&self.app.state::<NativeAudioPlayer>());
        let control = self.control();
        if control.seq > 0 && status.is_object() {
            status["control"] = json!({ "seq": control.seq, "playing": control.playing });
        }
        status
    }

    /// What's reported to the server: the app's own player's status, and each spare player's
    /// under `satellites`, by device.
    async fn report_status(&self) -> Value {
        let mut status = self.status().await;
        let satellites: Vec<(String, std::sync::Arc<NativeAudioPlayer>)> = self.satellites.lock().await
            .iter().map(|(device, player)| (device.clone(), player.clone())).collect();
        if !satellites.is_empty() && status.is_object() {
            status["satellites"] = satellites.into_iter().map(|(device, player)| {
                let mut status = self.player_status(&player);
                status["syncV1"] = Value::Bool(true);
                (device, status)
            }).collect::<serde_json::Map<_, _>>().into();
        }
        status
    }

    /// A player's status, its song named as the core sent it.
    fn player_status(&self, player: &NativeAudioPlayer) -> Value {
        let mut status = serde_json::to_value(native_audio::status_on(player)).unwrap_or(Value::Null);
        if let Some(source) = status["currentSource"].as_str() {
            status["currentSource"] = Value::String(self.sent_source(source));
        }
        // The group's timeline, on the server's clock; left out until that clock is known.
        if let Some(anchor) = status.get("syncAnchor").cloned().filter(Value::is_object) {
            match (self.clock_offset(), anchor["inMs"].as_f64()) {
                (Some(offset), Some(in_ms)) => {
                    status["syncAnchor"] = json!({ "atServerMs": monotonic_ms() + in_ms + offset, "positionSeconds": anchor["positionSeconds"] });
                }
                _ => {
                    if let Some(status) = status.as_object_mut() { status.remove("syncAnchor"); }
                }
            }
        }
        status
    }

    /// The spare player for `device`, started the first time the core plays it at once with
    /// the app's own player.
    async fn satellite(&self, device: &str) -> Result<std::sync::Arc<NativeAudioPlayer>, String> {
        let mut satellites = self.satellites.lock().await;
        if let Some(player) = satellites.get(device) {
            return Ok(player.clone());
        }
        let mut settings = native_audio::settings_on(&self.app.state::<NativeAudioPlayer>()).await?;
        if !settings.outputs.iter().any(|output| output.id == device) {
            return Err("That output isn't on this computer".into());
        }
        settings.selected_output_id = device.to_owned();
        let player = std::sync::Arc::new(native_audio::spawn_satellite(&self.app, settings).await?);
        satellites.insert(device.to_owned(), player.clone());
        Ok(player)
    }

    fn clock_offset(&self) -> Option<f64> {
        self.clock_offset_ms.lock().ok().and_then(|offset| *offset)
    }

    /// When `server_ms`, on the server's clock, comes here, and the clock offset that placed
    /// it. Before the clocks are compared, `sent_ms` (when the server sent it) stands for now.
    fn local_instant(&self, server_ms: f64, sent_ms: Option<f64>) -> (Instant, Option<f64>) {
        let offset = self.clock_offset();
        let (start, at_ms) = match (offset, sent_ms) {
            (Some(offset), _) => (clock_start(), server_ms - offset),
            (None, Some(sent)) => (Instant::now(), server_ms - sent),
            (None, None) => (Instant::now(), 0.0),
        };
        let by = Duration::from_secs_f64((at_ms.abs() / 1000.0).min(1.0e6));
        (if at_ms >= 0.0 { start.checked_add(by) } else { start.checked_sub(by) }.unwrap_or(start), offset)
    }

    /// Tells this app's own screens where the engine is, so they follow it rather than the core.
    fn show_status(&self, status: &Value) {
        let _ = self.app.emit("shared-output-status", status);
    }
}

/// A server URL as this app reaches the same server; anything else (a file path) as is.
fn local_source(base_url: &str, token: Option<&str>, source: &str) -> String {
    let path_start = if source.starts_with("/api/") { 0 } else {
        let Some(url) = source.strip_prefix("http://").or_else(|| source.strip_prefix("https://")) else { return source.to_owned() };
        let Some(index) = url.find("/api/") else { return source.to_owned() };
        source.len() - url.len() + index
    };
    let (path, query) = source[path_start..].split_once('?').unwrap_or((&source[path_start..], ""));
    let mut parameters = query
        .split('&')
        .filter(|pair| !pair.is_empty() && !pair.starts_with("access_token="))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if let Some(token) = token {
        parameters.push(format!("access_token={}.{}", ambra_net::API_VERSION, urlencoding(token)));
    }
    if parameters.is_empty() {
        format!("{base_url}{path}")
    } else {
        format!("{base_url}{path}?{}", parameters.join("&"))
    }
}

fn urlencoding(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

struct SettingsListener(AppHandle, tauri::EventId);
impl Drop for SettingsListener {
    fn drop(&mut self) { self.0.unlisten(self.1); }
}

async fn refresh_devices(agent: std::sync::Arc<Agent>) {
    let changed = std::sync::Arc::new(tokio::sync::Notify::new());
    let wake = changed.clone();
    let listener = agent.app.listen("native-audio-settings-changed", move |_| wake.notify_one());
    let _listener = SettingsListener(agent.app.clone(), listener);
    loop {
        let player = agent.app.state::<NativeAudioPlayer>();
        let devices = native_audio::list_native_audio_devices().await;
        let settings = native_audio::native_audio_settings(player).await;
        if let (Ok(devices), Ok(settings)) = (devices, settings) {
            // System Default is a virtual output, so hardware enumeration never includes it.
            // Keep disabled outputs in this snapshot for remote settings; the server filters pickers.
            let outputs: Vec<Value> = settings.outputs.iter().filter_map(|output| {
                let device = devices.iter().find(|device| device.id == output.id);
                if !output.id.is_empty() && device.is_none() { return None; }
                Some(json!({
                    "id": output.id, "name": output.name, "enabled": output.enabled,
                    "defaultName": device.map(|device| device.name.as_str()),
                    // Lets other clients show this output's level as it changes, without asking it.
                    "volume": output.volume,
                    "isDefault": output.id.is_empty() || device.is_some_and(|device| device.is_default),
                }))
            }).collect();
            let body = json!({ "devices": outputs, "selectedDeviceId": settings.selected_output_id });
            let updated = if let Ok(mut report) = agent.device_report.lock() {
                let updated = *report != body;
                *report = body;
                updated
            } else { false };
            if updated { let _ = agent.app.emit("native-audio-devices-changed", ()); }
        }
        tokio::select! { _ = changed.notified() => {}, _ = tokio::time::sleep(DEVICES_EVERY) => {} }
    }
}

// Local screens must keep hearing the engine even while a presence request waits on the network.
async fn show_local_status(agent: std::sync::Arc<Agent>) {
    let mut ticks = tokio::time::interval(LOCAL_STATUS_EVERY);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut shown: Option<(Value, Instant)> = None;
    loop {
        ticks.tick().await;
        let status = agent.status().await;
        // A playing engine's position differs every time; a paused or empty one repeats itself.
        if shown.as_ref().is_some_and(|(last, at)| *last == status && at.elapsed() < LOCAL_STATUS_REPEAT) {
            continue;
        }
        agent.show_status(&status);
        shown = Some((status, Instant::now()));
    }
}

async fn report(agent: std::sync::Arc<Agent>) {
    let mut round_trips = VecDeque::<Duration>::with_capacity(ROUND_TRIPS_KEPT);
    loop {
        // Device queries use the audio worker and may wait behind a seek. Heartbeats
        // must continue independently, including while that worker prepares audio.
        let mut body = agent.device_report.lock().map(|report| report.clone()).unwrap_or_else(|_| json!({}));
        body["name"] = json!(agent.name);
        body["instanceId"] = json!(agent.instance_id);
        // Sampled last, so the position is as fresh as it can be when it leaves.
        let mut status = agent.report_status().await;
        // When the position was read, on this device's clock: a report held up on the way (a
        // stalled tunnel, say) is then placed when it was true, not when it finally arrived.
        body["sampledAtMs"] = json!(monotonic_ms());
        status["livePcmV1"] = Value::Bool(true);
        status["liveFlacV1"] = Value::Bool(true);
        // Can play in step with other outputs (`native_audio/sync.rs`).
        status["syncV1"] = Value::Bool(true);
        // Can play several of this computer's outputs at once (`satellite` in commands).
        status["satellitesV1"] = Value::Bool(true);
        let playing = status["isPlaying"].as_bool().unwrap_or(false) || status["buffering"].as_bool().unwrap_or(false);
        let reported = transitions(&status);
        body["status"] = status;
        // Half the quickest round trip: how long this report takes to arrive, so the core
        // can tell when the position was true, not just when it heard it.
        if let Some(quickest) = round_trips.iter().min() {
            body["latencyMs"] = json!(quickest.as_secs_f64() * 500.0);
        }
        let started = Instant::now();
        let sent = agent.request(reqwest::Method::POST, "presence").json(&body).send().await;
        if sent.as_ref().is_ok_and(|response| response.status().is_success()) {
            if round_trips.len() == ROUND_TRIPS_KEPT {
                round_trips.pop_front();
            }
            round_trips.push_back(started.elapsed());
        }
        // Unpaired or revoked: there's nothing to do until the app is paired again.
        let wait = match sent {
            Ok(response) if response.status() == reqwest::StatusCode::UNAUTHORIZED => {
                tokio::time::sleep(Duration::from_secs(30)).await;
                continue;
            }
            _ if playing => REPORT_PLAYING,
            _ => REPORT_IDLE,
        };
        // A gapless move to the next song, a pause or an error is reported as it happens, so
        // every screen changes with the sound rather than up to a beat later.
        let next_beat = Instant::now() + wait;
        let watch = if playing { WATCH_EVERY } else { WATCH_IDLE_EVERY };
        while Instant::now() < next_beat {
            tokio::select! {
                () = tokio::time::sleep(watch.min(next_beat.saturating_duration_since(Instant::now()))) => {}
                () = agent.wake.notified() => {}
            }
            let status = agent.report_status().await;
            if transitions(&status) != reported {
                break;
            }
        }
    }
}

/// What the core acts on at once when it changes, as opposed to the advancing position, on
/// every player.
fn transitions(status: &Value) -> Vec<Value> {
    let keys = ["currentSource", "isPlaying", "buffering", "ended", "error", "control", "syncReady"];
    let mut changes: Vec<Value> = keys.iter().map(|key| status[*key].clone()).collect();
    if let Some(satellites) = status["satellites"].as_object() {
        for (device, satellite) in satellites {
            changes.push(Value::String(device.clone()));
            changes.extend(keys.iter().map(|key| satellite[*key].clone()));
        }
    }
    changes
}

/// Gives each spare player the output settings changed here (its preset, volume, latency).
async fn forward_settings(agent: std::sync::Arc<Agent>) {
    let changed = std::sync::Arc::new(tokio::sync::Notify::new());
    let wake = changed.clone();
    let listener = agent.app.listen("native-audio-settings-changed", move |_| wake.notify_one());
    let _listener = SettingsListener(agent.app.clone(), listener);
    loop {
        changed.notified().await;
        let satellites: Vec<(String, std::sync::Arc<NativeAudioPlayer>)> = agent.satellites.lock().await
            .iter().map(|(device, player)| (device.clone(), player.clone())).collect();
        if satellites.is_empty() { continue; }
        let Ok(settings) = native_audio::settings_on(&agent.app.state::<NativeAudioPlayer>()).await else { continue };
        for (device, player) in satellites {
            let mut settings = settings.clone();
            settings.selected_output_id = device;
            if let Err(error) = native_audio::set_settings_on(&player, settings).await {
                eprintln!("A spare player couldn't take the new output settings: {error}");
            }
        }
    }
}

/// Stops spare players, off the async runtime: each waits for its playback thread to end.
fn close_players(players: Vec<std::sync::Arc<NativeAudioPlayer>>) {
    if players.is_empty() { return; }
    tauri::async_runtime::spawn_blocking(move || drop(players));
}

/// Follows the server's clock, NTP-style: each reading is taken as true halfway through its
/// round trip, and the quickest recent ones are fitted together (`estimate_clock_offset`).
async fn follow_clock(agent: std::sync::Arc<Agent>) {
    let mut readings = VecDeque::<(f64, f64, f64)>::new();
    loop {
        let sent = monotonic_ms();
        let mut request = agent.client.get(format!("{}/api/session/clock", agent.base_url)).timeout(Duration::from_secs(5));
        if let Some(token) = &agent.token { request = request.bearer_auth(token); }
        let answer = match request.send().await {
            Ok(response) if response.status().is_success() => response.json::<Value>().await.ok(),
            _ => None,
        };
        let received = monotonic_ms();
        if let Some(server_ms) = answer.as_ref().and_then(|answer| answer["serverTimeMs"].as_f64()) {
            let round_trip = received - sent;
            let offset = server_ms - (sent + received) / 2.0;
            if agent.clock_offset().is_some_and(|known| (known - offset).abs() > CLOCK_JUMP_MS + round_trip) {
                readings.clear();
            }
            readings.retain(|(at, _, _)| received - at < CLOCK_WINDOW.as_secs_f64() * 1000.0);
            readings.push_back((received, round_trip, offset));
            let best = estimate_clock_offset(readings.make_contiguous(), monotonic_ms());
            if let Ok(mut known) = agent.clock_offset_ms.lock() { *known = best; }
            // Players keep the group's timeline on the server's clock as the two drift apart.
            native_audio::sync::set_server_clock_offset(best);
        }
        // A handful of quick readings first, then enough to follow the drift.
        let wait = if readings.len() < 5 { Duration::from_millis(200) } else { CLOCK_EVERY };
        tokio::time::sleep(wait).await;
    }
}

async fn serve(agent: std::sync::Arc<Agent>) {
    loop {
        let response = agent
            .request(reqwest::Method::GET, &format!("commands?wait={COMMANDS_WAIT_SECONDS}"))
            .send()
            .await;
        let commands = match response {
            Ok(response) if response.status().is_success() => response.json::<Vec<Value>>().await.unwrap_or_default(),
            _ => {
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            }
        };
        for command in commands {
            let outcome = run(&agent, command["command"].as_str().unwrap_or_default(), &command["args"]).await;
            agent.wake.notify_one();
            let body = match outcome {
                Ok(value) => json!({ "id": command["id"], "ok": true, "value": value }),
                Err(error) => json!({ "id": command["id"], "ok": false, "error": error }),
            };
            let _ = agent.request(reqwest::Method::POST, "results").json(&body).send().await;
        }
    }
}

/// Only the server's own media, which `local_source` moves onto this app's address for it.
/// Any other URL would let a device that can send commands make this computer fetch it.
fn server_media_source(source: &str) -> bool {
    source.starts_with("/api/")
        || source.strip_prefix("http://").or_else(|| source.strip_prefix("https://")).is_some_and(|url| url.contains("/api/"))
}

/// Only what the server asks for; the rest of the app stays private.
async fn run(agent: &Agent, command: &str, args: &Value) -> Result<Value, String> {
    for key in ["source", "nextSource", "expectedSource"] {
        if let Some(source) = args[key].as_str() {
            if !server_media_source(source) { return Err("Shared playback cannot read private device files".into()); }
        }
    }
    // Another of this computer's outputs, playing at once with the app's own on a spare player.
    let satellite_device = args["satellite"].as_str();
    let satellite = match satellite_device {
        Some(device) => Some(agent.satellite(device).await?),
        None => None,
    };
    let main = agent.app.state::<NativeAudioPlayer>();
    let player: &NativeAudioPlayer = satellite.as_deref().unwrap_or(main.inner());
    // The listener here changed playback after the core decided this: theirs stands. They
    // control the app's own player only.
    let control = if satellite.is_some() { Control::default() } else { agent.control() };
    if matches!(command, "play_native_audio" | "pause_native_audio" | "seek_native_audio") && control.overrules(args) {
        return Ok(Value::Null);
    }
    // A synced group's load, seek or play is held for the group's start; any other plays alone.
    if matches!(command, "load_native_audio" | "seek_native_audio" | "play_native_audio") {
        let sync = match args["sync"]["epoch"].as_u64() {
            Some(epoch) if !control.overrules(args) => native_audio::SyncCommand::Hold { epoch },
            _ => native_audio::SyncCommand::Clear,
        };
        native_audio::dispatch_sync(player, sync)?;
    }
    let number = |key: &str| args[key].as_f64().ok_or_else(|| format!("`{key}` is missing"));
    match command {
        "load_native_audio" => native_audio::dispatch_remote_load(
            player,
            agent.arg_source(args, "source").ok_or("`source` is missing")?,
            agent.arg_source(args, "nextSource"),
            number("positionSeconds")?,
            if control.overrules(args) { control.playing } else { args["autoplay"].as_bool().unwrap_or(false) },
        )
        .map(|()| Value::Null),
        "queue_native_audio" => native_audio::queue_on(player, agent.arg_source(args, "source"), agent.arg_source(args, "expectedSource"))
            .await
            .map(|()| Value::Null),
        "play_native_audio" => native_audio::play_on(player).await.map(|()| Value::Null),
        "pause_native_audio" => native_audio::pause_on(player).await.map(|()| Value::Null),
        "seek_native_audio" => native_audio::dispatch_remote_seek(player, number("positionSeconds")?).map(|()| Value::Null),
        // The group's start: song position `positionSeconds` is heard at `atServerMs`.
        "sync_native_audio" => {
            let (at, clock_offset_ms) = agent.local_instant(number("atServerMs")?, args["sentAtServerMs"].as_f64());
            native_audio::dispatch_sync(player, native_audio::SyncCommand::Start {
                epoch: args["epoch"].as_u64().ok_or("`epoch` is missing")?,
                at,
                clock_offset_ms,
                position: number("positionSeconds")?,
                group_resync: Duration::from_millis(args["groupResyncMs"].as_u64().unwrap_or(0).min(10_000)),
            }).map(|()| Value::Null)
        }
        "warm_native_audio" => native_audio::warm_on(player, agent.arg_source(args, "source").ok_or("`source` is missing")?).map(|()| Value::Null),
        "set_native_audio_volume" => {
            let volume = number("volume")?;
            // A spare player's level is kept in the app's settings too, where its screens show it.
            if let Some(device) = satellite_device {
                let mut settings = native_audio::settings_on(main.inner()).await?;
                if let Some(output) = settings.outputs.iter_mut().find(|output| output.id == device) {
                    output.volume = volume;
                }
                native_audio::set_settings_on(main.inner(), settings).await?;
            }
            native_audio::set_volume_on(player, volume).await.map(|()| Value::Null)
        }
        "native_audio_volume" => native_audio::volume_on(player).await.map(|volume| json!(volume)),
        // The core playing on one of this computer's outputs selects it here. A spare player
        // only ever plays its own.
        "select_native_audio_device" if satellite.is_some() => Ok(Value::Null),
        "select_native_audio_device" => {
            let device = args["deviceId"].as_str().unwrap_or_default().to_owned();
            // The app's own player takes the output over from a spare one playing it.
            if let Some(spare) = agent.satellites.lock().await.remove(&device) {
                close_players(vec![spare]);
            }
            let mut settings = native_audio::settings_on(main.inner()).await?;
            if settings.selected_output_id != device {
                settings.selected_output_id = device;
                native_audio::set_settings_on(main.inner(), settings).await?;
            }
            Ok(Value::Null)
        }
        "native_audio_settings" => native_audio::settings_on(main.inner())
            .await
            .and_then(|settings| serde_json::to_value(settings).map_err(|error| error.to_string())),
        // One output's own settings: its name, preset, exclusive mode, resync delay, latency and whether it's shown.
        "set_output_settings" => {
            let output_id = args["outputId"].as_str().ok_or("`outputId` is missing")?.to_owned();
            let change = &args["change"];
            let mut settings = native_audio::settings_on(main.inner()).await?;
            let output = settings
                .outputs
                .iter_mut()
                .find(|output| output.id == output_id)
                .ok_or("That output isn't on this computer")?;
            if let Some(name) = change["name"].as_str() {
                let name = name.trim();
                if name.is_empty() || name.chars().count() > 200 {
                    return Err("An output's name is 1 to 200 characters".into());
                }
                output.name = name.to_owned();
            }
            if let Some(preset) = change.get("presetId") {
                output.preset_id = preset.as_str().map(str::to_owned);
            }
            if let Some(exclusive) = change["exclusiveMode"].as_bool() {
                output.exclusive_mode = exclusive;
            }
            if let Some(enabled) = change["enabled"].as_bool() {
                output.enabled = enabled;
            }
            if let Some(delay) = change["resyncDelayMs"].as_u64() {
                output.resync_delay_ms = u32::try_from(delay).map_err(|_| "That resync delay is too long")?;
            }
            if let Some(latency) = change["latencyMs"].as_u64() {
                output.latency_ms = u32::try_from(latency).map_err(|_| "That latency is too long")?;
            }
            native_audio::set_settings_on(main.inner(), settings).await.map(|()| Value::Null)
        }
        // A stage's target loudness; the settings refuse one out of range.
        "set_loudness_target" => {
            let mut settings = native_audio::settings_on(main.inner()).await?;
            settings.normalization_target_lufs = number("lufs")?;
            native_audio::set_settings_on(main.inner(), settings).await.map(|()| Value::Null)
        }
        _ => Err("This computer doesn't take that command".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_clock_estimate_ignores_slow_readings_and_follows_drift() {
        // The server's clock gains 50 ppm; slow readings are off by half their extra delay.
        let truth = |at: f64| 1_000.0 + at * 5e-5;
        let mut readings = Vec::new();
        for step in 0..30 {
            let at = f64::from(step) * 2_000.0;
            let (trip, bias) = if step % 3 == 0 { (40.0, 15.0) } else { (4.0, 0.0) };
            readings.push((at, trip, truth(at) + bias));
        }
        let now = 60_000.0;
        let estimate = estimate_clock_offset(&readings, now).unwrap();
        assert!((estimate - truth(now)).abs() < 0.05, "{estimate} vs {}", truth(now));
        // A single reading is simply taken as it is.
        assert_eq!(estimate_clock_offset(&[(0.0, 3.0, 7.0)], 5_000.0), Some(7.0));
        assert_eq!(estimate_clock_offset(&[], 0.0), None);
    }

    #[test]
    fn shared_output_never_accepts_private_device_files() {
        for source in ["/Users/listener/Music/private.flac", "file:///private.flac", "asset://localhost/private.flac", r"C:\Music\private.flac"] {
            assert!(!server_media_source(source));
        }
        assert!(server_media_source("/api/music/local/files/shared.flac"));
    }

    #[test]
    fn sources_move_onto_this_apps_server_with_its_token() {
        let sent = "http://127.0.0.1:38147/api/providers/qobuz/tracks/1/stream?q=27&access_token=theirs";
        assert_eq!(
            local_source("http://10.0.0.5:38147", Some("mine/+"), sent),
            "http://10.0.0.5:38147/api/providers/qobuz/tracks/1/stream?q=27&access_token=2.mine%2F%2B"
        );
        assert_eq!(local_source("http://10.0.0.5:38147", Some("t"), r"C:\Music\song.flac"), r"C:\Music\song.flac");
    }

    #[test]
    fn the_server_machine_needs_no_token() {
        assert_eq!(local_source("http://127.0.0.1:38147", None, "http://192.168.1.2:38147/api/x?access_token=t"), "http://127.0.0.1:38147/api/x");
    }

    #[test]
    fn permanent_library_paths_resolve_on_the_outputs_own_connection() {
        assert_eq!(local_source("http://10.0.0.5:38147", Some("mine"), "/api/music/local/files/abc.flac"), "http://10.0.0.5:38147/api/music/local/files/abc.flac?access_token=2.mine");
    }
}
