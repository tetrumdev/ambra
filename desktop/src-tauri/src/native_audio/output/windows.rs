use std::{
    thread,
    time::{Duration, Instant},
};

use wasapi::{
    AudioClient, AudioRenderClient, DeviceEnumerator, Direction, SampleType, StreamMode,
    WasapiError, WaveFormat, calculate_period_100ns, deinitialize, initialize_mta,
};

use super::{AudioOutput, StreamSpec, writable_frames};
use super::{NativeAudioDevice, normalized_to_signed};

const POLLING_BUFFER_PERIODS: i64 = 8;
/// Shared mode used to ask for a single engine period (~10 ms), so any stall of the playback
/// thread longer than that, such as Windows reshuffling priorities when a fullscreen game
/// loses focus, emptied the buffer and was heard as a stutter. Shared mode retains eight
/// periods of capacity for ordinary buffering.
const SHARED_BUFFER_PERIODS: i64 = 8;
// The mixer takes one whole period per pass. Keep other local audio in the
// decoded queue so a transport change can replace it before submission.
const INTERACTIVE_BUFFER_PERIODS: i64 = 1;
const SPLICE_MILLISECONDS: usize = 4;
/// The longest the writer sleeps while the buffer is full, so commands such as pause stay prompt
/// even with the deeper shared buffer.
const MAX_POLL_INTERVAL: Duration = Duration::from_millis(10);
const DEFAULT_DEVICE_CHECK_INTERVAL: Duration = Duration::from_millis(250);
const AUDCLNT_E_DEVICE_INVALIDATED: u32 = 0x8889_0004;

/// Registers the calling thread with the Multimedia Class Scheduler Service, which keeps an
/// audio thread scheduled ahead of ordinary work, including a game's, so the output buffer is
/// refilled on time. Failure only leaves the thread at normal priority.
pub fn register_playback_thread() {
    use windows_sys::Win32::System::Threading::AvSetMmThreadCharacteristicsW;
    let task: Vec<u16> = "Audio".encode_utf16().chain(std::iter::once(0)).collect();
    let mut task_index = 0_u32;
    // SAFETY: `task` is a NUL-terminated UTF-16 string that outlives the call, and `task_index`
    // is a valid out pointer. The registration lasts for the life of the thread.
    let handle = unsafe { AvSetMmThreadCharacteristicsW(task.as_ptr(), &mut task_index) };
    if handle.is_null() {
        eprintln!("Could not raise the native audio thread's scheduling priority");
    }
}

#[derive(Clone, Copy)]
enum DeviceSampleFormat {
    Signed16,
    Signed24Packed,
    Signed24In32,
    Signed32,
    Float32,
}

impl DeviceSampleFormat {
    fn wave_format(self, spec: StreamSpec) -> WaveFormat {
        let channels = spec.channels;
        match self {
            Self::Signed16 => WaveFormat::new(
                16,
                16,
                &SampleType::Int,
                spec.sample_rate as usize,
                channels,
                None,
            ),
            Self::Signed24Packed => WaveFormat::new(
                24,
                24,
                &SampleType::Int,
                spec.sample_rate as usize,
                channels,
                None,
            ),
            Self::Signed24In32 => WaveFormat::new(
                32,
                24,
                &SampleType::Int,
                spec.sample_rate as usize,
                channels,
                None,
            ),
            Self::Signed32 => WaveFormat::new(
                32,
                32,
                &SampleType::Int,
                spec.sample_rate as usize,
                channels,
                None,
            ),
            Self::Float32 => WaveFormat::new(
                32,
                32,
                &SampleType::Float,
                spec.sample_rate as usize,
                channels,
                None,
            ),
        }
    }

    fn bytes_per_sample(self) -> usize {
        match self {
            Self::Signed16 => 2,
            Self::Signed24Packed => 3,
            Self::Signed24In32 | Self::Signed32 | Self::Float32 => 4,
        }
    }
}

pub struct PlatformOutput {
    device_id: Option<String>,
    /// The device was unplugged, disabled or reconfigured: this stream can never play again.
    lost: bool,
    next_default_check: Instant,
    audio_client: AudioClient,
    render_client: AudioRenderClient,
    spec: StreamSpec,
    sample_format: DeviceSampleFormat,
    conversion_buffer: Vec<u8>,
    buffer_frames: usize,
    interactive_frames: Option<usize>,
    interactive: bool,
    last_write: Option<Instant>,
    splice_from: Vec<f32>,
    splice_frames: usize,
    splice_remaining: usize,
    poll_interval: Duration,
    started: bool,
    presentation_latency: Duration,
    /// The device's own playback position (`IAudioClock`) and its units per second.
    clock: Option<(wasapi::AudioClock, u64)>,
    /// Frames written since the stream was last reset, which is where its position counts from.
    written_frames: u64,
}

