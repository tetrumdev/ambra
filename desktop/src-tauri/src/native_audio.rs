use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use crossbeam_channel::{Receiver, RecvTimeoutError, Sender, TryRecvError, bounded, unbounded};
use serde::Serialize;
use tauri::{App, AppHandle, Emitter, Manager, State};

mod decoder;
mod live;
mod dither;
mod dsp;
mod gain;
mod loudness;
pub mod lyric_offset;
mod output;
mod reroute;
mod resync;
pub mod settings;
pub(crate) mod sync;

use decoder::DecodedSource;
use dither::Dither;
use dsp::{DspEngine, DspPreset, DspStatus, ImpulseFile};
use gain::GainStage;
use loudness::{LoudnessInfo, NormalizationMode, NormalizationStage};
use output::{AudioOutput, PlatformOutput, RateMatched};
use resync::ResyncDelay;
use settings::AudioSettings;
use sync::{Anchor, SyncState};

const LOCAL_PREBUFFER_MILLISECONDS: usize = 150;
const LOCAL_MAX_BUFFER_MILLISECONDS: usize = 750;
const NETWORK_PREBUFFER_MILLISECONDS: usize = 500;
const NETWORK_PRELOAD_MILLISECONDS: usize = 6_000;
const NETWORK_MAX_BUFFER_MILLISECONDS: usize = 12_000;
const STREAM_RECOVERY_ATTEMPTS: usize = 2;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const AUDIO_SUPERSEDED: &str = "Audio preparation superseded";
const AUDIO_PREPARE_TIMEOUT: Duration = Duration::from_secs(20);
const PAUSED_DEVICE_RELEASE_TIMEOUT: Duration = Duration::from_secs(5);
const DECODE_BLOCKS: usize = 8;
const GAIN_BLOCK_FRAMES: usize = 1_024;
const SOURCE_CHANGED_EVENT: &str = "native-audio-source-changed";
const END_PRELOAD_TIMEOUT: Duration = Duration::from_secs(3);
const OUTPUT_DRAIN_GRACE: Duration = Duration::from_millis(500);
const MAX_OUTPUT_DRAIN_WAIT: Duration = Duration::from_secs(5);
// Another application can hold an exclusive device a little longer, or still be
// releasing it. Opening it is tried this many times, this far apart, before the
// failure is reported.
const EXCLUSIVE_OPEN_ATTEMPTS: u32 = 4;
const EXCLUSIVE_OPEN_RETRY_DELAY: Duration = Duration::from_millis(750);

/// An exclusive output that could not be opened yet, retried while playback is wanted.
struct OutputRetry {
    spec: StreamSpec,
    attempts: u32,
    next_attempt: Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct StreamSpec {
    sample_rate: u32,
    channels: usize,
    /// Bits the device needs to carry the source untouched, at most 24.
    bits_per_sample: u16,
    /// The source is not on a 24-bit-or-coarser integer grid, so it is always dithered.
    requantize: bool,
}

pub struct NativeAudioPlayer {
    command_tx: Sender<WorkerCommand>,
    status: Arc<Mutex<PlaybackStatus>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone, Default)]
struct PlaybackStatus {
    /// TEMPORARY diagnostics: what the open device adds after the app's queue, in ms.
    diag_device_latency_ms: f64,
    current_source: Option<String>,
    current_time: f64,
    duration: f64,
    is_playing: bool,
    buffering: bool,
    decoded_buffer_seconds: f64,
    underruns: u64,
    ended: bool,
    error: Option<String>,
    audio_quality: Option<AudioQuality>,
    /// The synced start this output is held for, once it's ready to make it.
    sync_ready: Option<u64>,
    /// The resync delay this output's device needs before that start: its own, if the device
    /// was opened for it, or none when it's already running.
    sync_resync_delay_ms: u32,
    /// This output's own resync delay, which a group waits out alike when every device reopens.
    resync_delay_ms: u32,
    /// When the group hears which song position, while this output plays in sync.
    sync_anchor: Option<Anchor>,
    /// How far ahead of the group this output plays, averaged.
    sync_error_ms: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AudioQuality {
    codec: String,
    sample_rate_hz: u32,
    bit_depth: Option<u32>,
    channels: usize,
    bitrate_kbps: Option<f64>,
    bitrate_is_estimate: bool,
    /// The level change normalization applies to this song; absent while it plays unchanged.
    normalization_gain_db: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_format: Option<crate::live_pcm::Format>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_quality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_format_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resampled_to_hz: Option<u32>,
    /// The device receives the decoded samples unchanged: exclusive output at the source's
    /// rate and depth, with no DSP, normalization or volume change.
    #[serde(default)]
    bit_perfect: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAudioStatus {
    /// TEMPORARY diagnostics (see `PlaybackStatus`).
    diag_device_latency_ms: f64,
    current_source: Option<String>,
    current_time: f64,
    duration: f64,
    is_playing: bool,
    buffering: bool,
    decoded_buffer_seconds: f64,
    underruns: u64,
    ended: bool,
    error: Option<String>,
    audio_quality: Option<AudioQuality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_ready: Option<u64>,
    sync_resync_delay_ms: u32,
    resync_delay_ms: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_anchor: Option<SyncAnchorReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_error_ms: Option<f64>,
}

/// The group's timeline as this output keeps it: song position `position_seconds` is heard
/// `in_ms` from when the status was read (negative once it has passed).
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAnchorReport {
    pub in_ms: f64,
    pub position_seconds: f64,
}

/// What the server's core asks of an output playing in a synced group (`remote_endpoint.rs`).
pub(crate) enum SyncCommand {
    /// Prepare what comes next (a load, seek or play) but hold it for the group's start.
    Hold { epoch: u64 },
    /// The group's start: song position `position` is heard at `at`, placed with the server
    /// clock's offset `clock_offset_ms` (None when it wasn't known yet).
    Start { epoch: u64, at: Instant, position: f64, group_resync: Duration, clock_offset_ms: Option<f64> },
    /// Play on alone, as soon as ready.
    Clear,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAudioDevice {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) is_default: bool,
}

enum WorkerCommand {
    Warm {
        source: String,
    },
    Load {
        source: String,
        next_source: Option<String>,
        position_seconds: f64,
        autoplay: bool,
        reply: Sender<Result<(), String>>,
    },
    Queue {
        source: Option<String>,
        expected_source: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    Play {
        reply: Sender<Result<(), String>>,
    },
    Pause {
        reply: Sender<Result<(), String>>,
    },
    Seek {
        position_seconds: f64,
        reply: Sender<Result<(), String>>,
    },
    /// Moves onto the queued next song now, if it's already prepared; false when it isn't.
    SkipToNext {
        reply: Sender<Result<bool, String>>,
    },
    SelectDevice {
        device_id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    GetExclusiveMode {
        reply: Sender<Result<bool, String>>,
    },
    SetExclusiveMode {
        enabled: bool,
        reply: Sender<Result<(), String>>,
    },
    GetVolume {
        reply: Sender<Result<f64, String>>,
    },
    SetVolume {
        volume: f64,
        reply: Sender<Result<(), String>>,
    },
    /// `devices` is enumerated by the caller: walking the system's audio endpoints can take
    /// tens of milliseconds, too long to keep the playback thread from refilling the output.
    GetAudioSettings {
        devices: Result<Vec<NativeAudioDevice>, String>,
        reply: Sender<Result<AudioSettings, String>>,
    },
    SetAudioSettings {
        settings: AudioSettings,
        reply: Sender<Result<(), String>>,
    },
    GetDspStatus {
        reply: Sender<Result<DspStatus, String>>,
    },
    Sync(SyncCommand),
    Shutdown,
}

impl WorkerCommand {
    /// Asks without changing playback or the output, so it doesn't put off letting an idle device go.
    fn only_reads(&self) -> bool {
        matches!(
            self,
            Self::Warm { .. }
                | Self::GetExclusiveMode { .. }
                | Self::GetVolume { .. }
                | Self::GetAudioSettings { .. }
                | Self::GetDspStatus { .. }
        )
    }
}

pub fn setup(app: &mut App) {
    let (command_tx, command_rx) = unbounded();
    let status = Arc::new(Mutex::new(PlaybackStatus::default()));
    let worker_status = status.clone();
    let worker_app = app.handle().clone();
    let worker = thread::Builder::new()
        .name("ambra-native-audio".to_owned())
        .spawn(move || {
            output::register_playback_thread();
            PlaybackWorker::new(command_rx, worker_status, Some(worker_app)).run()
        })
        .expect("could not start the native audio worker");
    app.manage(NativeAudioPlayer {
        command_tx,
        status,
        worker: Mutex::new(Some(worker)),
    });
}

/// A spare player for one more of this computer's outputs, beside the app's own: the server's
/// core plays a synced group on several of them at once (`remote_endpoint.rs`). It plays
/// `settings`' selected output and never saves its settings or tells the app's screens anything.
pub(crate) async fn spawn_satellite(app: &AppHandle, settings: AudioSettings) -> Result<NativeAudioPlayer, String> {
    let (command_tx, command_rx) = unbounded();
    let status = Arc::new(Mutex::new(PlaybackStatus::default()));
    let worker_status = status.clone();
    let worker_app = app.clone();
    let worker = thread::Builder::new()
        .name("ambra-native-audio-satellite".to_owned())
        .spawn(move || {
            output::register_playback_thread();
            let mut engine = PlaybackWorker::new(command_rx, worker_status, Some(worker_app));
            engine.persist = false;
            engine.run()
        })
        .map_err(|error| format!("Could not start another native audio player: {error}"))?;
    let player = NativeAudioPlayer { command_tx, status, worker: Mutex::new(Some(worker)) };
    set_settings_on(&player, settings).await?;
    Ok(player)
}

#[tauri::command]
pub async fn load_native_audio(
    player: State<'_, NativeAudioPlayer>,
    source: String,
    next_source: Option<String>,
    position_seconds: f64,
    autoplay: bool,
) -> Result<(), String> {
    let position_seconds = valid_position(position_seconds)?;
    let command_tx = player.command_tx.clone();
    request_async(command_tx, move |reply| WorkerCommand::Load {
        source,
        next_source,
        position_seconds,
        autoplay,
        reply,
    })
    .await
}

/// Shared output loads report buffering/completion through the existing status
/// channel. Acknowledging dispatch lets the endpoint collect pause/seek/skip
/// while the native worker prepares the source.
pub(crate) fn dispatch_remote_load(player: &NativeAudioPlayer, source: String, next_source: Option<String>, position_seconds: f64, autoplay: bool) -> Result<(), String> {
    let position_seconds = valid_position(position_seconds)?;
    let (reply, _) = bounded(1);
    player.command_tx.send(WorkerCommand::Load { source, next_source, position_seconds, autoplay, reply })
        .map_err(|_| "The native audio worker is unavailable".to_owned())
}

pub(crate) fn dispatch_remote_seek(player: &NativeAudioPlayer, position_seconds: f64) -> Result<(), String> {
    let position_seconds = valid_position(position_seconds)?;
    let (reply, _) = bounded(1);
    player.command_tx.send(WorkerCommand::Seek { position_seconds, reply })
        .map_err(|_| "The native audio worker is unavailable".to_owned())
}

/// Takes part in a synced group, or leaves it. Sent ahead of the load, seek or play it
/// concerns, and handled in order with them.
pub(crate) fn dispatch_sync(player: &NativeAudioPlayer, command: SyncCommand) -> Result<(), String> {
    if let SyncCommand::Start { position, .. } = &command {
        valid_position(*position)?;
    }
    player.command_tx.send(WorkerCommand::Sync(command))
        .map_err(|_| "The native audio worker is unavailable".to_owned())
}

#[tauri::command]
pub fn warm_native_audio(
    player: State<'_, NativeAudioPlayer>,
    source: String,
) -> Result<(), String> {
    warm_on(&player, source)
}

// The commands the server's core sends, for any player: the app's own or a spare one (`spawn_satellite`).

pub(crate) fn warm_on(player: &NativeAudioPlayer, source: String) -> Result<(), String> {
    player
        .command_tx
        .send(WorkerCommand::Warm { source })
        .map_err(|_| "The native audio worker stopped".to_owned())
}

pub(crate) async fn queue_on(player: &NativeAudioPlayer, source: Option<String>, expected_source: Option<String>) -> Result<(), String> {
    request_async(player.command_tx.clone(), move |reply| WorkerCommand::Queue { source, expected_source, reply }).await
}

pub(crate) async fn play_on(player: &NativeAudioPlayer) -> Result<(), String> {
    request_async(player.command_tx.clone(), |reply| WorkerCommand::Play { reply }).await
}

pub(crate) async fn pause_on(player: &NativeAudioPlayer) -> Result<(), String> {
    update_status(&player.status, |status| status.is_playing = false);
    request_async(player.command_tx.clone(), |reply| WorkerCommand::Pause { reply }).await
}

pub(crate) async fn volume_on(player: &NativeAudioPlayer) -> Result<f64, String> {
    request_async(player.command_tx.clone(), |reply| WorkerCommand::GetVolume { reply }).await
}

pub(crate) async fn set_volume_on(player: &NativeAudioPlayer, volume: f64) -> Result<(), String> {
    request_async(player.command_tx.clone(), move |reply| WorkerCommand::SetVolume { volume, reply }).await
}

pub(crate) async fn settings_on(player: &NativeAudioPlayer) -> Result<AudioSettings, String> {
    let command_tx = player.command_tx.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let devices = PlatformOutput::list_devices();
        request(&command_tx, |reply| WorkerCommand::GetAudioSettings { devices, reply })
    })
    .await
    .map_err(|error| format!("The native audio command task failed: {error}"))?
}

pub(crate) async fn set_settings_on(player: &NativeAudioPlayer, settings: AudioSettings) -> Result<(), String> {
    request_async(player.command_tx.clone(), |reply| WorkerCommand::SetAudioSettings { settings, reply }).await
}

#[tauri::command]
pub async fn queue_native_audio(
    player: State<'_, NativeAudioPlayer>,
    source: Option<String>,
    expected_source: Option<String>,
) -> Result<(), String> {
    queue_on(&player, source, expected_source).await
}

#[tauri::command]
pub async fn play_native_audio(player: State<'_, NativeAudioPlayer>) -> Result<(), String> {
    play_on(&player).await
}

#[tauri::command]
pub async fn pause_native_audio(player: State<'_, NativeAudioPlayer>) -> Result<(), String> {
    pause_on(&player).await
}

#[tauri::command]
pub async fn seek_native_audio(
    player: State<'_, NativeAudioPlayer>,
    position_seconds: f64,
) -> Result<(), String> {
    let position_seconds = valid_position(position_seconds)?;
    update_status(&player.status, |status| {
        status.current_time = position_seconds;
        // Only a playing song buffers after a seek; a paused one stays paused.
        status.buffering = status.is_playing || status.buffering;
        status.is_playing = false;
        status.ended = false;
        status.error = None;
    });
    let command_tx = player.command_tx.clone();
    request_async(command_tx, move |reply| WorkerCommand::Seek {
        position_seconds,
        reply,
    })
    .await
}

/// Starts the next song the core queued here at once, when it's already downloaded and decoded,
/// rather than waiting for the core to load it. False when it isn't ready yet.
pub(crate) async fn skip_to_next_native_audio(player: State<'_, NativeAudioPlayer>) -> Result<bool, String> {
    request_async(player.command_tx.clone(), |reply| WorkerCommand::SkipToNext { reply }).await
}

#[tauri::command]
pub async fn native_audio_status(
    player: State<'_, NativeAudioPlayer>,
) -> Result<NativeAudioStatus, String> {
    Ok(status_on(&player))
}

pub(crate) fn status_on(player: &NativeAudioPlayer) -> NativeAudioStatus {
    let status = lock_status(&player.status).clone();
    NativeAudioStatus {
        diag_device_latency_ms: status.diag_device_latency_ms,
        current_source: status.current_source,
        current_time: status.current_time,
        duration: status.duration,
        is_playing: status.is_playing,
        buffering: status.buffering,
        decoded_buffer_seconds: status.decoded_buffer_seconds,
        underruns: status.underruns,
        ended: status.ended,
        error: status.error,
        audio_quality: status.audio_quality,
        sync_ready: status.sync_ready,
        sync_resync_delay_ms: status.sync_resync_delay_ms,
        resync_delay_ms: status.resync_delay_ms,
        sync_anchor: status.sync_anchor.map(|anchor| SyncAnchorReport {
            in_ms: sync::signed_seconds(anchor.heard_at(), Instant::now()) * 1000.0,
            position_seconds: anchor.position,
        }),
        sync_error_ms: status.sync_error_ms,
    }
}

#[tauri::command]
pub async fn list_native_audio_devices() -> Result<Vec<NativeAudioDevice>, String> {
    // Enumerated here rather than on the playback thread, which this would stall mid-song.
    tauri::async_runtime::spawn_blocking(PlatformOutput::list_devices)
        .await
        .map_err(|error| format!("The native audio device listing failed: {error}"))?
}

#[tauri::command]
pub async fn select_native_audio_device(
    player: State<'_, NativeAudioPlayer>,
    device_id: Option<String>,
) -> Result<(), String> {
    if device_id.as_ref().is_some_and(|id| id.is_empty()) {
        return Err("The native audio device ID cannot be empty".to_owned());
    }
    let command_tx = player.command_tx.clone();
    request_async(command_tx, move |reply| WorkerCommand::SelectDevice {
        device_id,
        reply,
    })
    .await
}

#[tauri::command]
pub async fn native_audio_exclusive_mode(
    player: State<'_, NativeAudioPlayer>,
) -> Result<bool, String> {
    request_async(player.command_tx.clone(), |reply| {
        WorkerCommand::GetExclusiveMode { reply }
    })
    .await
}

#[tauri::command]
pub async fn set_native_audio_exclusive_mode(
    player: State<'_, NativeAudioPlayer>,
    enabled: bool,
) -> Result<(), String> {
    request_async(player.command_tx.clone(), move |reply| {
        WorkerCommand::SetExclusiveMode { enabled, reply }
    })
    .await
}

#[tauri::command]
pub async fn native_audio_volume(player: State<'_, NativeAudioPlayer>) -> Result<f64, String> {
    volume_on(&player).await
}

#[tauri::command]
pub async fn set_native_audio_volume(
    player: State<'_, NativeAudioPlayer>,
    volume: f64,
) -> Result<(), String> {
    set_volume_on(&player, volume).await
}

#[tauri::command]
pub async fn native_audio_settings(
    player: State<'_, NativeAudioPlayer>,
) -> Result<AudioSettings, String> {
    settings_on(&player).await
}

#[tauri::command]
pub async fn set_native_audio_settings(
    player: State<'_, NativeAudioPlayer>,
    settings: AudioSettings,
) -> Result<(), String> {
    set_settings_on(&player, settings).await
}

#[tauri::command]
pub async fn native_dsp_status(player: State<'_, NativeAudioPlayer>) -> Result<DspStatus, String> {
    request_async(player.command_tx.clone(), |reply| {
        WorkerCommand::GetDspStatus { reply }
    })
    .await
}

#[tauri::command]
pub async fn import_dsp_impulse(
    app: AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> Result<ImpulseFile, String> {
    let directory = crate::persistent_data_directory(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (sample_rate, channels) = dsp::read_impulse(&bytes)?;
        let id = format!(
            "{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos(),
            crate::TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        crate::write_file_atomic(&dsp::impulse_path(&directory, &id)?, &bytes)?;
        Ok(ImpulseFile {
            id,
            name: name.chars().take(200).collect(),
            sample_rate,
            channels: channels.len(),
            frames: channels[0].len(),
        })
    })
    .await
    .map_err(|e| format!("Impulse import failed: {e}"))?
}

impl Drop for NativeAudioPlayer {
    fn drop(&mut self) {
        let _ = self.command_tx.send(WorkerCommand::Shutdown);
        if let Some(worker) = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            let _ = worker.join();
        }
    }
}

fn request<T>(
    command_tx: &Sender<WorkerCommand>,
    command: impl FnOnce(Sender<Result<T, String>>) -> WorkerCommand,
) -> Result<T, String> {
    let (reply_tx, reply_rx) = bounded(1);
    let command = command(reply_tx);
    let timeout = if matches!(&command, WorkerCommand::Load { source, .. } if decoder::is_live_source(source)) { Duration::from_secs(45) } else { COMMAND_TIMEOUT };
    command_tx
        .send(command)
        .map_err(|_| "The native audio worker is unavailable".to_owned())?;
    reply_rx
        .recv_timeout(timeout)
        .map_err(|_| "The native audio worker did not respond".to_owned())?
}

async fn request_async<T: Send + 'static>(
    command_tx: Sender<WorkerCommand>,
    command: impl FnOnce(Sender<Result<T, String>>) -> WorkerCommand + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || request(&command_tx, command))
        .await
        .map_err(|error| format!("The native audio command task failed: {error}"))?
}