/// Now on the performance counter, in the 100 ns units `IAudioClock::GetPosition` dates with.
fn performance_counter_100ns() -> Option<f64> {
    use windows_sys::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    let (mut count, mut frequency) = (0_i64, 0_i64);
    // SAFETY: both are valid out pointers for the length of the calls.
    let ok = unsafe { QueryPerformanceCounter(&mut count) != 0 && QueryPerformanceFrequency(&mut frequency) != 0 };
    (ok && frequency > 0).then(|| count as f64 * 10_000_000.0 / frequency as f64)
}

impl AudioOutput for PlatformOutput {
    fn sample_rate(&self) -> Option<u32> {
        Some(self.spec.sample_rate)
    }
    fn list_devices() -> Result<Vec<NativeAudioDevice>, String> {
        initialize_mta().ok().map_err(wasapi_error)?;
        let result = list_initialized_devices();
        deinitialize();
        result
    }

    fn open(spec: StreamSpec) -> Result<Self, String> {
        Self::open_device_with_mode(spec, None, true, false)
    }

    fn open_device_with_mode(
        spec: StreamSpec,
        device_id: Option<&str>,
        exclusive_mode: bool,
        processed: bool,
    ) -> Result<Self, String> {
        initialize_mta().ok().map_err(wasapi_error)?;
        let result = Self::open_initialized(spec, device_id, exclusive_mode, processed);
        if result.is_err() {
            deinitialize();
        }
        result
    }

    fn start(&mut self) -> Result<(), String> {
        if !self.started {
            let started = self.audio_client.start_stream();
            self.unless_lost(started)?;
            self.started = true;
        }
        Ok(())
    }

    fn pause(&mut self) -> Result<(), String> {
        if self.started {
            let stopped = self.audio_client.stop_stream();
            self.unless_lost(stopped)?;
            self.started = false;
        }
        Ok(())
    }

    fn reset(&mut self) -> Result<(), String> {
        self.pause()?;
        let reset = self.audio_client.reset_stream();
        self.unless_lost(reset)?;
        self.written_frames = 0;
        self.splice_remaining = 0;
        self.last_write = None;
        Ok(())
    }

    fn supports_splice(&self) -> bool {
        self.interactive_frames.is_some()
    }

    fn begin_splice(&mut self) {
        let frame_bytes = self.spec.channels * size_of::<f32>();
        self.splice_from.fill(0.0);
        if let Some(start) = self.conversion_buffer.len().checked_sub(frame_bytes) {
            for (sample, bytes) in self
                .splice_from
                .iter_mut()
                .zip(self.conversion_buffer[start..].chunks_exact(4))
            {
                *sample = f32::from_le_bytes(bytes.try_into().expect("float sample"));
            }
        }
        self.splice_remaining = self.splice_frames;
    }

    fn set_interactive_buffering(&mut self, enabled: bool) {
        self.interactive = enabled;
    }

    fn matches_device(&self, device_id: Option<&str>) -> bool {
        let Some(opened) = self.device_id.as_deref() else {
            return false;
        };
        match device_id {
            Some(requested) => requested == opened,
            None => default_device_id().is_some_and(|default| default == opened),
        }
    }

    fn configuration_changed(&mut self, device_id: Option<&str>) -> bool {
        if self.lost {
            return true;
        }
        let now = Instant::now();
        if device_id.is_some() || self.device_id.is_none() || now < self.next_default_check {
            return false;
        }
        self.next_default_check = now + DEFAULT_DEVICE_CHECK_INTERVAL;
        default_device_id().is_some_and(|default| Some(default) != self.device_id)
    }

    fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String> {
        if first.is_empty() && second.is_empty() {
            return Ok(0);
        }
        if !self.started {
            return Ok(0);
        }
        let available_frames = self.audio_client.get_available_space_in_frames();
        let available_frames = self.unless_lost(available_frames)? as usize;
        if self.splice_remaining == self.splice_frames
            && available_frames == self.buffer_frames
            && self.interactive_frames.is_some_and(|period| {
                let two_periods = Duration::from_secs_f64(2.0 * period as f64 / f64::from(self.spec.sample_rate));
                self.last_write.is_none_or(|at| at.elapsed() >= two_periods)
            })
        {
            // Padding reaches zero when the mixer takes the last packet, even
            // while that packet is still audible. A longer stall needs a fade-in from silence.
            self.splice_from.fill(0.0);
        }
        let available_frames = match self.interactive_frames.filter(|_| self.interactive) {
            Some(target) => available_frames.saturating_sub(self.buffer_frames - target),
            None => available_frames,
        };
        if available_frames == 0 {
            thread::sleep(if self.interactive && self.interactive_frames.is_some() {
                self.poll_interval.min(Duration::from_millis(2))
            } else {
                self.poll_interval
            });
            return Ok(0);
        }
        let frames = writable_frames(
            available_frames,
            first.len() + second.len(),
            self.spec.channels,
        );
        let sample_count = frames * self.spec.channels;
        encode_sample_slices(
            first,
            second,
            sample_count,
            self.sample_format,
            &mut self.conversion_buffer,
        );
        if self.splice_remaining != 0 {
            blend_splice(
                &mut self.conversion_buffer,
                &self.splice_from,
                self.splice_frames - self.splice_remaining,
                self.splice_frames,
            );
        }
        let written = self
            .render_client
            .write_to_device(frames, &self.conversion_buffer, None);
        self.unless_lost(written)?;
        self.last_write = Some(Instant::now());
        self.splice_remaining = self.splice_remaining.saturating_sub(frames);
        self.written_frames += frames as u64;
        Ok(frames)
    }

    fn quantization_bits(&self) -> Option<u32> {
        match self.sample_format {
            DeviceSampleFormat::Signed16 => Some(16),
            // A 32-bit container still carries 24-bit music.
            DeviceSampleFormat::Signed24Packed
            | DeviceSampleFormat::Signed24In32
            | DeviceSampleFormat::Signed32 => Some(24),
            DeviceSampleFormat::Float32 => None,
        }
    }

    fn queued_frames(&mut self) -> Result<usize, String> {
        let padding = self.audio_client.get_current_padding();
        self.unless_lost(padding).map(|frames| frames as usize)
    }

    fn presentation_latency(&self) -> Duration {
        self.presentation_latency
    }

    /// From the position the device is playing, dated on the performance counter: the padding
    /// only changes once per engine period (10 ms in shared mode).
    fn heard_in(&mut self) -> Option<Duration> {
        let (clock, units_per_second) = self.clock.as_ref().filter(|_| self.started)?;
        let (position, dated) = clock.get_position().ok()?;
        let now = performance_counter_100ns()?;
        let since = ((now - dated as f64) / 10_000_000.0).clamp(0.0, 0.1);
        let playing = position as f64 / *units_per_second as f64 + since;
        let ahead = self.written_frames as f64 / f64::from(self.spec.sample_rate) - playing;
        (ahead > 0.0).then(|| Duration::from_secs_f64(ahead))
    }

    fn is_drained(&mut self) -> Result<bool, String> {
        if self.queued_frames()? == 0 {
            Ok(true)
        } else {
            thread::sleep(self.poll_interval);
            Ok(false)
        }
    }
}

impl PlatformOutput {
    /// A lost device takes and holds nothing instead of failing playback, until
    /// `configuration_changed` has the stream reopened.
    fn unless_lost<T: Default>(&mut self, result: Result<T, WasapiError>) -> Result<T, String> {
        match result {
            Err(error) if wasapi_hresult(&error) == Some(AUDCLNT_E_DEVICE_INVALIDATED) => {
                self.lost = true;
                Ok(T::default())
            }
            result => result.map_err(wasapi_error),
        }
    }