fn valid_position(position_seconds: f64) -> Result<f64, String> {
    position_seconds
        .is_finite()
        .then(|| position_seconds.max(0.0))
        .ok_or_else(|| "The requested playback position is invalid".to_owned())
}

type PlaybackWorker = PlaybackEngine<RateMatched<PlatformOutput>>;

// Keep the entire playback loop testable against real device behaviours,
// including partial writes, stale padding and end-of-track transitions.
struct PlaybackEngine<O: AudioOutput> {
    command_rx: Receiver<WorkerCommand>,
    pending_command: Option<WorkerCommand>,
    status: Arc<Mutex<PlaybackStatus>>,
    decoder: Option<DecoderStream>,
    output: Option<O>,
    output_retry: Option<OutputRetry>,
    resync: ResyncDelay,
    end_preload_started_at: Option<Instant>,
    output_drain_deadline: Option<Instant>,
    pcm: VecDeque<f64>,
    /// Raw samples submitted to the device but not yet heard, retained for releasing a paused output.
    output_history: VecDeque<f64>,
    spec: Option<StreamSpec>,
    next_source: Option<QueuedSource>,
    deferred_next_source: Option<String>,
    ready_next: Option<(String, PreparedSource)>,
    warm_source: Option<QueuedSource>,
    desired_playing: bool,
    decoder_ended: bool,
    position_base: f64,
    rendered_frames: u64,
    current_source: Option<String>,
    unheard_handoff: Option<UnheardHandoff>,
    rendering: bool,
    selected_device_id: Option<String>,
    exclusive_mode: bool,
    gain: GainStage,
    loudness: LoudnessInfo,
    normalization: NormalizationStage,
    audio_settings: AudioSettings,
    dsp: Option<DspEngine>,
    tail_frames_remaining: usize,
    draining_dsp_tail: bool,
    gain_buffer: Vec<f64>,
    gain_buffer_offset: usize,
    dither: Dither,
    event_app: Option<AppHandle>,
    /// This output's part in a synced group, if it plays in one (`sync.rs`).
    sync: Option<SyncState>,
    /// The device was opened, or stopped for a skip, and hasn't played a song sample since, so it
    /// may need its resync delay.
    fresh_output: bool,
    /// Zeros written ahead of a synced start.
    silence: Vec<f64>,
    /// What the open device adds after its queue, as the platform reports it (`presentation_latency`).
    device_latency: Duration,
    /// The app's own player, which keeps the settings and tells the app's screens what it plays.
    /// A spare player for another output (`spawn_satellite`) does neither.
    persist: bool,
}

/// The next song after a gapless handoff, before it is heard: the device still holds the
/// previous song's last frames, so the new one is published only once those have played.
struct UnheardHandoff {
    source: String,
    audio_quality: AudioQuality,
    duration: f64,
    /// Where the previous song ended, so its final moments still count up to it.
    previous_end: f64,
}

/// `anchor` is the group's timeline carried over to the song, published in the same update: a
/// report pairing the new song with the old timeline, or the reverse, misleads outputs following this one.
fn publish_handoff(status: &Arc<Mutex<PlaybackStatus>>, event_app: Option<&AppHandle>, handoff: UnheardHandoff, anchor: Option<Anchor>) {
    let UnheardHandoff { source, audio_quality, duration, .. } = handoff;
    update_status(status, |status| {
        status.current_source = Some(source.clone());
        status.sync_anchor = anchor;
        status.current_time = 0.0;
        status.audio_quality = Some(audio_quality);
        status.duration = duration;
        status.ended = false;
        status.error = None;
    });
    if let Some(app) = event_app {
        let _ = app.emit(SOURCE_CHANGED_EVENT, source);
    }
}

struct QueuedSource {
    source: String,
    receiver: Receiver<Result<PreparedSource, String>>,
    foreground: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for QueuedSource {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

struct PreparedSource {
    decoder: DecodedSource,
    pcm: VecDeque<f64>,
    decoder_ended: bool,
    max_buffer_samples: usize,
}

enum DecodeMessage {
    Samples(Vec<f64>),
    End,
    Error(String),
}

struct DecoderStream {
    receiver: Receiver<DecodeMessage>,
    pool_tx: Sender<Vec<f64>>,
    stop: Arc<AtomicBool>,
}

impl DecoderStream {
    fn start(mut decoder: DecodedSource) -> Result<Self, String> {
        let (sender, receiver) = bounded(DECODE_BLOCKS);
        let (pool_tx, pool_rx) = bounded::<Vec<f64>>(DECODE_BLOCKS);
        let stop = Arc::new(AtomicBool::new(false));
        let decoder_stop = stop.clone();
        thread::Builder::new()
            .name("ambra-audio-decode".to_owned())
            .spawn(move || {
                while !decoder_stop.load(Ordering::Acquire) {
                    let message = match decoder.decode_next() {
                        Ok(Some(samples)) => {
                            let mut block = pool_rx.try_recv().unwrap_or_default();
                            block.clear();
                            block.extend_from_slice(samples);
                            DecodeMessage::Samples(block)
                        }
                        Ok(None) => DecodeMessage::End,
                        Err(error) => DecodeMessage::Error(error),
                    };
                    let terminal = matches!(message, DecodeMessage::End | DecodeMessage::Error(_));
                    if sender.send(message).is_err() || terminal {
                        break;
                    }
                }
            })
            .map_err(|error| format!("Could not start native audio decoding: {error}"))?;
        Ok(Self {
            receiver,
            pool_tx,
            stop,
        })
    }
}

impl Drop for DecoderStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

impl QueuedSource {
    fn prepare(source: String) -> Result<Self, String> {
        Self::prepare_with_buffer(source, true)
    }

    fn prepare_with_buffer(source: String, preload: bool) -> Result<Self, String> {
        Self::prepare_at(source, 0.0, preload)
    }

    fn prepare_at(source: String, position_seconds: f64, preload: bool) -> Result<Self, String> {
        let (sender, receiver) = bounded(1);
        let decoder_source = source.clone();
        let foreground = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let worker_foreground = foreground.clone();
        let worker_cancelled = cancelled.clone();
        thread::Builder::new()
            .name("ambra-audio-preload".to_owned())
            .spawn(move || {
                let _ = sender.send(prepare_source_with_control(
                    decoder_source,
                    position_seconds,
                    preload,
                    Some(&worker_foreground),
                    Some(&worker_cancelled),
                ));
            })
            .map_err(|error| format!("Could not start native audio preloading: {error}"))?;
        Ok(Self {
            source,
            receiver,
            foreground,
            cancelled,
        })
    }

    fn wait_for_preparation(&self, timeout: Duration) -> Result<PreparedSource, String> {
        // A click needs the startup buffer, not the entire speculative buffer.
        self.foreground.store(true, Ordering::Release);
        match self.receiver.recv_timeout(timeout) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => {
                self.cancelled.store(true, Ordering::Release);
                Err("Audio loading timed out. Check the streaming service connection or try another track.".into())
            }
            Err(RecvTimeoutError::Disconnected) => {
                Err("The native audio preloader stopped unexpectedly".into())
            }
        }
    }


}

impl<O: AudioOutput> PlaybackEngine<O> {
    fn new(
        command_rx: Receiver<WorkerCommand>,
        status: Arc<Mutex<PlaybackStatus>>,
        event_app: Option<AppHandle>,
    ) -> Self {
        let mut worker = Self {
            command_rx,
            pending_command: None,
            status,
            decoder: None,
            output: None,
            output_retry: None,
            resync: ResyncDelay::default(),
            end_preload_started_at: None,
            output_drain_deadline: None,
            pcm: VecDeque::new(),
            output_history: VecDeque::new(),
            spec: None,
            next_source: None,
            deferred_next_source: None,
            ready_next: None,
            warm_source: None,
            desired_playing: false,
            decoder_ended: false,
            position_base: 0.0,
            rendered_frames: 0,
            current_source: None,
            unheard_handoff: None,
            rendering: false,
            selected_device_id: None,
            exclusive_mode: false,
            gain: GainStage::default(),
            loudness: LoudnessInfo::default(),
            normalization: NormalizationStage::default(),
            audio_settings: AudioSettings::default(),
            dsp: None,
            tail_frames_remaining: 0,
            draining_dsp_tail: false,
            gain_buffer: Vec::new(),
            gain_buffer_offset: 0,
            dither: Dither::default(),
            event_app,
            sync: None,
            fresh_output: false,
            silence: Vec::new(),
            device_latency: Duration::ZERO,
            persist: true,
        };
        if let Some(app) = worker.event_app.as_ref() {
            if let Ok(directory) = crate::persistent_data_directory(app) {
                loudness::set_cache_directory(&directory);
            }
            match crate::persistent_data_directory(app).and_then(|path| AudioSettings::load(&path))
            {
                Ok(mut settings) => {
                    if let Ok(devices) = O::list_devices() {
                        settings.discover(&devices);
                        if !settings.selected_output_id.is_empty()
                            && !devices.iter().any(|d| d.id == settings.selected_output_id)
                        {
                            settings.selected_output_id.clear();
                        }
                    }
                    worker.selected_device_id = (!settings.selected_output_id.is_empty())
                        .then(|| settings.selected_output_id.clone());
                    worker.exclusive_mode = settings.selected().exclusive_mode;
                    // Loaded settings already validate the volume range.
                    let _ = worker.gain.set_volume(settings.selected().volume, None);
                    loudness::set_measuring(settings.normalization != NormalizationMode::Off);
                    worker.audio_settings = settings;
                }
                Err(error) => eprintln!("{error}"),
            }
        }
        worker
    }

    fn run(mut self) {
        // When an idle output is let go: counted from when it went idle, not from the last
        // command, since apps update controls and ask for settings every few seconds and that
        // alone would keep an exclusive device held forever.
        let mut release_at: Option<Instant> = None;
        loop {
            let command = if self.pending_command.is_some() {
                self.pending_command.take()
            } else if self.desired_playing && self.current_source.is_some() {
                release_at = None;
                self.command_rx.try_recv().ok()
            } else if self.output.is_some() {
                let due = *release_at.get_or_insert_with(|| Instant::now() + PAUSED_DEVICE_RELEASE_TIMEOUT);
                // A steady stream of queued commands must not win over an expired deadline.
                if Instant::now() >= due {
                    release_at = None;
                    if let Err(error) = self.release_paused_output() {
                        self.fail(error);
                    }
                    continue;
                }
                match self.command_rx.recv_timeout(due.saturating_duration_since(Instant::now())) {
                    Ok(command) => Some(command),
                    Err(RecvTimeoutError::Timeout) => {
                        release_at = None;
                        if let Err(error) = self.release_paused_output() {
                            self.fail(error);
                        }
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            } else {
                release_at = None;
                match self.command_rx.recv() {
                    Ok(command) => Some(command),
                    Err(_) => break,
                }
            };
            if let Some(command) = command {
                if self.handle_command(command) {
                    break;
                }
                self.report_signal_path();
                continue;
            }
            if let Err(error) = self.pump() {
                if let Err(error) = self.recover_stream(error) {
                    self.fail(error);
                }
            }
            self.report_signal_path();
        }
        if let Some(mut output) = self.output.take() {
            let _ = output.pause();
            output.hand_back();
        }
    }

    fn handle_command(&mut self, command: WorkerCommand) -> bool {
        match command {
            WorkerCommand::Warm { source } => {
                if decoder::is_live_source(&source) { return false; }
                let already_preparing = self.current_source.as_ref() == Some(&source)
                    || self
                        .next_source
                        .as_ref()
                        .is_some_and(|queued| queued.source == source)
                    || self
                        .ready_next
                        .as_ref()
                        .is_some_and(|(ready, _)| ready == &source)
                    || self
                        .warm_source
                        .as_ref()
                        .is_some_and(|warm| warm.source == source || warm.receiver.is_empty());
                if !already_preparing {
                    self.warm_source = QueuedSource::prepare_with_buffer(source, false).ok();
                }
            }
            WorkerCommand::Load {
                source,
                next_source,
                position_seconds,
                autoplay,
                reply,
            } => {
                let result = self.load(source, next_source, position_seconds, autoplay);
                if let Err(error) = &result && error != AUDIO_SUPERSEDED {
                    self.fail(error.clone());
                }
                let _ = reply.send(result);
            }
            WorkerCommand::Queue {
                source,
                expected_source,
                reply,
            } => {
                let result = self.queue(source, expected_source);
                let _ = reply.send(result);
            }
            WorkerCommand::Play { reply } => {
                let result = self.play();
                if let Err(error) = &result && error != AUDIO_SUPERSEDED {
                    self.fail(error.clone());
                }
                let _ = reply.send(result);
            }
            WorkerCommand::Pause { reply } => {
                let result = self.pause();
                if let Err(error) = &result && error != AUDIO_SUPERSEDED {
                    self.fail(error.clone());
                }
                let _ = reply.send(result);
            }
            WorkerCommand::SkipToNext { reply } => {
                let result = self.skip_to_next();
                if let Err(error) = &result && error != AUDIO_SUPERSEDED {
                    self.fail(error.clone());
                }
                let _ = reply.send(result);
            }
            WorkerCommand::Seek {
                position_seconds,
                reply,
            } => {
                let result = self.seek(position_seconds);
                if let Err(error) = &result && error != AUDIO_SUPERSEDED {
                    self.fail(error.clone());
                }
                let _ = reply.send(result);
            }
            WorkerCommand::SelectDevice { device_id, reply } => {
                let result = self.select_device(device_id);
                let _ = reply.send(result);
            }
            WorkerCommand::GetExclusiveMode { reply } => {
                let _ = reply.send(Ok(self.exclusive_mode));
            }
            WorkerCommand::SetExclusiveMode { enabled, reply } => {
                let result = self.set_exclusive_mode(enabled);
                let _ = reply.send(result);
            }
            WorkerCommand::GetVolume { reply } => {
                let _ = reply.send(Ok(self.gain.volume()));
            }
            WorkerCommand::SetVolume { volume, reply } => {
                let mut settings = self.audio_settings.clone();
                let selected = settings.selected_output_id.clone();
                if let Some(output) = settings
                    .outputs
                    .iter_mut()
                    .find(|output| output.id == selected)
                {
                    output.volume = volume;
                }
                let result = self.apply_audio_settings(settings);
                let _ = reply.send(result);
            }
            WorkerCommand::GetAudioSettings { devices, reply } => {
                let result = devices.map(|devices| {
                    self.audio_settings.discover(&devices);
                    self.audio_settings.clone()
                });
                let _ = reply.send(result);
            }
            WorkerCommand::SetAudioSettings { settings, reply } => {
                let result = self.apply_audio_settings(settings);
                let _ = reply.send(result);
            }
            WorkerCommand::GetDspStatus { reply } => {
                let _ = reply.send(Ok(self
                    .dsp
                    .as_ref()
                    .map(|d| d.status.clone())
                    .unwrap_or_default()));
            }
            WorkerCommand::Sync(command) => self.apply_sync(command),
            WorkerCommand::Shutdown => return true,
        }
        false
    }

    fn audio_directory(&self) -> Result<std::path::PathBuf, String> {
        self.event_app
            .as_ref()
            .map(crate::persistent_data_directory)
            .transpose()
            .map(|path| path.unwrap_or_else(std::env::temp_dir))
    }

    fn apply_audio_settings(&mut self, settings: AudioSettings) -> Result<(), String> {
        settings.validate()?;
        let directory = self.audio_directory()?;
        let device_id =
            (!settings.selected_output_id.is_empty()).then(|| settings.selected_output_id.clone());
        let mode = settings.selected().exclusive_mode;
        let volume = settings.selected().volume;
        let volume_changed = volume != self.gain.volume();
        // An exclusive stream's format depends on whether DSP runs, so switching it reopens the device.
        let processing_changed =
            signal_processed(&settings) != signal_processed(&self.audio_settings);
        let normalization_changed = settings.normalization != self.audio_settings.normalization
            || settings.normalization_target_lufs != self.audio_settings.normalization_target_lufs;
        let selection_changed = self.selected_device_id != device_id;
        let format_changed = self.exclusive_mode != mode || (mode && processing_changed);
        if selection_changed || format_changed {
            if !settings.selected().enabled {
                return Err("Enable this output in Settings before selecting it".into());
            }
            if let Some(id) = device_id.as_ref() {
                if !O::list_devices()?.iter().any(|d| &d.id == id) {
                    return Err("This output is disconnected".into());
                }
            }
        }
        let same_endpoint = selection_changed
            && !format_changed
            && self.sync.is_none()
            && settings.selected().resync_delay_ms == self.audio_settings.selected().resync_delay_ms
            && settings.selected().latency_ms == self.audio_settings.selected().latency_ms
            && self
                .output
                .as_ref()
                .is_some_and(|output| output.matches_device(device_id.as_deref()));
        // Choosing a name or System Default for the same endpoint can keep the
        // queued frames and decoder. Commit the selected profile either way.
        let output_changed = format_changed || (selection_changed && !same_endpoint);
        let preset_changed = settings.preset() != self.audio_settings.preset();
        let prepared_dsp = if preset_changed || output_changed {
            self.spec
                .map(|spec| {
                    DspEngine::build(
                        settings.preset(),
                        spec.sample_rate,
                        spec.channels,
                        &directory,
                    )
                })
                .transpose()?
        } else {
            None
        };
        // Persist first; a failed write must not change the live signal path.
        let previous_settings = self.audio_settings.clone();
        let previous_gain = self.gain.clone();
        if self.persist {
            settings.save(&directory)?;
        }
        let old_id = self.selected_device_id.clone();
        let old_mode = self.exclusive_mode;
        let position = lock_status(&self.status).current_time;
        let live_stream = self.current_source.as_deref().is_some_and(decoder::is_live_source);
        self.audio_settings = settings;
        let applied = (|| -> Result<(), String> {
            if output_changed {
                if live_stream {
                    // A Soloist URL accepts one reader. Keep the decoder and return
                    // the device's unplayed frames to it before changing formats.
                    self.take_back_queued()?;
                } else if let Some(output) = self.output.as_mut() {
                    output.reset()?;
                }
                self.output = None;
                self.output_retry = None;
            }
            self.selected_device_id = device_id;
            self.exclusive_mode = mode;
            if volume_changed || output_changed {
                let sample_rate = if output_changed {
                    None
                } else {
                    self.spec.map(|spec| spec.sample_rate)
                };
                if self.local_interactive_output() {
                    self.gain.set_volume_with_ramp(volume, sample_rate, 8)?;
                } else {
                    self.gain.set_volume(volume, sample_rate)?;
                }
                if output_changed {
                    // A new output must start at its own saved level, without the previous output's ramp.
                    self.gain.settle();
                }
                if let Some(output) = self.output.as_mut() {
                    output.set_gain(self.gain.amplitude())?;
                }
            }
            Ok(())
        })();
        if let Err(error) = applied {
            let output_replaced = output_changed && self.output.is_none();
            self.audio_settings = previous_settings;
            self.gain = previous_gain;
            self.selected_device_id = old_id;
            self.exclusive_mode = old_mode;
            if self.persist {
                let _ = self.audio_settings.save(&directory);
            }
            if output_replaced && live_stream && self.desired_playing {
                if let Some(spec) = self.spec {
                    let _ = self.open_output(spec);
                }
            } else if output_replaced && self.current_source.is_some() && !live_stream {
                let _ = self.seek(position);
            } else if let Some(output) = self.output.as_mut() {
                let _ = output.set_gain(self.gain.amplitude());
            }
            return Err(error);
        }
        if normalization_changed {
            let mode = self.audio_settings.normalization;
            loudness::set_measuring(mode != NormalizationMode::Off);
            if self.current_source.is_some() {
                self.normalization.ramp_to(
                    self.loudness
                        .amplitude(mode, self.audio_settings.normalization_target_lufs),
                    self.spec.map(|spec| spec.sample_rate),
                );
                let gain_db = self.normalization_gain_db();
                update_status(&self.status, |status| {
                    if let Some(quality) = status.audio_quality.as_mut() {
                        quality.normalization_gain_db = gain_db;
                    }
                });
            }
        }
        if let Some(mut next) = prepared_dsp {
            if !output_changed {
                if let Some(previous) = self.dsp.take() {
                    next.transition_from(previous);
                }
            }
            self.dsp = Some(next);
        }
        if output_changed && self.current_source.is_some() {
            if live_stream {
                if self.desired_playing && let Some(spec) = self.spec
                    && let Err(error) = self.open_output(spec)
                {
                    self.fail(error);
                }
            } else if self.desired_playing {
                // The output choice is committed. A failed song must not roll it back.
                if let Err(error) = self.seek(position) {
                    self.fail(error);
                }
            } else {
                // Resume from the audible position on Play, without reopening a paused or failed song.
                self.defer_stream(position);
            }
        }
        if let Some(app) = self.event_app.as_ref().filter(|_| self.persist) {
            let _ = app.emit("native-audio-settings-changed", &self.audio_settings);
        }
        Ok(())
    }

    fn select_device(&mut self, device_id: Option<String>) -> Result<(), String> {
        let mut settings = self.audio_settings.clone();
        settings.discover(&O::list_devices()?);
        settings.selected_output_id = device_id.unwrap_or_default();
        self.apply_audio_settings(settings)
    }

    fn local_interactive(&self) -> bool {
        self.sync.is_none()
            && !self.resync.is_active()
            && self.current_source.as_deref().is_some_and(|source| !is_network_source(source))
    }

    fn local_interactive_output(&self) -> bool {
        self.local_interactive() && self.output.as_ref().is_some_and(AudioOutput::supports_splice)
    }

    fn finish_local_splice(&mut self) -> Result<(), String> {
        let interactive = self.local_interactive();
        if let Some(output) = self.output.as_mut() {
            if interactive {
                output.begin_splice();
                self.rendering = true;
            } else {
                // A sync command can arrive while the new region is being decoded.
                output.reset()?;
            }
        }
        Ok(())
    }

    fn set_exclusive_mode(&mut self, enabled: bool) -> Result<(), String> {
        let mut settings = self.audio_settings.clone();
        let selected = settings.selected_output_id.clone();
        if let Some(output) = settings.outputs.iter_mut().find(|o| o.id == selected) {
            output.exclusive_mode = enabled;
        }
        self.apply_audio_settings(settings)
    }

    // A new device stream needs time to lock. Reusing an already-open output
    // (including gapless, same-format track advance) never calls this helper;
    // a skip that stops the open stream asks for the delay itself.
    fn open_output(&mut self, spec: StreamSpec) -> Result<(), String> {
        self.output_retry = None;
        match O::open_device_with_mode(
            spec,
            self.selected_device_id.as_deref(),
            self.exclusive_mode,
            self.output_processed(),
        ) {
            Ok(output) => {
                self.install_output(output, spec);
                Ok(())
            }
            // Exclusive mode waits its turn for the device instead of failing at once;
            // pump keeps trying while playback is wanted and pausing stops it.
            Err(_) if self.exclusive_mode => {
                self.rendering = false;
                self.output_retry = Some(OutputRetry {
                    spec,
                    attempts: 1,
                    next_attempt: Instant::now() + EXCLUSIVE_OPEN_RETRY_DELAY,
                });
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    /// Whether the samples will be changed on their way out, so a new stream should open at
    /// 24 bits for the finest dither. A volume change on an open stream keeps its format,
    /// so dragging the slider never interrupts playback.
    fn output_processed(&self) -> bool {
        signal_processed(&self.audio_settings) || self.gain.amplitude() != 1.0
    }

    /// Whether the open output receives the decoded samples untouched.
    fn bit_perfect(&self) -> bool {
        let (Some(output), Some(spec)) = (self.output.as_ref(), self.spec) else { return false };
        self.exclusive_mode
            && output.resampled_to().is_none()
            && !self.output_processed()
            && output.quantization_bits().is_some_and(|bits| bits >= u32::from(spec.bits_per_sample))
    }

    /// Publishes changes in the open output's signal path after commands and playback.
    fn report_signal_path(&mut self) {
        let bit_perfect = self.bit_perfect();
        let resampled_to_hz = self.output.as_ref().and_then(AudioOutput::resampled_to);
        if lock_status(&self.status).audio_quality.as_ref().is_none_or(|quality| {
            quality.bit_perfect == bit_perfect && quality.resampled_to_hz == resampled_to_hz
        }) {
            return;
        }
        update_status(&self.status, |status| {
            if let Some(quality) = status.audio_quality.as_mut() {
                quality.bit_perfect = bit_perfect;
                quality.resampled_to_hz = resampled_to_hz;
            }
        });
    }

    fn normalization_gain_db(&self) -> Option<f64> {
        let amplitude = self.normalization.amplitude();
        (amplitude != 1.0).then(|| 20.0 * amplitude.log10())
    }

    fn install_output(&mut self, output: O, spec: StreamSpec) {
        self.device_latency = output.presentation_latency();
        let latency_ms = self.device_latency.as_secs_f64() * 1000.0;
        update_status(&self.status, |status| status.diag_device_latency_ms = latency_ms);
        self.output = Some(output);
        self.rendering = false;
        self.await_resync(spec);
    }

    /// The device's stream starts anew, opened or stopped for a skip, so a receiver has to lock
    /// on to it again before the song.
    fn await_resync(&mut self, spec: StreamSpec) {
        self.resync = ResyncDelay::new(self.audio_settings.selected().resync_delay_ms, spec);
        self.fresh_output = true;
    }

    /// How long a sample that has left the device's queue takes to be heard: the delay the
    /// platform reports for the device, and the latency set for this output (a receiver, say).
    fn hearing_latency(&self) -> Duration {
        self.device_latency + self.added_latency()
    }

    /// Delay after the device that it doesn't report: the latency set for this output (a
    /// receiver, say), and another app's, when one plays this app's sound for it (`reroute`).
    fn added_latency(&self) -> Duration {
        if self.sync.is_some() {
            reroute::wanted();
        }
        Duration::from_millis(u64::from(self.audio_settings.selected().latency_ms)) + reroute::delay()
    }

    fn apply_sync(&mut self, command: SyncCommand) {
        match command {
            SyncCommand::Clear => {
                if self.sync.take().is_some() {
                    self.publish_sync();
                }
            }
            SyncCommand::Hold { epoch } => {
                // Anything the device still holds comes back, so the group's start can place it.
                if let Err(error) = self.take_back_queued() {
                    self.fail(error);
                    return;
                }
                self.sync = Some(SyncState::hold(epoch));
                self.publish_sync();
            }
            SyncCommand::Start { epoch, at, position, group_resync, clock_offset_ms } => {
                let Some(sync) = self.sync.as_mut().filter(|sync| sync.epoch == epoch) else { return };
                sync.start(Anchor { at, position, group_resync, clock_offset_ms });
                self.publish_sync();
                // Started anew while playing: what the device holds is placed again.
                if self.rendering
                    && let Err(error) = self.take_back_queued()
                {
                    self.fail(error);
                    return;
                }
                if !self.desired_playing
                    && self.current_source.is_some()
                    && let Err(error) = self.play()
                    && error != AUDIO_SUPERSEDED
                {
                    self.fail(error);
                }
            }
        }
    }

    /// Publishes the group's timeline as this output keeps it.
    fn publish_sync(&self) {
        let anchor = self.sync.as_ref().and_then(|sync| sync.anchor);
        let holding = self.sync.as_ref().is_some_and(|sync| sync.anchor.is_none());
        update_status(&self.status, |status| {
            status.sync_anchor = anchor;
            if !holding {
                status.sync_ready = None;
            }
            if anchor.is_none() {
                status.sync_error_ms = None;
            }
        });
    }

    /// Prepared and waiting for the group's start: the device stays quiet meanwhile.
    fn hold_for_start(&mut self, spec: StreamSpec) -> Result<(), String> {
        if self.output.is_none() && self.output_retry.is_none() {
            self.open_output(spec)?;
        }
        if self.rendering {
            if let Some(output) = self.output.as_mut() {
                output.pause()?;
            }
            self.rendering = false;
        }
        let ready = self.output.is_some();
        let epoch = self.sync.as_ref().map(|sync| sync.epoch);
        let configured = self.audio_settings.selected().resync_delay_ms;
        // The group's start also leaves room for the way to the ear (the device, the speaker delay
        // set for it, another app playing this one's sound late): the first sample goes out that
        // much before the start, and without the room the start of the song was dropped as late.
        let hearing = self.hearing_latency().as_millis().min(u128::from(u32::MAX)) as u32;
        let resync = if self.fresh_output { configured } else { 0 }.saturating_add(hearing);
        update_status(&self.status, |status| {
            status.is_playing = false;
            status.buffering = true;
            status.sync_ready = epoch.filter(|_| ready);
            status.sync_resync_delay_ms = resync;
            status.resync_delay_ms = configured;
        });
        thread::sleep(Duration::from_millis(1));
        Ok(())
    }

    /// Puts the next song sample out exactly when the group hears it: silence first while it's
    /// early, or what it's too late for dropped. True while that is still under way.
    fn align_to(&mut self, anchor: Anchor, spec: StreamSpec) -> Result<bool, String> {
        let rate = f64::from(spec.sample_rate);
        let channels = spec.channels;
        let latency = self.hearing_latency();
        let added_latency = self.added_latency();
        if self.pcm.is_empty() && self.decoder_ended {
            if let Some(sync) = self.sync.as_mut() { sync.aligned = true; }
            return Ok(false);
        }
        let output = self
            .output
            .as_mut()
            .ok_or_else(|| "The native audio output is unavailable".to_owned())?;
        output.set_gain(self.gain.amplitude())?;
        if !self.rendering {
            output.start()?;
            self.rendering = true;
        }
        let queued = output.queued_frames()?;
        let head = self.position_base + self.rendered_frames as f64 / rate;
        // Timed exactly where the platform can; otherwise from the queue and reported delay.
        let (latency, queued) = match output.heard_in() {
            Some(heard_in) => (heard_in + added_latency, 0),
            None => (latency, queued),
        };
        let lead = sync::lead_frames(&anchor, head, Instant::now(), latency, queued, spec.sample_rate);
        if lead > 0 {
            let frames = (lead as usize).min(GAIN_BLOCK_FRAMES);
            if self.silence.len() < GAIN_BLOCK_FRAMES * channels {
                self.silence.resize(GAIN_BLOCK_FRAMES * channels, 0.0);
            }
            let written = output.write(&self.silence[..frames * channels], &[])?;
            update_status(&self.status, |status| {
                status.is_playing = false;
                status.buffering = true;
                status.sync_ready = None;
            });
            if written == 0 {
                thread::sleep(Duration::from_millis(1));
            }
            return Ok(true);
        }
        if lead < -1 {
            let late = lead.unsigned_abs() as usize;
            let dropped = late.min(self.pcm.len() / channels);
            if dropped > 0 {
                // A partly written block can't be split; its samples are processed again.
                self.gain_buffer.clear();
                self.gain_buffer_offset = 0;
                self.pcm.drain(..dropped * channels);
                self.position_base += dropped as f64 / rate;
            }
            if dropped < late && !self.decoder_ended {
                // More must decode before the output catches up with the group.
                update_status(&self.status, |status| {
                    status.is_playing = false;
                    status.buffering = true;
                });
                thread::sleep(Duration::from_millis(1));
                return Ok(true);
            }
        }
        if let Some(sync) = self.sync.as_mut() {
            sync.aligned = true;
            sync.trim = sync::DriftTrim::default();
            sync.pending = 0;
        }
        Ok(false)
    }

    /// Takes what the device holds but hasn't played back into the song buffer, so the
    /// position is the audible one and nothing is lost or heard twice.
    fn take_back_queued(&mut self) -> Result<(), String> {
        let (Some(spec), Some(output)) = (self.spec, self.output.as_mut()) else {
            return Ok(());
        };
        let queued_frames = output.queued_frames()? as u64;
        let audible_frames = self.rendered_frames.saturating_sub(queued_frames);
        let position_seconds =
            self.position_base + audible_frames as f64 / f64::from(spec.sample_rate);
        output.reset()?;
        self.rendering = false;
        let queued_samples = (queued_frames as usize).saturating_mul(spec.channels).min(self.output_history.len());
        let mut pending = self.output_history.split_off(self.output_history.len() - queued_samples);
        pending.append(&mut self.pcm);
        self.pcm = pending;
        self.reset_gain_buffer();
        self.position_base = position_seconds;
        self.rendered_frames = 0;
        update_status(&self.status, |status| status.current_time = position_seconds);
        Ok(())
    }

    /// Tries a pending exclusive open when it is due. True while the device is still being waited for.
    fn retry_output(&mut self) -> Result<bool, String> {
        let processed = self.output_processed();
        let Some(retry) = self.output_retry.as_mut() else {
            return Ok(false);
        };
        if Instant::now() >= retry.next_attempt {
            let spec = retry.spec;
            match O::open_device_with_mode(
                spec,
                self.selected_device_id.as_deref(),
                self.exclusive_mode,
                processed,
            ) {
                Ok(output) => {
                    self.output_retry = None;
                    self.install_output(output, spec);
                    return Ok(false);
                }
                Err(error) if retry.attempts + 1 >= EXCLUSIVE_OPEN_ATTEMPTS => {
                    self.output_retry = None;
                    return Err(error);
                }
                Err(_) => {
                    retry.attempts += 1;
                    retry.next_attempt = Instant::now() + EXCLUSIVE_OPEN_RETRY_DELAY;
                }
            }
        }
        update_status(&self.status, |status| {
            status.is_playing = false;
            status.buffering = true;
        });
        thread::sleep(Duration::from_millis(5));
        Ok(true)
    }

    /// Wait for decoder work without trapping newer playback intent behind a
    /// network read. The outer loop executes the interrupting command next.
    fn await_preparation(
        &mut self,
        queued: &QueuedSource,
        deadline: Instant,
        render_previous: bool,
    ) -> Result<PreparedSource, String> {
        queued.foreground.store(true, Ordering::Release);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            // Refill the current stream while decoding a replacement locally.
            // Close to the end, avoid starting a natural handoff during the command.
            let refill = render_previous
                && !remaining.is_zero()
                && self.rendering
                && self.local_interactive_output()
                && self.unheard_handoff.is_none()
                && self.spec.is_some_and(|spec| self.pcm.len() >= prebuffer_samples(spec, self.current_source.as_deref(), false));
            let wait = if refill { Duration::ZERO } else { remaining };
            crossbeam_channel::select! {
                recv(queued.receiver) -> result => return result.map_err(|_| "The native audio preloader stopped unexpectedly".to_owned())?,
                recv(self.command_rx) -> command => match command {
                    Ok(WorkerCommand::Play { reply }) => {
                        // Repeating Play keeps the same preparation. Restarting
                        // it would waste the in-flight request and its buffer.
                        self.desired_playing = true;
                        let _ = reply.send(Ok(()));
                    }
                    // A synced start for this load is kept for when it's ready.
                    Ok(command) if command.only_reads() || matches!(&command, WorkerCommand::Queue { .. } | WorkerCommand::SetVolume { .. } | WorkerCommand::Sync(SyncCommand::Start { .. })) => {
                        self.handle_command(command);
                    }
                    Ok(command) => {
                        queued.cancelled.store(true, Ordering::Release);
                        self.pending_command = Some(command);
                        return Err(AUDIO_SUPERSEDED.into());
                    }
                    // Direct engine tests need no command producer.
                    Err(_) => return queued.wait_for_preparation(remaining),
                },
                default(wait) => {
                    if refill {
                        self.pump()?;
                        continue;
                    }
                    queued.cancelled.store(true, Ordering::Release);
                    return Err("Audio loading timed out. Check the streaming service connection or try another track.".into());
                }
            }
        }
    }

    fn prepare_load(
        &mut self,
        source: String,
        position_seconds: f64,
        speculative: Option<QueuedSource>,
        deadline: Instant,
        render_previous: bool,
    ) -> Result<PreparedSource, String> {
        if let Some(queued) = speculative {
            match self.await_preparation(&queued, deadline, render_previous) {
                Ok(prepared) => return Ok(prepared),
                Err(error) if queued.cancelled.load(Ordering::Acquire) || error == AUDIO_SUPERSEDED => return Err(error),
                Err(_) => {} // A failed speculative preparation can retry normally.
            }
        }
        let queued = QueuedSource::prepare_at(source, position_seconds, false)?;
        self.await_preparation(&queued, deadline, render_previous)
    }

    fn load(
        &mut self,
        source: String,
        next_source: Option<String>,
        position_seconds: f64,
        autoplay: bool,
    ) -> Result<(), String> {
        let preparation_deadline = Instant::now() + if decoder::is_live_source(&source) { Duration::from_secs(40) } else { AUDIO_PREPARE_TIMEOUT };
        let previous_spec = self.spec;
        let splice = autoplay
            && self.rendering
            && !is_network_source(&source)
            && self.local_interactive_output();
        let mut prepared = if position_seconds == 0.0 {
            self.ready_next
                .take()
                .filter(|(ready_source, _)| ready_source == &source)
                .map(|(_, prepared)| prepared)
        } else {
            None
        };
        let mut speculative = if prepared.is_none() && position_seconds == 0.0 {
            self.next_source
                .take()
                .filter(|queued| queued.source == source)
        } else {
            None
        };
        // Reuse an in-flight hover preparation as well as completed queue audio.
        if prepared.is_none() && speculative.is_none() && position_seconds == 0.0 {
            speculative = self.warm_source.take().filter(|warm| warm.source == source);
        }
        self.warm_source = None;
        if splice && prepared.is_none() {
            prepared = Some(self.prepare_load(
                source.clone(), position_seconds, speculative.take(), preparation_deadline, true,
            )?);
        }
        self.output_retry = None;
        let mut previous_output = self.output.take();
        if !splice && let Some(output) = previous_output.as_mut() {
            output.reset()?;
        }
        self.resync = ResyncDelay::default();
        self.decoder = None;
        self.spec = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        self.desired_playing = autoplay;
        self.decoder_ended = false;
        self.next_source = None;
        self.deferred_next_source = next_source.clone();
        self.ready_next = None;
        self.position_base = position_seconds;
        self.rendered_frames = 0;
        self.current_source = Some(source.clone());
        self.unheard_handoff = None;
        self.rendering = false;
        if !autoplay {
            // Restoring a paused session needs only its source and position. Providers and
            // files may not be available yet; decoding starts when the listener presses Play.
            drop(previous_output);
            self.defer_stream(position_seconds);
            update_status(&self.status, |status| {
                *status = PlaybackStatus {
                    current_source: Some(source),
                    current_time: position_seconds,
                    underruns: status.underruns,
                    ..PlaybackStatus::default()
                };
            });
            return Ok(());
        }
        self.set_buffering(Some(source.clone()), position_seconds, 0.0);

        let prepared = match prepared {
            Some(prepared) => prepared,
            None => self.prepare_load(source.clone(), position_seconds, speculative, preparation_deadline, false)?,
        };
        let spec = prepared.decoder.spec();
        let duration = prepared.decoder.duration_seconds();
        let audio_quality = self.install_prepared(prepared)?;
        // Prioritize the selected song's initial download over preloading the next.
        self.next_source = self.deferred_next_source.take().map(QueuedSource::prepare).transpose()?;
        if autoplay && previous_spec == Some(spec) {
            self.output = previous_output.take();
            if splice {
                self.finish_local_splice()?;
            }
            // A splice keeps the stream running; anything else stopped it.
            if self.output.is_some() && !self.rendering {
                self.await_resync(spec);
            }
        }
        // Release incompatible output formats before opening the replacement.
        drop(previous_output);
        if autoplay && self.output.is_none() {
            self.open_output(spec)?;
        }

        update_status(&self.status, |status| {
            status.current_source = Some(source);
            status.current_time = position_seconds;
            status.audio_quality = Some(audio_quality);
            status.duration = duration;
            status.is_playing = false;
            status.buffering = autoplay;
            status.ended = false;
            status.error = None;
        });
        Ok(())
    }

    fn queue(
        &mut self,
        source: Option<String>,
        expected_source: Option<String>,
    ) -> Result<(), String> {
        // A delayed preload must not requeue audio after the worker has advanced.
        if expected_source
            .as_ref()
            .is_some_and(|expected| self.current_source.as_ref() != Some(expected))
        {
            return Ok(());
        }
        if self.spec.is_none() {
            self.deferred_next_source = source;
            self.next_source = None;
            self.ready_next = None;
            return Ok(());
        }
        let Some(source) = source else {
            self.next_source = None;
            self.ready_next = None;
            return Ok(());
        };
        let is_already_queued = self
            .next_source
            .as_ref()
            .is_some_and(|queued| queued.source == source)
            || self
                .ready_next
                .as_ref()
                .is_some_and(|(queued, _)| queued == &source);
        if !is_already_queued {
            self.next_source = Some(QueuedSource::prepare(source)?);
            self.ready_next = None;
        }
        Ok(())
    }

    fn play(&mut self) -> Result<(), String> {
        let source = self
            .current_source
            .clone()
            .ok_or_else(|| "No native audio track is loaded".to_owned())?;
        if self.decoder.is_none() && !self.decoder_ended {
            let position_seconds = lock_status(&self.status).current_time;
            let next_source = self.deferred_next_source.clone()
                .or_else(|| self.next_source.as_ref().map(|next| next.source.clone()))
                .or_else(|| self.ready_next.as_ref().map(|(source, _)| source.clone()));
            return self.load(source, next_source, position_seconds, true);
        }
        if self.output.is_none() {
            let spec = self
                .spec
                .ok_or_else(|| "No native audio track is loaded".to_owned())?;
            self.open_output(spec)?;
        }
        self.desired_playing = true;
        update_status(&self.status, |status| {
            status.buffering = !status.is_playing;
            status.ended = false;
            status.error = None;
        });
        Ok(())
    }

    fn pause(&mut self) -> Result<(), String> {
        self.desired_playing = false;
        // A synced group starts again together, from a new start.
        if self.sync.take().is_some() {
            self.publish_sync();
        }
        // Pausing gives up waiting for a busy exclusive device; playing again starts afresh.
        self.output_retry = None;
        if let Some(output) = self.output.as_mut() {
            output.pause()?;
        }
        self.resync.pause();
        self.rendering = false;
        if cfg!(target_os = "linux") && self.exclusive_mode {
            // Give the desktop its card back on Pause, keeping decoded samples
            // and the audible position for the next Play.
            self.release_paused_output()?;
        }
        update_status(&self.status, |status| {
            status.is_playing = false;
            status.buffering = false;
        });
        Ok(())
    }

    fn seek(&mut self, position_seconds: f64) -> Result<(), String> {
        // A seek moves within the song now loaded, so a handoff still being heard is done.
        if let Some(handoff) = self.unheard_handoff.take() {
            publish_handoff(&self.status, self.event_app.as_ref().filter(|_| self.persist), handoff, self.sync.as_ref().and_then(|sync| sync.anchor));
            self.publish_sync();
        }
        // Held for a synced start: the seek prepares to play from there.
        if self.sync.as_ref().is_some_and(|sync| sync.anchor.is_none()) && self.current_source.is_some() {
            self.desired_playing = true;
        }
        if self.current_source.is_some() && !self.desired_playing && self.output.is_none() {
            self.defer_stream(position_seconds);
            update_status(&self.status, |status| {
                status.current_time = position_seconds;
                status.is_playing = false;
                status.buffering = false;
                status.ended = false;
            });
            return Ok(());
        }
        if self.spec.is_none() && let Some(source) = self.current_source.clone() {
            return self.load(source, self.deferred_next_source.clone(), position_seconds, self.desired_playing);
        }
        let spec = self
            .spec
            .ok_or_else(|| "No native audio track is loaded".to_owned())?;
        let splice = self.rendering && self.desired_playing && self.local_interactive_output();
        let source = self
            .current_source
            .clone()
            .ok_or_else(|| "No native audio track is loaded".to_owned())?;
        let prepared = if splice {
            let queued = QueuedSource::prepare_at(source.clone(), position_seconds, false)?;
            Some(self.await_preparation(&queued, Instant::now() + AUDIO_PREPARE_TIMEOUT, true)?)
        } else {
            None
        };
        if !splice && let Some(output) = self.output.as_mut() {
            output.reset()?;
        }
        if self.resync.is_active() {
            // Seeking during startup discards queued silence; restart that
            // pending lock-in period. Ordinary seeks do not add any delay.
            self.resync = ResyncDelay::new(self.audio_settings.selected().resync_delay_ms, spec);
        }
        self.rendering = false;
        self.position_base = position_seconds;
        self.rendered_frames = 0;
        self.decoder = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        let duration = lock_status(&self.status).duration;
        self.set_buffering(Some(source.clone()), position_seconds, duration);
        if !self.desired_playing {
            update_status(&self.status, |status| status.buffering = false);
        }
        let prepared = match prepared {
            Some(prepared) => prepared,
            None => {
                let timeout = if decoder::is_live_source(&source) { Duration::from_secs(40) } else { AUDIO_PREPARE_TIMEOUT };
                let queued = QueuedSource::prepare_at(source, position_seconds, false)?;
                self.await_preparation(&queued, Instant::now() + timeout, false)?
            }
        };
        let next_spec = prepared.decoder.spec();
        let audio_quality = self.install_prepared(prepared)?;
        if next_spec != spec {
            self.output = None;
            self.output_retry = None;
        } else if splice {
            self.finish_local_splice()?;
        }
        // A device still being waited for keeps its retries; seeking does not restart them.
        if self.desired_playing && self.output.is_none() && self.output_retry.is_none() {
            self.open_output(next_spec)?;
        }
        update_status(&self.status, |status| {
            status.current_time = position_seconds;
            status.audio_quality = Some(audio_quality);
            status.is_playing = false;
            status.buffering = self.desired_playing;
            status.ended = false;
            status.error = None;
        });
        Ok(())
    }

    fn pump(&mut self) -> Result<(), String> {
        let spec = self
            .spec
            .ok_or_else(|| "The native audio format is unavailable".to_owned())?;
        let prebuffer = prebuffer_samples(spec, self.current_source.as_deref(), false);
        self.drain_decoder()?;
        update_status(&self.status, |status| {
            status.decoded_buffer_seconds = self.pcm.len() as f64 / spec.channels as f64 / f64::from(spec.sample_rate);
        });
        // The song keeps buffering while an exclusive device is waited for.
        if self.retry_output()? {
            return Ok(());
        }
        let selected = self.selected_device_id.as_deref();
        if self.output.as_mut().is_some_and(|output| output.configuration_changed(selected)) {
            self.take_back_queued()?;
            self.output = None;
            // The decoder and its DSP keep their source-rate timeline. The
            // replacement output negotiates its own clock and resampler.
            if self.open_output(spec).is_err() {
                // The host can take a moment to settle on a new default after one is unplugged.
                self.output_retry = Some(OutputRetry {
                    spec,
                    attempts: 1,
                    next_attempt: Instant::now() + EXCLUSIVE_OPEN_RETRY_DELAY,
                });
            }
            update_status(&self.status, |status| {
                status.is_playing = false;
                status.buffering = true;
            });
            return Ok(());
        }
        let interactive = self.local_interactive();
        if let Some(output) = self.output.as_mut() {
            output.set_interactive_buffering(interactive);
        }

        if !self.rendering && self.pcm.len() < prebuffer && !self.decoder_ended {
            update_status(&self.status, |status| {
                status.is_playing = false;
                status.buffering = true;
            });
            thread::sleep(Duration::from_millis(1));
            return Ok(());
        }

        // In a synced group the group's start, not this device's own resync delay, decides when
        // the first sample goes out; the start already leaves the longest delay in the group.
        if let Some(sync) = self.sync.as_ref() {
            match sync.anchor {
                None => return self.hold_for_start(spec),
                Some(anchor) if !sync.aligned || !self.rendering => {
                    if self.align_to(anchor, spec)? {
                        return Ok(());
                    }
                }
                Some(_) => {}
            }
        } else if self.resync.is_active() {
            let output = self
                .output
                .as_mut()
                .ok_or_else(|| "The native audio output is unavailable".to_owned())?;
            output.set_gain(self.gain.amplitude())?;
            if !self.rendering {
                output.start()?;
                self.rendering = true;
            }
            if self.resync.pump(output)? {
                update_status(&self.status, |status| {
                    status.is_playing = false;
                    status.buffering = true;
                });
                // The song buffer, playhead and DSP are untouched; the worker
                // can still handle pause/skip commands between silence writes.
                thread::sleep(Duration::from_millis(1));
                return Ok(());
            }
        }

        if self.rendering && self.pcm.is_empty() && !self.decoder_ended {
            let output = self
                .output
                .as_mut()
                .ok_or_else(|| "The native audio output is unavailable".to_owned())?;
            if output.playable_frames()? > 0 {
                let queued_frames = output.queued_frames()? as u64;
                let audible_frames = self.rendered_frames.saturating_sub(queued_frames);
                let current_time =
                    self.position_base + audible_frames as f64 / f64::from(spec.sample_rate);
                let heard = (current_time - self.hearing_latency().as_secs_f64()).max(0.0);
                update_status(&self.status, |status| status.current_time = heard);
                thread::sleep(Duration::from_millis(1));
                return Ok(());
            }

            output.pause()?;
            self.rendering = false;
            update_status(&self.status, |status| {
                status.is_playing = false;
                status.buffering = true;
                status.underruns += 1;
            });
            return Ok(());
        }

        if self.pcm.is_empty() && self.decoder_ended {
            self.poll_next_source();
            if let Some(queued) = self.next_source.as_ref() {
                // The next song is no longer speculative. It needs the startup
                // buffer now, not six seconds of background preloading.
                queued.foreground.store(true, Ordering::Release);
                self.end_preload_started_at.get_or_insert_with(Instant::now);
            }
            if let Some((_, prepared)) = self.ready_next.as_ref()
                && self.spec == Some(prepared.decoder.spec())
                && self.output.as_ref().is_some_and(AudioOutput::can_join_source)
            {
                let (source, prepared) = self.ready_next.take().expect("ready source disappeared");
                return self.advance(source, prepared);
            }

            if self.tail_frames_remaining > 0 {
                let frames = self.tail_frames_remaining.min(dsp::BLOCK_FRAMES);
                self.pcm.resize(frames * spec.channels, 0.0);
                self.tail_frames_remaining -= frames;
                self.draining_dsp_tail = true;
                return Ok(());
            }
            if let Some(output) = self.output.as_mut() {
                // Resume an existing paused buffer so its final frames can
                // drain. Do not repeatedly start an empty stream while waiting
                // for a network preload.
                if !self.rendering && output.queued_frames()? > 0 {
                    output.start()?;
                    self.rendering = true;
                }
                if !output.is_drained()? {
                    let now = Instant::now();
                    let deadline = match self.output_drain_deadline {
                        Some(deadline) => deadline,
                        None => {
                            let queued = output.queued_frames()?;
                            let queued_time = Duration::from_secs_f64(
                                queued as f64 / f64::from(spec.sample_rate),
                            );
                            let deadline =
                                now + queued_time.min(MAX_OUTPUT_DRAIN_WAIT) + OUTPUT_DRAIN_GRACE;
                            self.output_drain_deadline = Some(deadline);
                            deadline
                        }
                    };
                    if now < deadline {
                        thread::sleep(Duration::from_millis(1));
                        return Ok(());
                    }
                    // A driver that never reports an empty buffer must not trap the
                    // queue at EOF. Release the stuck stream and open a fresh one.
                    output.reset()?;
                    self.output = None;
                    self.rendering = false;
                }
            }
            self.output_drain_deadline = None;
            if let Some((source, prepared)) = self.ready_next.take() {
                return self.advance(source, prepared);
            }
            if self.next_source.is_some()
                && self
                    .end_preload_started_at
                    .is_some_and(|started| started.elapsed() < END_PRELOAD_TIMEOUT)
            {
                if let Some(output) = self.output.as_mut() {
                    output.pause()?;
                }
                self.rendering = false;
                update_status(&self.status, |status| {
                    status.is_playing = false;
                    status.buffering = true;
                });
                thread::sleep(Duration::from_millis(1));
                return Ok(());
            }
            // Cancel a stalled speculative load and publish a normal ended
            // event. The queue can retry the next track through foreground load.
            self.next_source = None;
            self.end_preload_started_at = None;
            if let Some(mut output) = self.output.take() {
                output.pause()?;
                output.hand_back();
            }
            self.rendering = false;
            self.desired_playing = false;
            update_status(&self.status, |status| {
                status.current_time = status.duration;
                status.is_playing = false;
                status.buffering = false;
                status.ended = true;
            });
            return Ok(());
        }

        let output = self
            .output
            .as_mut()
            .ok_or_else(|| "The native audio output is unavailable".to_owned())?;
        output.set_gain(self.gain.amplitude())?;
        if !self.rendering {
            output.start()?;
            self.rendering = true;
        }
        update_status(&self.status, |status| {
            status.is_playing = true;
            status.buffering = false;
        });

        // Keeping step with the group: a frame dropped or doubled here and there, only where no
        // processed block is part written.
        if self.gain_buffer_offset >= self.gain_buffer.len()
            && let Some(sync) = self.sync.as_mut()
            && sync.pending != 0
        {
            let applied = sync::adjust_frames(&mut self.pcm, spec.channels, sync.pending, GAIN_BLOCK_FRAMES);
            sync.pending -= applied;
            self.position_base += applied as f64 / f64::from(spec.sample_rate);
        }

        if !self.pcm.is_empty() {
            let using_gain_buffer = self.dsp.as_ref().is_some_and(DspEngine::active)
                || !self.normalization.is_unity()
                || (!cfg!(target_os = "macos") && !self.gain.is_unity())
                || (spec.requantize && output.quantization_bits().is_some())
                || self.gain_buffer_offset < self.gain_buffer.len();
            let frames = if !using_gain_buffer {
                let (first, second) = self.pcm.as_slices();
                output.write(first, second)?
            } else {
                if self.gain_buffer_offset >= self.gain_buffer.len() {
                    self.gain_buffer_offset = 0;
                    let sample_limit = self
                        .pcm
                        .len()
                        .min(GAIN_BLOCK_FRAMES.saturating_mul(spec.channels));
                    self.gain_buffer.clear();
                    self.gain_buffer
                        .extend(self.pcm.iter().take(sample_limit).copied());
                    // Before DSP, so a preset's headroom covers a normalized song like any other.
                    self.normalization
                        .process_in_place(&mut self.gain_buffer, spec.channels);
                    if let Some(dsp) = self.dsp.as_mut() {
                        dsp.process(&mut self.gain_buffer)?;
                        if !self.draining_dsp_tail {
                            self.tail_frames_remaining = dsp.tail_frames();
                        }
                    }
                    if !cfg!(target_os = "macos") {
                        self.gain
                            .process_in_place(&mut self.gain_buffer, spec.channels);
                    }
                    if let Some(bits) = output.quantization_bits() {
                        self.dither.quantize(&mut self.gain_buffer, bits);
                    }
                }
                output.write(&self.gain_buffer[self.gain_buffer_offset..], &[])?
            };
            if frames > 0 {
                let consumed_samples = frames * spec.channels;
                self.output_history.extend(self.pcm.iter().take(consumed_samples).copied());
                self.pcm.drain(..consumed_samples);
                if using_gain_buffer {
                    self.gain_buffer_offset += consumed_samples;
                    if self.gain_buffer_offset >= self.gain_buffer.len() {
                        self.gain_buffer.clear();
                        self.gain_buffer_offset = 0;
                        self.draining_dsp_tail = false;
                    }
                }
                self.rendered_frames = self.rendered_frames.saturating_add(frames as u64);
                self.fresh_output = false;
                // A synced start waited this out its own way; it must not interrupt the song later.
                self.resync = ResyncDelay::default();
                if let Some(sync) = self.sync.as_mut().filter(|sync| sync.aligned) {
                    sync.pending += sync.trim.frames(frames);
                }
            }
            let queued_frames = output.queued_frames()? as u64;
            if frames > 0 {
                let queued_samples = (queued_frames as usize).saturating_mul(spec.channels);
                if self.output_history.len() > queued_samples {
                    self.output_history.drain(..self.output_history.len() - queued_samples);
                }
            }
            // Also while the device buffer is full and nothing was written: the device keeps
            // playing, and a position held until the next block lags by up to a block.
            let audible_frames = self.rendered_frames.saturating_sub(queued_frames);
            let current_time =
                self.position_base + audible_frames as f64 / f64::from(spec.sample_rate);
            // In a synced group: how far this output is from the group, once the silence
            // ahead of its first sample has played out.
            let mut realign = false;
            let mut sync_error_ms = None;
            if let Some(sync) = self.sync.as_mut().filter(|sync| sync.aligned)
                && let Some(anchor) = sync.anchor
                && self.rendered_frames > queued_frames
            {
                let added_latency = Duration::from_millis(u64::from(self.audio_settings.selected().latency_ms)) + reroute::delay();
                reroute::wanted();
                let heard = match output.heard_in() {
                    Some(heard_in) => self.position_base + self.rendered_frames as f64 / f64::from(spec.sample_rate) - (heard_in + added_latency).as_secs_f64(),
                    None => current_time - (self.device_latency + added_latency).as_secs_f64(),
                };
                let now = Instant::now();
                let error = heard - anchor.position_at(now);
                sync.trim.observe(error, now);
                realign = error.abs() > sync::REALIGN_ABOVE;
                sync_error_ms = sync.trim.error().map(|error| error * 1000.0);
            }
            // After a gapless handoff the previous song's queued frames play first; it stays the
            // song shown, counting up to its end, until the next one is heard.
            let previous_time = match self.unheard_handoff.as_ref() {
                Some(handoff) if queued_frames > self.rendered_frames => Some((handoff.previous_end
                    - (queued_frames - self.rendered_frames) as f64 / f64::from(spec.sample_rate)).max(0.0)),
                _ => None,
            };
            if previous_time.is_none() && let Some(handoff) = self.unheard_handoff.take() {
                publish_handoff(&self.status, self.event_app.as_ref().filter(|_| self.persist), handoff, self.sync.as_ref().and_then(|sync| sync.anchor));
                self.publish_sync();
            }
            // What's heard, not what left the queue: Bluetooth headphones play a few hundred
            // milliseconds later, and lyrics here and on other devices follow this position.
            let heard = (current_time - self.hearing_latency().as_secs_f64()).max(0.0);
            update_status(&self.status, |status| {
                status.current_time = previous_time.unwrap_or(heard);
                if sync_error_ms.is_some() {
                    status.sync_error_ms = sync_error_ms;
                }
            });
            if realign {
                // Too far out to trim (a stall): placed on the group's timeline again.
                self.take_back_queued()?;
                if let Some(sync) = self.sync.as_mut() {
                    sync.aligned = false;
                }
                return Ok(());
            }
        }

        self.drain_decoder()?;
        Ok(())
    }

    fn drain_decoder(&mut self) -> Result<(), String> {
        let network_source = self
            .current_source
            .as_deref()
            .is_some_and(is_network_source);
        while self.pcm.len()
            < self
                .spec
                .map_or(0, |spec| max_buffer_samples(spec, network_source))
            && !self.decoder_ended
        {
            let message = match self.decoder.as_ref() {
                Some(decoder) => decoder.receiver.try_recv(),
                None => return Ok(()),
            };
            match message {
                Ok(DecodeMessage::Samples(mut samples)) => {
                    self.pcm.extend(samples.iter().copied());
                    samples.clear();
                    if let Some(decoder) = self.decoder.as_ref() {
                        let _ = decoder.pool_tx.try_send(samples);
                    }
                }
                Ok(DecodeMessage::End) => {
                    self.decoder_ended = true;
                    self.decoder = None;
                }
                Ok(DecodeMessage::Error(error)) => {
                    self.decoder = None;
                    return Err(error);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.decoder = None;
                    return Err("The native audio decoder stopped unexpectedly".to_owned());
                }
            }
        }
        Ok(())
    }

    fn poll_next_source(&mut self) {
        let Some(queued) = self.next_source.as_ref() else {
            return;
        };
        match queued.receiver.try_recv() {
            Ok(Ok(prepared)) => {
                let queued = self.next_source.take().expect("queued source disappeared");
                self.ready_next = Some((queued.source.clone(), prepared));
            }
            Ok(Err(error)) => {
                self.next_source = None;
                // Let normal queue advancement retry this track in the foreground.
                // Speculative failure must not turn the current song into an error.
                eprintln!("Could not preload the next track: {error}");
            }
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => {
                self.next_source = None;
                eprintln!("The native audio preloader stopped unexpectedly");
            }
        }
    }

    /// The handoff a song's end makes into the prepared next one, made now: what's still buffered
    /// of this song is dropped, and the output starts again on the next.
    fn skip_to_next(&mut self) -> Result<bool, String> {
        self.poll_next_source();
        if self.ready_next.is_none() {
            return Ok(false);
        }
        let (source, prepared) = self.ready_next.take().expect("ready source disappeared");
        // A skip made here alone leaves any synced group.
        if self.sync.take().is_some() {
            self.publish_sync();
        }
        if let Some(output) = self.output.as_mut() {
            output.reset()?;
        }
        self.rendering = false;
        if let Some(spec) = self.spec {
            self.await_resync(spec);
        }
        self.decoder = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        self.advance(source, prepared)?;
        Ok(true)
    }

    fn advance(&mut self, source: String, prepared: PreparedSource) -> Result<(), String> {
        let next_spec = prepared.decoder.spec();
        let duration = prepared.decoder.duration_seconds();
        let format_changed = self.spec != Some(next_spec)
            || self.output.as_ref().is_some_and(|output| !output.can_join_source());
        // A synced group moves on together. The song that ended went out to its last frame, so
        // the next one's start follows straight on in the group's timeline, or, where the device
        // must change format, a fixed margin later on every output alike.
        if let Some(rate) = self.spec.map(|spec| f64::from(spec.sample_rate))
            && let Some(sync) = self.sync.as_mut()
            && let Some(anchor) = sync.anchor
        {
            let ended_at = self.position_base + self.rendered_frames as f64 / rate;
            let delay = if format_changed { anchor.group_resync.max(sync::REOPEN_MARGIN) } else { Duration::ZERO };
            sync.anchor = Some(anchor.carried_over(ended_at, delay));
            if format_changed || self.output.is_none() {
                sync.aligned = false;
            }
        }
        if format_changed || self.output.is_none() {
            if let Some(output) = self.output.as_mut() {
                output.reset()?;
            }
            // Release the previous exclusive handle before opening a new format.
            self.output = None;
            self.open_output(next_spec)?;
        }

        // What the device still has to play of the song that ended, unless the output was reset.
        let previous_end = self.spec.map_or(0.0, |spec| self.position_base + self.rendered_frames as f64 / f64::from(spec.sample_rate));
        let previous_queued = match self.output.as_mut() {
            Some(output) if !format_changed => output.queued_frames()?,
            _ => 0,
        };
        let audio_quality = self.install_prepared(prepared)?;
        self.current_source = Some(source.clone());
        self.position_base = 0.0;
        self.rendered_frames = 0;
        self.unheard_handoff = None;
        let event_source = source.clone();
        // A gapless handoff leaves the device running. Publishing a paused
        // snapshot here makes the new track appear stopped even though audio
        // is still queued. A reopened stream is buffering, not user-paused,
        // even when its configured resync delay is zero.
        let is_playing = self.desired_playing && self.rendering && !self.resync.is_active();
        if previous_queued > 0 {
            // Still playing the previous song's last frames: the new one waits until it's heard.
            update_status(&self.status, |status| {
                status.is_playing = is_playing;
                status.buffering = self.desired_playing && !is_playing;
            });
            // The timeline carried over to it is published with it, once heard: paired with the
            // song still playing, it would send outputs following this one to the wrong song.
            self.unheard_handoff = Some(UnheardHandoff { source, audio_quality, duration, previous_end });
            return Ok(());
        }
        let anchor = self.sync.as_ref().and_then(|sync| sync.anchor);
        update_status(&self.status, |status| {
            status.current_source = Some(source);
            // With its song, in one update (`publish_handoff`).
            status.sync_anchor = anchor;
            status.current_time = 0.0;
            status.audio_quality = Some(audio_quality);
            status.duration = duration;
            status.is_playing = is_playing;
            status.buffering = self.desired_playing && !is_playing;
            status.ended = false;
            status.error = None;
        });
        self.publish_sync();
        if let Some(app) = self.event_app.as_ref().filter(|_| self.persist) {
            let _ = app.emit(SOURCE_CHANGED_EVENT, event_source);
        }
        Ok(())
    }

    fn install_prepared(&mut self, prepared: PreparedSource) -> Result<AudioQuality, String> {
        let PreparedSource {
            decoder,
            mut pcm,
            decoder_ended,
            max_buffer_samples,
        } = prepared;
        let spec = decoder.spec();
        let mut audio_quality = decoder.audio_quality();
        // Each song starts at its own level. Installing happens only once the previous song's
        // samples have all left the gain buffer, so the change lands exactly between them.
        self.loudness = decoder.loudness();
        self.normalization.set(self.loudness.amplitude(
            self.audio_settings.normalization,
            self.audio_settings.normalization_target_lufs,
        ));
        audio_quality.normalization_gain_db = self.normalization_gain_db();
        pcm.reserve(max_buffer_samples.saturating_sub(pcm.len()));
        let stream = (!decoder_ended)
            .then(|| DecoderStream::start(decoder))
            .transpose()?;
        if self.spec != Some(spec) || self.dsp.is_none() {
            self.dsp = Some(DspEngine::build(
                self.audio_settings.preset(),
                spec.sample_rate,
                spec.channels,
                &self.audio_directory()?,
            )?);
        }
        self.pcm = pcm;
        self.decoder = stream;
        self.spec = Some(spec);
        self.decoder_ended = decoder_ended;
        self.end_preload_started_at = None;
        self.output_drain_deadline = None;
        Ok(audio_quality)
    }

    fn set_buffering(&self, source: Option<String>, current_time: f64, duration: f64) {
        update_status(&self.status, |status| {
            if status.current_source != source {
                status.audio_quality = None;
            }
            status.current_source = source;
            status.current_time = current_time;
            status.duration = duration;
            status.is_playing = false;
            status.buffering = true;
            status.decoded_buffer_seconds = 0.0;
            status.ended = false;
            status.error = None;
        });
    }

    fn release_paused_output(&mut self) -> Result<(), String> {
        if self.desired_playing || self.output.is_none() {
            return Ok(());
        }
        if self.spec.is_none() {
            return Err("The native audio format is unavailable".to_owned());
        }
        // Give up the device without re-downloading or seeking the song. Samples
        // still queued in its ring return ahead of the decoder's existing PCM.
        self.take_back_queued()?;
        if let Some(output) = self.output.take() {
            output.hand_back();
        }
        update_status(&self.status, |status| {
            status.is_playing = false;
            status.buffering = false;
        });
        Ok(())
    }

    /// Keep the song and audible position without retaining a decoder or a device format.
    fn defer_stream(&mut self, position_seconds: f64) {
        update_status(&self.status, |status| status.decoded_buffer_seconds = 0.0);
        self.decoder = None;
        self.spec = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        self.dsp = None;
        self.decoder_ended = false;
        self.rendering = false;
        self.resync = ResyncDelay::default();
        self.position_base = position_seconds;
        self.rendered_frames = 0;
    }

    fn fail(&mut self, error: String) {
        self.desired_playing = false;
        self.output_retry = None;
        if self.sync.take().is_some() {
            self.publish_sync();
        }
        if let Some(mut output) = self.output.take() {
            let _ = output.pause();
            output.hand_back();
        }
        self.decoder = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        self.decoder_ended = false;
        self.rendering = false;
        update_status(&self.status, |status| {
            status.is_playing = false;
            status.buffering = false;
            status.decoded_buffer_seconds = 0.0;
            status.error = Some(error);
        });
    }

    fn recover_stream(&mut self, original_error: String) -> Result<(), String> {
        let source = self
            .current_source
            .clone()
            .filter(|source| is_network_source(source))
            .filter(|source| !decoder::is_live_source(source))
            .filter(|_| is_retryable_stream_error(&original_error))
            .ok_or(original_error.clone())?;
        let status = lock_status(&self.status).clone();
        let position_seconds = status.current_time;

        if let Some(output) = self.output.as_mut() {
            let _ = output.reset();
        }
        if self.resync.is_active() {
            if let Some(spec) = self.spec {
                self.resync =
                    ResyncDelay::new(self.audio_settings.selected().resync_delay_ms, spec);
            }
        }
        self.rendering = false;
        self.decoder = None;
        self.pcm.clear();
        self.reset_gain_buffer();
        self.decoder_ended = false;
        self.set_buffering(Some(source.clone()), position_seconds, status.duration);

        let mut recovery_error = original_error.clone();
        for attempt in 0..STREAM_RECOVERY_ATTEMPTS {
            if attempt > 0 {
                thread::sleep(Duration::from_millis(250 * attempt as u64));
            }
            let queued = QueuedSource::prepare_at(source.clone(), position_seconds, false)?;
            match self.await_preparation(&queued, Instant::now() + AUDIO_PREPARE_TIMEOUT, false) {
                Ok(prepared) => {
                    let spec = prepared.decoder.spec();
                    let duration = prepared.decoder.duration_seconds();
                    if self.spec != Some(spec) {
                        self.output = None;
                    }
                    let audio_quality = self.install_prepared(prepared)?;
                    if self.output.is_none() {
                        self.open_output(spec)?;
                    }
                    self.position_base = position_seconds;
                    self.rendered_frames = 0;
                    update_status(&self.status, |status| {
                        status.current_time = position_seconds;
                        status.audio_quality = Some(audio_quality);
                        status.duration = duration;
                        status.is_playing = false;
                        status.buffering = true;
                        status.ended = false;
                        status.error = None;
                    });
                    return Ok(());
                }
                Err(error) if error == AUDIO_SUPERSEDED => return Ok(()),
                Err(error) => recovery_error = error,
            }
        }
        Err(format!(
            "{original_error}. Automatic stream recovery also failed: {recovery_error}"
        ))
    }

    fn reset_gain_buffer(&mut self) {
        self.output_history.clear();
        self.end_preload_started_at = None;
        self.output_drain_deadline = None;
        self.gain_buffer.clear();
        self.gain_buffer_offset = 0;
        self.gain.settle();
        self.normalization.settle();
        self.tail_frames_remaining = 0;
        self.draining_dsp_tail = false;
        if let Some(dsp) = self.dsp.as_mut() {
            dsp.reset();
        }
    }
}

fn preset_alters_signal(settings: &AudioSettings) -> bool {
    settings.preset().is_some_and(DspPreset::alters_signal)
}

/// Whether samples may be changed on their way to the device, by DSP or normalization.
fn signal_processed(settings: &AudioSettings) -> bool {
    preset_alters_signal(settings) || settings.normalization != NormalizationMode::Off
}

fn prepare_source_with_control(
    source: String,
    position_seconds: f64,
    preload: bool,
    foreground: Option<&AtomicBool>,
    cancelled: Option<&AtomicBool>,
) -> Result<PreparedSource, String> {
    let is_cancelled = || cancelled.is_some_and(|flag| flag.load(Ordering::Acquire));
    if is_cancelled() {
        return Err("Audio preparation cancelled".to_owned());
    }
    let network_source = is_network_source(&source);
    let preload = preload && !decoder::is_live_source(&source);
    let mut decoder = DecodedSource::open_at(source, position_seconds)?;
    let spec = decoder.spec();
    let max_buffer_samples = max_buffer_samples(spec, network_source);
    let mut pcm = VecDeque::with_capacity(max_buffer_samples);
    let mut decoder_ended = false;
    while !decoder_ended {
        if is_cancelled() {
            return Err("Audio preparation cancelled".to_owned());
        }
        let speculative = preload && !foreground.is_some_and(|flag| flag.load(Ordering::Acquire));
        if pcm.len() >= prebuffer_samples_for_kind(spec, network_source, speculative) {
            break;
        }
        match decoder.decode_next()? {
            Some(samples) => pcm.extend(samples.iter().copied()),
            None => decoder_ended = true,
        }
    }
    Ok(PreparedSource {
        decoder,
        pcm,
        decoder_ended,
        max_buffer_samples,
    })
}

fn prebuffer_samples(spec: StreamSpec, source: Option<&str>, preload: bool) -> usize {
    prebuffer_samples_for_kind(spec, source.is_some_and(is_network_source), preload)
}

fn prebuffer_samples_for_kind(spec: StreamSpec, network_source: bool, preload: bool) -> usize {
    let milliseconds = if network_source {
        if preload {
            NETWORK_PRELOAD_MILLISECONDS
        } else {
            NETWORK_PREBUFFER_MILLISECONDS
        }
    } else {
        LOCAL_PREBUFFER_MILLISECONDS
    };
    spec.sample_rate as usize * spec.channels * milliseconds / 1_000
}

fn max_buffer_samples(spec: StreamSpec, network_source: bool) -> usize {
    let milliseconds = if network_source {
        NETWORK_MAX_BUFFER_MILLISECONDS
    } else {
        LOCAL_MAX_BUFFER_MILLISECONDS
    };
    spec.sample_rate as usize * spec.channels * milliseconds / 1_000
}

fn is_network_source(source: &str) -> bool {
    source.starts_with("http://") || source.starts_with("https://")
}

fn is_retryable_stream_error(error: &str) -> bool {
    error.starts_with("Could not read ") || error == "The native audio decoder stopped unexpectedly"
}

fn update_status(status: &Arc<Mutex<PlaybackStatus>>, update: impl FnOnce(&mut PlaybackStatus)) {
    update(&mut lock_status(status));
}

fn lock_status(status: &Arc<Mutex<PlaybackStatus>>) -> std::sync::MutexGuard<'_, PlaybackStatus> {
    status
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod cross_network_tests {
    use super::*;

    /// Opt-in hardware test using an isolated, explicitly paired desktop profile.
    #[test]
    #[ignore = "requires AMBRA_P2P_TEST_DESKTOP_DATA and AMBRA_P2P_TEST_AUDIO_ID on a real network"]
    fn paired_desktop_streams_audio_through_native_output() {
        let _ = tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into())).with_ansi(false).try_init();
        let directory = std::env::var_os("AMBRA_P2P_TEST_DESKTOP_DATA").expect("isolated desktop data directory");
        let file = std::env::var("AMBRA_P2P_TEST_AUDIO_ID").expect("uploaded WAV content ID");
        assert!(file.ends_with(".wav") && file.len() == 68 && file[..64].bytes().all(|c| c.is_ascii_hexdigit()));
        let link = crate::server_link::ServerLink::start(directory.into()).unwrap();
        let source = format!("{}/api/music/local/files/{file}", link.connection().base_url);
        let (command_tx, command_rx) = unbounded();
        let status = Arc::new(Mutex::new(PlaybackStatus::default()));
        let worker_status = status.clone();
        let worker = thread::spawn(move || PlaybackWorker::new(command_rx, worker_status, None).run());
        let player = NativeAudioPlayer { command_tx, status, worker: Mutex::new(Some(worker)) };
        request(&player.command_tx, |reply| WorkerCommand::Load { source, next_source: None, position_seconds: 0.0, autoplay: true, reply }).unwrap();
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            {
                let status = player.status.lock().unwrap();
                assert!(status.error.is_none(), "native audio error: {:?}", status.error);
                if status.current_time >= 3.0 {
                    let quality = status.audio_quality.as_ref().expect("decoded audio format");
                    assert_eq!(quality.sample_rate_hz, 44_100);
                    assert_eq!(quality.channels, 2);
                    println!("PASS desktop native output: position={:.3}s sample_rate={} channels={}", status.current_time, quality.sample_rate_hz, quality.channels);
                    break;
                }
            }
            assert!(Instant::now() < deadline, "desktop native output did not advance");
            thread::sleep(Duration::from_millis(100));
        }
        request(&player.command_tx, |reply| WorkerCommand::Pause { reply }).unwrap();
        drop(player);
        drop(link);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{path::PathBuf, sync::atomic::AtomicU64};

    struct TestOutput {
        device_id: Option<String>,
        channels: usize,
        frames_written: usize,
        released: Option<Sender<()>>,
        changed: bool,
    }

    impl Drop for TestOutput {
        fn drop(&mut self) {
            if let Some(released) = &self.released {
                let _ = released.send(());
            }
        }
    }

    impl AudioOutput for TestOutput {
        fn list_devices() -> Result<Vec<NativeAudioDevice>, String> {
            Ok(vec![NativeAudioDevice {
                id: "headphones".into(),
                name: "Headphones".into(),
                is_default: false,
            }])
        }

        fn open(spec: StreamSpec) -> Result<Self, String> {
            Self::open_device_with_mode(spec, None, false, false)
        }

        fn open_device_with_mode(
            spec: StreamSpec,
            device_id: Option<&str>,
            _exclusive_mode: bool,
            _processed: bool,
        ) -> Result<Self, String> {
            if device_id == Some("unplugged") {
                return Err("This output is disconnected".into());
            }
            Ok(Self {
                changed: false,
                device_id: device_id.map(str::to_owned),
                channels: spec.channels,
                frames_written: 0,
                released: None,
            })
        }

        fn start(&mut self) -> Result<(), String> { Ok(()) }
        fn pause(&mut self) -> Result<(), String> { Ok(()) }
        fn reset(&mut self) -> Result<(), String> { Ok(()) }
        fn configuration_changed(&mut self, _device_id: Option<&str>) -> bool { self.changed }
        fn sample_rate(&self) -> Option<u32> {
            Some(if self.device_id.is_some() { 44_100 } else { 48_000 })
        }
        fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String> {
            let frames = ((first.len() + second.len()) / self.channels).min(256);
            self.frames_written += frames;
            Ok(frames)
        }
        fn queued_frames(&mut self) -> Result<usize, String> { Ok(0) }
        fn is_drained(&mut self) -> Result<bool, String> { Ok(true) }
    }

    fn engine() -> PlaybackEngine<TestOutput> {
        let mut worker = PlaybackEngine::new(unbounded().1, Arc::default(), None);
        worker.audio_settings.discover(&TestOutput::list_devices().unwrap());
        for output in &mut worker.audio_settings.outputs {
            output.enabled = true;
        }
        worker
    }

    struct Song(PathBuf);
    impl Song {
        fn missing() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            Self(std::env::temp_dir().join(format!(
                "ambra-playback-{}-{}.wav", std::process::id(), ID.fetch_add(1, Ordering::Relaxed)
            )))
        }
        fn source(&self) -> String { self.0.to_str().unwrap().to_owned() }
        fn create(&self) {
            let mut writer = hound::WavWriter::create(&self.0, hound::WavSpec {
                channels: 2, sample_rate: 48_000, bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            }).unwrap();
            for _ in 0..96_000 { writer.write_sample(100_i16).unwrap(); }
            writer.finalize().unwrap();
        }
    }
    impl Drop for Song {
        fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); }
    }