    fn open_initialized(
        mut spec: StreamSpec,
        device_id: Option<&str>,
        exclusive_mode: bool,
        processed: bool,
    ) -> Result<Self, String> {
        let enumerator = DeviceEnumerator::new().map_err(wasapi_error)?;
        let device = match device_id {
            Some(device_id) => enumerator.get_device(device_id).map_err(|error| {
                format!("Could not open the selected Windows audio device: {error}")
            })?,
            None => enumerator
                .get_default_device(&Direction::Render)
                .map_err(wasapi_error)?,
        };
        let device_id = device.get_id().ok();
        let mut audio_client = device.get_iaudioclient().map_err(wasapi_error)?;
        let (default_period, minimum_period) =
            audio_client.get_device_period().map_err(wasapi_error)?;
        let (sample_format, wave_format) = if exclusive_mode {
            match supported_format(&audio_client, spec, processed) {
                Ok(format) => format,
                Err(original_error) => {
                    let rate = audio_client.get_mixformat().map_err(wasapi_error)?.get_samplespersec();
                    if rate == spec.sample_rate || !crate::live_pcm::supports_sample_rate(rate) {
                        return Err(original_error);
                    }
                    spec.sample_rate = rate;
                    supported_format(&audio_client, spec, true)?
                }
            }
        } else {
            // Match the mixer rate so WASAPI only handles any channel/format conversion.
            spec.sample_rate = audio_client.get_mixformat().map_err(wasapi_error)?.get_samplespersec();
            (
                DeviceSampleFormat::Float32,
                DeviceSampleFormat::Float32.wave_format(spec),
            )
        };

        if exclusive_mode {
            let period = audio_client
                .calculate_aligned_period_near(
                    default_period.max(minimum_period),
                    Some(128),
                    &wave_format,
                )
                .map_err(wasapi_error)?;
            if let Err(error) = audio_client.initialize_client(
                &wave_format,
                &Direction::Render,
                &exclusive_polling_mode(period),
            ) {
                if wasapi_hresult(&error) == Some(0x8889_0019) {
                    let buffer_frames = audio_client.get_buffer_size().map_err(wasapi_error)?;
                    let aligned_period = calculate_period_100ns(
                        i64::from(buffer_frames),
                        wave_format.get_samplespersec() as i64,
                    );
                    audio_client = device.get_iaudioclient().map_err(wasapi_error)?;
                    audio_client
                        .initialize_client(
                            &wave_format,
                            &Direction::Render,
                            &exclusive_polling_mode(aligned_period),
                        )
                        .map_err(exclusive_mode_error)?;
                } else {
                    return Err(exclusive_mode_error(error));
                }
            }
        } else {
            let mode = StreamMode::PollingShared {
                autoconvert: true,
                buffer_duration_hns: default_period.saturating_mul(SHARED_BUFFER_PERIODS),
            };
            audio_client
                .initialize_client(&wave_format, &Direction::Render, &mode)
                .map_err(|error| {
                    format!(
                        "Could not open the Windows audio device in WASAPI shared mode: {error}"
                    )
                })?;
        }
        let render_client = audio_client.get_audiorenderclient().map_err(wasapi_error)?;
        let buffer_frames = audio_client.get_buffer_size().map_err(wasapi_error)? as usize;
        let interactive_frames = (!exclusive_mode && buffer_frames > 0).then(|| {
            let period = default_period.max(1) as u64;
            ((period * INTERACTIVE_BUFFER_PERIODS as u64 * u64::from(spec.sample_rate))
                .div_ceil(10_000_000) as usize)
                .clamp(1, buffer_frames)
        });
        let poll_interval =
            Duration::from_secs_f64(buffer_frames as f64 / f64::from(spec.sample_rate) / 4.0)
                .clamp(Duration::from_millis(1), MAX_POLL_INTERVAL);
        // What the audio engine and the device add once a frame leaves the buffer, in 100 ns units.
        // SAFETY: the client was initialized above.
        let presentation_latency = unsafe { audio_client.as_iaudioclient().GetStreamLatency() }
            .ok()
            .filter(|latency| (0..10_000_000).contains(latency))
            .map_or(Duration::ZERO, |latency| Duration::from_nanos(latency as u64 * 100));

        let clock = audio_client
            .get_audioclock()
            .ok()
            .and_then(|clock| clock.get_frequency().ok().filter(|frequency| *frequency > 0).map(|frequency| (clock, frequency)));
        Ok(Self {
            device_id,
            lost: false,
            next_default_check: Instant::now() + DEFAULT_DEVICE_CHECK_INTERVAL,
            buffer_frames,
            interactive_frames,
            interactive: false,
            last_write: None,
            splice_from: vec![0.0; spec.channels],
            splice_frames: (spec.sample_rate as usize * SPLICE_MILLISECONDS / 1000).max(2),
            splice_remaining: 0,
            clock,
            written_frames: 0,
            audio_client,
            render_client,
            spec,
            sample_format,
            conversion_buffer: Vec::with_capacity(
                buffer_frames * spec.channels * sample_format.bytes_per_sample(),
            ),
            poll_interval,
            started: false,
            presentation_latency,
        })
    }
}

fn default_device_id() -> Option<String> {
    DeviceEnumerator::new()
        .and_then(|enumerator| enumerator.get_default_device(&Direction::Render))
        .and_then(|device| device.get_id())
        .ok()
}

fn list_initialized_devices() -> Result<Vec<NativeAudioDevice>, String> {
    let enumerator = DeviceEnumerator::new().map_err(wasapi_error)?;
    let default_id = enumerator
        .get_default_device(&Direction::Render)
        .and_then(|device| device.get_id())
        .ok();
    let collection = enumerator
        .get_device_collection(&Direction::Render)
        .map_err(wasapi_error)?;
    let mut devices = Vec::new();

    for device in &collection {
        let device = device.map_err(wasapi_error)?;
        let id = device.get_id().map_err(wasapi_error)?;
        let name = device.get_friendlyname().map_err(wasapi_error)?;
        devices.push(NativeAudioDevice {
            is_default: default_id.as_deref() == Some(id.as_str()),
            id,
            name,
        });
    }

    devices.sort_by(|left, right| {
        right
            .is_default
            .cmp(&left.is_default)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(devices)
}

impl Drop for PlatformOutput {
    fn drop(&mut self) {
        let _ = self.pause();
        deinitialize();
    }
}

fn supported_format(
    audio_client: &AudioClient,
    spec: StreamSpec,
    processed: bool,
) -> Result<(DeviceSampleFormat, WaveFormat), String> {
    // Untouched 16-bit audio goes out at its own depth. Everything else, processed
    // audio included, goes out at 24 bits, the most music ever carries; a 32-bit
    // container only pads it. Nothing drops below the source's depth.
    let candidates: &[DeviceSampleFormat] = match spec.bits_per_sample {
        0..=16 if !processed => &[
            DeviceSampleFormat::Signed16,
            DeviceSampleFormat::Signed24In32,
            DeviceSampleFormat::Signed24Packed,
            DeviceSampleFormat::Signed32,
            DeviceSampleFormat::Float32,
        ],
        0..=16 => &[
            DeviceSampleFormat::Signed24In32,
            DeviceSampleFormat::Signed24Packed,
            DeviceSampleFormat::Signed32,
            DeviceSampleFormat::Float32,
            DeviceSampleFormat::Signed16,
        ],
        _ => &[
            DeviceSampleFormat::Signed24In32,
            DeviceSampleFormat::Signed24Packed,
            DeviceSampleFormat::Signed32,
            DeviceSampleFormat::Float32,
        ],
    };
    for candidate in candidates {
        let requested = candidate.wave_format(spec);
        if let Ok(supported) = audio_client.is_supported_exclusive_with_quirks(&requested)
            && supported.get_samplespersec() == spec.sample_rate
            && usize::from(supported.get_nchannels()) == spec.channels
            && supported.get_bitspersample() as usize == candidate.bytes_per_sample() * 8
            && supported.get_blockalign() as usize == spec.channels * candidate.bytes_per_sample()
        {
            return Ok((*candidate, supported));
        }
    }

    Err(format!(
        "The Windows audio device does not support {} Hz, {} channel, {}-bit playback in WASAPI exclusive mode",
        spec.sample_rate, spec.channels, spec.bits_per_sample
    ))
}

fn exclusive_polling_mode(period_hns: i64) -> StreamMode {
    StreamMode::PollingExclusive {
        period_hns,
        buffer_duration_hns: period_hns.saturating_mul(POLLING_BUFFER_PERIODS),
    }
}

fn encode_sample_slices(
    first: &[f64],
    second: &[f64],
    sample_count: usize,
    format: DeviceSampleFormat,
    output: &mut Vec<u8>,
) {
    output.clear();
    output.reserve(sample_count * format.bytes_per_sample());
    let first_count = first.len().min(sample_count);
    append_samples(&first[..first_count], format, output);
    let remaining = sample_count - first_count;
    append_samples(&second[..remaining], format, output);
}

/// Blend from the last submitted frame without adding or removing frames. Natural handoffs
/// never arm the splice.
fn blend_splice(output: &mut [u8], from: &[f32], offset: usize, frames: usize) {
    for (i, frame) in output
        .chunks_exact_mut(from.len() * size_of::<f32>())
        .take(frames - offset)
        .enumerate()
    {
        let into = (offset + i) as f32 / (frames - 1) as f32;
        for (bytes, from) in frame.chunks_exact_mut(4).zip(from) {
            let to = f32::from_le_bytes(bytes.try_into().expect("float sample"));
            bytes.copy_from_slice(&(from * (1.0 - into) + to * into).to_le_bytes());
        }
    }
}

fn append_samples(samples: &[f64], format: DeviceSampleFormat, output: &mut Vec<u8>) {
    match format {
        DeviceSampleFormat::Float32 => {
            for sample in samples {
                output.extend_from_slice(&(*sample as f32).to_le_bytes());
            }
        }
        DeviceSampleFormat::Signed16 => {
            for sample in samples {
                let value = normalized_to_signed(*sample, 16) as i16;
                output.extend_from_slice(&value.to_le_bytes());
            }
        }
        DeviceSampleFormat::Signed24Packed => {
            for sample in samples {
                let value = normalized_to_signed(*sample, 24) as i32;
                let bytes = value.to_le_bytes();
                output.extend_from_slice(&bytes[..3]);
            }
        }
        DeviceSampleFormat::Signed24In32 => {
            for sample in samples {
                let value = (normalized_to_signed(*sample, 24) as i32) << 8;
                output.extend_from_slice(&value.to_le_bytes());
            }
        }
        DeviceSampleFormat::Signed32 => {
            for sample in samples {
                let value = normalized_to_signed(*sample, 32) as i32;
                output.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{AudioOutput, StreamSpec};
    use super::{DEFAULT_DEVICE_CHECK_INTERVAL, DeviceSampleFormat, PlatformOutput, blend_splice, encode_sample_slices};

    #[test]
    #[ignore = "needs two real output devices; plays silence on the one that is not the default"]
    fn a_stream_off_the_default_device_asks_to_be_reopened() {
        let devices = PlatformOutput::list_devices().unwrap();
        let other = devices.iter().find(|device| !device.is_default).expect("a second output device");
        let spec = StreamSpec { sample_rate: 48_000, channels: 2, bits_per_sample: 16, requantize: false };
        let mut output = PlatformOutput::open_device_with_mode(spec, Some(&other.id), false, false).unwrap();
        output.start().unwrap();
        output.write(&[0.0; 960], &[]).unwrap();
        std::thread::sleep(DEFAULT_DEVICE_CHECK_INTERVAL);
        assert!(!output.configuration_changed(Some(&other.id)));
        let started = std::time::Instant::now();
        assert!(output.configuration_changed(None));
        eprintln!("default device check: {:?}", started.elapsed());
        output.reset().unwrap();
        drop(output);
        let mut output = PlatformOutput::open_device_with_mode(spec, None, false, false).unwrap();
        std::thread::sleep(DEFAULT_DEVICE_CHECK_INTERVAL);
        assert!(!output.configuration_changed(None));
    }

    #[test]
    fn splice_starts_at_the_old_frame_and_leaves_samples_after_the_ramp_untouched() {
        let from = [0.5, -0.5];
        let mut output = Vec::new();
        encode_sample_slices(&[-0.5, 0.5], &[], 2, DeviceSampleFormat::Float32, &mut output);
        blend_splice(&mut output, &from, 0, 3);
        assert_eq!(decode(&output), from);

        let next = [-0.25, 0.25, -0.5, 0.5, 0.75, -0.75];
        encode_sample_slices(&next, &[], next.len(), DeviceSampleFormat::Float32, &mut output);
        blend_splice(&mut output, &from, 1, 3);
        assert_eq!(decode(&output), [0.125, -0.125, -0.5, 0.5, 0.75, -0.75]);
    }

    fn decode(bytes: &[u8]) -> Vec<f32> {
        bytes.chunks_exact(4).map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap())).collect()
    }
}

fn wasapi_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn wasapi_hresult(error: &WasapiError) -> Option<u32> {
    match error {
        WasapiError::Windows(error) => Some(error.code().0 as u32),
        _ => None,
    }
}

fn exclusive_mode_error(error: WasapiError) -> String {
    let detail = match wasapi_hresult(&error) {
        Some(0x8889_000A) => {
            "The audio device is already reserved by another exclusive-mode application"
        }
        Some(0x8889_000E) => "Exclusive mode is disabled for the selected Windows audio device",
        Some(0x8889_0008) => "The selected Windows audio device rejected the stream format",
        Some(AUDCLNT_E_DEVICE_INVALIDATED) => "The selected Windows audio device was disconnected",
        Some(0x8889_000F) => "Windows could not create the selected audio endpoint",
        _ => return format!("Could not open the audio device in WASAPI exclusive mode: {error}"),
    };
    format!("Could not open the audio device in WASAPI exclusive mode: {detail}")
}