    fn play(worker: &mut PlaybackEngine<TestOutput>) -> Result<(), String> {
        let (reply, result) = bounded(1);
        worker.handle_command(WorkerCommand::Play { reply });
        result.recv().unwrap()
    }

    #[test]
    fn pause_interrupts_network_preparation_without_waiting_for_the_body() {
        use std::io::{Read, Write};
        let song = Song::missing();
        song.create();
        let bytes = std::fs::read(&song.0).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let source = format!("http://{}/stalled.wav", listener.local_addr().unwrap());
        let (accepted_tx, accepted_rx) = bounded(1);
        let (release_tx, release_rx) = bounded(1);
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).unwrap();
            let count = bytes.len().min(128 * 1024);
            write!(socket, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", count - 1, bytes.len(), count).unwrap();
            socket.flush().unwrap();
            accepted_tx.send(()).unwrap();
            let _ = release_rx.recv_timeout(Duration::from_secs(3));
            let _ = socket.write_all(&bytes[..count]);
        });
        let (command_tx, command_rx) = unbounded();
        let status = Arc::new(Mutex::new(PlaybackStatus::default()));
        let worker_status = status.clone();
        let worker = thread::spawn(move || PlaybackEngine::<TestOutput>::new(command_rx, worker_status, None).run());
        let (load_reply, _) = bounded(1);
        command_tx.send(WorkerCommand::Load { source, next_source: None, position_seconds: 0.0, autoplay: true, reply: load_reply }).unwrap();
        accepted_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let (play_reply, play_result) = bounded(1);
        command_tx.send(WorkerCommand::Play { reply: play_reply }).unwrap();
        let repeated_play = play_result.recv_timeout(Duration::from_millis(400));
        let start = Instant::now();
        let (reply, result) = bounded(1);
        command_tx.send(WorkerCommand::Pause { reply }).unwrap();
        let pause = result.recv_timeout(Duration::from_millis(400));
        let elapsed = start.elapsed();
        release_tx.send(()).unwrap();
        server.join().unwrap();
        command_tx.send(WorkerCommand::Shutdown).unwrap();
        worker.join().unwrap();
        assert!(matches!(repeated_play, Ok(Ok(()))), "repeated Play must reuse preparation: {repeated_play:?}");
        assert!(pause.is_ok(), "pause blocked behind network preparation: {pause:?}");
        pause.unwrap().unwrap();
        assert!(!lock_status(&status).is_playing);
        assert!(lock_status(&status).error.is_none(), "cancellation must not be a decoder error");
        eprintln!("NATIVE_PAUSE_MS {}", elapsed.as_secs_f64() * 1000.0);
    }

    #[test]
    fn paused_restore_clears_the_buffer_gauge_without_erasing_underruns() {
        let mut worker = engine();
        update_status(&worker.status, |status| { status.underruns = 3; status.decoded_buffer_seconds = 12.0; });
        worker.load("unavailable.wav".into(), None, 4.0, false).unwrap();
        let status = lock_status(&worker.status);
        assert_eq!(status.underruns, 3);
        assert_eq!(status.decoded_buffer_seconds, 0.0);
    }

    #[test]
    fn hardware_output_requires_explicit_enablement_before_selection() {
        let mut worker = PlaybackEngine::<TestOutput>::new(unbounded().1, Arc::default(), None);
        assert_eq!(
            worker.select_device(Some("headphones".into())).unwrap_err(),
            "Enable this output in Settings before selecting it"
        );
        assert_eq!(worker.audio_settings.selected_output_id, "");
        let mut settings = worker.audio_settings.clone();
        settings.discover(&TestOutput::list_devices().unwrap());
        settings.outputs.iter_mut().find(|output| output.id == "headphones").unwrap().enabled = true;
        worker.apply_audio_settings(settings).unwrap();
        worker.select_device(Some("headphones".into())).unwrap();
        assert_eq!(worker.audio_settings.selected_output_id, "headphones");
    }

    #[test]
    fn output_selection_needs_no_song_and_still_validates_devices() {
        let mut worker = engine();
        worker.select_device(Some("headphones".into())).unwrap();
        worker.set_exclusive_mode(true).unwrap();
        assert_eq!(worker.audio_settings.selected_output_id, "headphones");
        assert!(worker.audio_settings.selected().exclusive_mode);
        assert!(worker.output.is_none());
        assert!(worker.select_device(Some("disconnected".into())).is_err());
        assert_eq!(worker.audio_settings.selected_output_id, "headphones");
    }

    #[test]
    fn changing_device_keeps_the_single_reader_live_stream() {
        let mut worker = PlaybackEngine::<output::RateMatched<TestOutput>>::new(unbounded().1, Arc::default(), None);
        worker.audio_settings.discover(&TestOutput::list_devices().unwrap());
        for output in &mut worker.audio_settings.outputs {
            output.enabled = true;
        }
        let spec = StreamSpec {
            sample_rate: 48_000,
            channels: 2,
            bits_per_sample: 32,
            requantize: true,
        };
        let (samples, receiver) = bounded(1);
        let (pool_tx, _) = bounded(1);
        worker.decoder = Some(DecoderStream {
            receiver,
            pool_tx,
            stop: Arc::default(),
        });
        worker.spec = Some(spec);
        worker.current_source = Some("http://127.0.0.1:1/api/playback/live/fixture".into());
        worker.desired_playing = true;
        worker.pcm.extend([0.25, -0.25]);
        worker.open_output(spec).unwrap();
        assert_eq!(worker.output.as_ref().unwrap().resampled_to(), None);

        worker.select_device(Some("headphones".into())).unwrap();

        assert_eq!(worker.output.as_ref().unwrap().resampled_to(), Some(44_100));
        assert_eq!(worker.spec.unwrap().sample_rate, 48_000);
        assert_eq!(worker.pcm, [0.25, -0.25]);
        assert!(worker.desired_playing);
        samples.send(DecodeMessage::End).unwrap();
        worker.drain_decoder().unwrap();
        assert!(worker.decoder_ended);
    }

    #[test]
    fn paused_restore_and_seek_defer_unavailable_audio_until_play() {
        let mut worker = engine();
        let song = Song::missing();
        worker.load(song.source(), Some("missing-next.wav".into()), 0.2, false).unwrap();
        worker.queue(Some("new-next.wav".into()), Some(song.source())).unwrap();
        worker.seek(0.4).unwrap();
        worker.select_device(Some("headphones".into())).unwrap();
        assert!(worker.decoder.is_none());
        assert!(worker.next_source.is_none());
        assert_eq!(worker.deferred_next_source.as_deref(), Some("new-next.wav"));
        assert!(lock_status(&worker.status).error.is_none());
        assert_eq!(lock_status(&worker.status).current_time, 0.4);
        assert!(play(&mut worker).is_err());
        assert!(lock_status(&worker.status).error.is_some());

        // The same restored song can recover once available, without choosing another song.
        song.create();
        play(&mut worker).unwrap();
        assert_eq!(worker.output.as_ref().unwrap().device_id.as_deref(), Some("headphones"));
        assert_eq!(lock_status(&worker.status).current_time, 0.4);
        assert!(lock_status(&worker.status).duration > 0.9);
        assert!(lock_status(&worker.status).error.is_none());
        assert_eq!(worker.next_source.as_ref().unwrap().source, "new-next.wav");
    }

    #[test]
    fn active_device_switch_resumes_audio_at_the_saved_position_and_device_volume() {
        let mut worker = engine();
        let song = Song::missing();
        song.create();
        let mut settings = worker.audio_settings.clone();
        settings.discover(&TestOutput::list_devices().unwrap());
        settings.outputs.iter_mut().find(|output| output.id == "headphones").unwrap().volume = 37.0;
        worker.apply_audio_settings(settings).unwrap();
        worker.load(song.source(), None, 0.2, true).unwrap();
        worker.select_device(Some("headphones".into())).unwrap();
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
        assert_eq!(worker.gain.volume(), 37.0);
        worker.pump().unwrap();
        let output = worker.output.as_ref().unwrap();
        assert_eq!(output.device_id.as_deref(), Some("headphones"));
        assert!(output.frames_written > 0);
        assert!(lock_status(&worker.status).is_playing);
        assert!(lock_status(&worker.status).error.is_none());
    }

    #[test]
    fn a_host_device_change_keeps_playing_even_if_the_new_device_is_not_ready_at_once() {
        let mut worker = engine();
        let song = Song::missing();
        song.create();
        worker.load(song.source(), None, 0.2, true).unwrap();
        worker.output.as_mut().unwrap().changed = true;
        worker.selected_device_id = Some("unplugged".into());
        worker.pump().unwrap();
        assert!(worker.output.is_none());
        assert!(worker.desired_playing);
        assert_eq!(lock_status(&worker.status).current_time, 0.2);

        worker.selected_device_id = None;
        worker.output_retry.as_mut().unwrap().next_attempt = Instant::now();
        worker.pump().unwrap();
        assert!(worker.output.as_ref().unwrap().frames_written > 0);
        let status = lock_status(&worker.status);
        assert!(status.is_playing);
        assert!(status.error.is_none());
    }

    #[test]
    fn a_skip_waits_out_the_resync_delay_on_an_already_open_output() {
        let mut worker = engine();
        for output in &mut worker.audio_settings.outputs {
            output.resync_delay_ms = 100;
        }
        let (first, second, third) = (Song::missing(), Song::missing(), Song::missing());
        for song in [&first, &second, &third] {
            song.create();
        }
        let play_out_delay = |worker: &mut PlaybackEngine<TestOutput>| {
            assert!(worker.resync.is_active());
            let started = Instant::now();
            while worker.rendered_frames == 0 {
                assert!(started.elapsed() < Duration::from_secs(5), "the song never started");
                worker.pump().unwrap();
            }
            assert!(started.elapsed() >= Duration::from_millis(100), "the song started before the delay ended");
            assert!(!worker.resync.is_active());
        };
        worker.load(first.source(), None, 0.0, true).unwrap();
        play_out_delay(&mut worker);
        let (released, reopened) = unbounded();
        worker.output.as_mut().unwrap().released = Some(released);

        worker.load(second.source(), Some(third.source()), 0.0, true).unwrap();
        play_out_delay(&mut worker);

        let deadline = Instant::now() + Duration::from_secs(5);
        while !worker.skip_to_next().unwrap() {
            assert!(Instant::now() < deadline, "the next song was never ready");
            thread::sleep(Duration::from_millis(1));
        }
        play_out_delay(&mut worker);
        assert_eq!(worker.current_source, Some(third.source()));
        assert!(reopened.try_recv().is_err(), "the same format must keep the device open");
    }

    #[test]
    fn failed_first_load_cannot_block_output_or_exclusive_mode_changes() {
        let mut worker = engine();
        let song = Song::missing();
        let (reply, result) = bounded(1);
        worker.handle_command(WorkerCommand::Load {
            source: song.source(), next_source: None, position_seconds: 0.0, autoplay: true, reply,
        });
        assert!(result.recv().unwrap().is_err());
        assert!(worker.spec.is_none());
        worker.select_device(Some("headphones".into())).unwrap();
        worker.set_exclusive_mode(true).unwrap();
        assert_eq!(worker.audio_settings.selected_output_id, "headphones");
        assert!(worker.audio_settings.selected().exclusive_mode);
        song.create();
        play(&mut worker).unwrap();
        assert!(lock_status(&worker.status).error.is_none());
    }

    #[test]
    fn song_failure_during_active_switch_keeps_the_new_output_selected() {
        let mut worker = engine();
        let song = Song::missing();
        song.create();
        worker.load(song.source(), None, 0.2, true).unwrap();
        std::fs::remove_file(&song.0).unwrap();
        worker.select_device(Some("headphones".into())).unwrap();
        assert_eq!(worker.audio_settings.selected_output_id, "headphones");
        assert!(lock_status(&worker.status).error.is_some());
        song.create();
        play(&mut worker).unwrap();
        assert_eq!(worker.output.as_ref().unwrap().device_id.as_deref(), Some("headphones"));
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
    }

    #[test]
    fn releasing_a_paused_device_does_not_reopen_the_song() {
        let mut worker = engine();
        let song = Song::missing();
        song.create();
        worker.load(song.source(), None, 0.0, true).unwrap();
        worker.rendered_frames = 9_600;
        worker.pause().unwrap();
        std::fs::remove_file(&song.0).unwrap();
        worker.release_paused_output().unwrap();
        assert!(worker.output.is_none());
        assert!(worker.decoder.is_some());
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
        assert!(lock_status(&worker.status).error.is_none());
        play(&mut worker).unwrap();
        assert!(worker.output.is_some());
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
        worker.pause().unwrap();
        worker.select_device(Some("headphones".into())).unwrap();
        song.create();
        play(&mut worker).unwrap();
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
    }

    #[test]
    fn idle_device_is_released_despite_repeated_pause_volume_queue_and_status_commands() {
        let mut worker = engine();
        let song = Song::missing();
        song.create();
        worker.load(song.source(), None, 0.0, true).unwrap();
        worker.rendered_frames = 9_600;
        worker.pause().unwrap();
        let status = worker.status.clone();
        let (released, release) = unbounded();
        worker.output.as_mut().unwrap().released = Some(released);
        let (commands, receiver) = unbounded();
        worker.command_rx = receiver;
        let running = thread::spawn(move || worker.run());
        let deadline = Instant::now() + PAUSED_DEVICE_RELEASE_TIMEOUT + Duration::from_secs(1);
        let mut released = false;
        while Instant::now() < deadline {
            let (reply, result) = bounded(1);
            commands.send(WorkerCommand::Pause { reply }).unwrap();
            result.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
            let (reply, result) = bounded(1);
            commands.send(WorkerCommand::SetVolume { volume: 73.0, reply }).unwrap();
            result.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
            let (reply, result) = bounded(1);
            commands.send(WorkerCommand::Queue { source: None, expected_source: None, reply }).unwrap();
            result.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
            let (reply, result) = bounded(1);
            commands.send(WorkerCommand::GetAudioSettings { devices: TestOutput::list_devices(), reply }).unwrap();
            result.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
            if release.recv_timeout(Duration::from_millis(20)).is_ok() {
                released = true;
                break;
            }
        }
        let (reply, result) = bounded(1);
        commands.send(WorkerCommand::GetVolume { reply }).unwrap();
        assert_eq!(result.recv_timeout(Duration::from_secs(1)).unwrap().unwrap(), 73.0);
        let snapshot = lock_status(&status).clone();
        commands.send(WorkerCommand::Shutdown).unwrap();
        running.join().unwrap();
        assert!(released, "idle control commands must not postpone releasing the audio device");
        assert_eq!(snapshot.current_time, 0.2);
        assert_eq!(snapshot.current_source.as_deref(), Some(song.source().as_str()));
        assert!(!snapshot.is_playing);
        assert!(!snapshot.buffering);
        assert!(snapshot.error.is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exclusive_pause_releases_output_and_resume_keeps_the_song() {
        let mut worker = engine();
        worker.exclusive_mode = true;
        let song = Song::missing();
        song.create();
        worker.load(song.source(), None, 0.0, true).unwrap();
        worker.rendered_frames = 9_600;
        let (released, release) = unbounded();
        worker.output.as_mut().unwrap().released = Some(released);
        worker.pause().unwrap();
        assert!(worker.output.is_none());
        release.try_recv().expect("Pause must immediately give the device back");
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
        assert!(worker.decoder.is_some());
        worker.play().unwrap();
        assert!(worker.output.is_some());
        assert!(worker.desired_playing);
        assert_eq!(lock_status(&worker.status).current_source.as_deref(), Some(song.source().as_str()));
        assert_eq!(lock_status(&worker.status).current_time, 0.2);
    }
}
