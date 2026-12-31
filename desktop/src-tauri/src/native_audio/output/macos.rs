use std::{
    process,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use coreaudio::audio_unit::{
    AudioUnit, Element, IOType, SampleFormat, Scope, StreamFormat,
    audio_format::LinearPcmFlags,
    macos_helpers::{
        audio_unit_from_device_id, find_matching_physical_format, get_audio_device_ids_for_scope,
        get_audio_device_supports_scope, get_default_device_id, get_device_name, get_hogging_pid,
        set_device_physical_stream_format, toggle_hog_mode,
    },
    render_callback::{self, data},
};
use crossbeam_channel::{Receiver, Sender, TryRecvError, TrySendError, bounded};
use objc2_core_audio::{
    AudioDeviceID, AudioObjectGetPropertyData, AudioObjectPropertyAddress,
    AudioObjectPropertyScope, AudioObjectPropertySelector, kAudioDevicePropertyBufferFrameSize,
    kAudioDevicePropertyDeviceUID, kAudioDevicePropertyLatency,
    kAudioDevicePropertyNominalSampleRate, kAudioDevicePropertySafetyOffset,
    kAudioDevicePropertyStreams, kAudioObjectPropertyElementMain,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeOutput,
    kAudioStreamPropertyLatency,
};
use objc2_core_foundation::{CFRetained, CFString};

use super::super::dither::Dither;
use super::{AudioOutput, NativeAudioDevice, StreamSpec, normalized_to_signed};

const RENDER_BLOCKS: usize = 8;
const I32_SCALE: f64 = 2_147_483_648.0;
const MAX_RENDER_BLOCK_FRAMES: usize = 8_192;
const GAIN_RAMP_MILLISECONDS: usize = 5;
/// `kAudioUnitProperty_Latency`: the seconds an audio unit's own processing (a sample rate
/// conversion, say) holds samples back.
const AUDIO_UNIT_LATENCY: u32 = 12;
/// `kAudioTimeStampHostTimeValid`.
const HOST_TIME_VALID: u32 = 1 << 1;

pub struct PlatformOutput {
    audio_unit: coreaudio::audio_unit::AudioUnit,
    device_id: AudioDeviceID,
    ready_tx: Sender<RenderBlock>,
    pool_tx: Sender<Vec<i32>>,
    pool_rx: Receiver<Vec<i32>>,
    generation: Arc<AtomicU64>,
    queued_samples: Arc<AtomicU64>,
    gain_bits: Arc<AtomicU64>,
    channels: usize,
    /// Integer depth of the hogged device's physical format; None when CoreAudio mixes in float.
    physical_bits: Option<u32>,
    started: bool,
    owns_hog_mode: bool,
    presentation_latency: Duration,
    /// What the device and its stream add after the moment the render callback's time stamp
    /// names (that moment already includes the I/O buffer and safety offset).
    after_output_time: Duration,
    sample_rate: u32,
    device_rate: Option<u32>,
    system_default: bool,
    next_configuration_check: Instant,
    timing: Arc<OutputTiming>,
}

/// When the device will have played everything the render callback has taken so far, on the
/// host clock (`mach_absolute_time`), from the callback's own time stamp. `sequence` is odd
/// while the callback updates it, so a reader never pairs one callback's time with another's
/// queue.
#[derive(Default)]
struct OutputTiming {
    sequence: AtomicU64,
    /// 0 until a callback has run since the unit last started.
    taken_until: AtomicU64,
}

#[repr(C)]
struct MachTimebaseInfo {
    numer: u32,
    denom: u32,
}

unsafe extern "C" {
    fn mach_absolute_time() -> u64;
    fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
}

/// Nanoseconds per host clock tick.
fn host_tick_nanos() -> f64 {
    static NANOS: std::sync::OnceLock<f64> = std::sync::OnceLock::new();
    *NANOS.get_or_init(|| {
        let mut info = MachTimebaseInfo { numer: 1, denom: 1 };
        let status = unsafe { mach_timebase_info(&mut info) };
        if status == 0 && info.denom > 0 { f64::from(info.numer) / f64::from(info.denom) } else { 1.0 }
    })
}

/// One fixed-size property of a CoreAudio object, if it has it.
fn object_property<T: Copy + Default>(object_id: u32, selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope) -> Option<T> {
    let address = AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut value = T::default();
    let mut size = std::mem::size_of::<T>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            std::ptr::NonNull::from(&address),
            0,
            std::ptr::null(),
            std::ptr::NonNull::from(&mut size),
            std::ptr::NonNull::from(&mut value).cast(),
        )
    };
    (status == 0 && size as usize == std::mem::size_of::<T>()).then_some(value)
}

/// How long the device takes to play a sample after the render callback hands it over: one
/// I/O buffer, the safety offset CoreAudio keeps ahead of the hardware, and the latency the
/// device and its output stream report (built-in speakers process their sound, for one).
/// Second, the part of that after the callback's output time: the device and stream latency.
fn nominal_sample_rate(device_id: AudioDeviceID) -> Option<u32> {
    object_property::<f64>(device_id, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal)
        .filter(|rate| rate.fract() == 0.0 && crate::live_pcm::supports_sample_rate(*rate as u32))
        .map(|rate| rate as u32)
}

fn device_latency(device_id: AudioDeviceID, sample_rate: u32) -> (Duration, Duration) {
    let output = kAudioObjectPropertyScopeOutput;
    let frames = |selector| object_property::<u32>(device_id, selector, output).unwrap_or(0);
    let mut streams = [0_u32; 16];
    let mut size = std::mem::size_of_val(&streams) as u32;
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioDevicePropertyStreams,
        mScope: output,
        mElement: kAudioObjectPropertyElementMain,
    };
    let status = unsafe {
        AudioObjectGetPropertyData(
            device_id,
            std::ptr::NonNull::from(&address),
            0,
            std::ptr::null(),
            std::ptr::NonNull::from(&mut size),
            std::ptr::NonNull::from(&mut streams).cast(),
        )
    };
    let stream_latency = (status == 0 && size >= 4)
        .then(|| object_property::<u32>(streams[0], kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal))
        .flatten()
        .unwrap_or(0);
    let after_output_time = frames(kAudioDevicePropertyLatency) + stream_latency;
    let total = after_output_time
        + frames(kAudioDevicePropertySafetyOffset)
        + frames(kAudioDevicePropertyBufferFrameSize);
    // The device counts in frames at its own rate, which may not be the song's.
    let rate = object_property::<f64>(device_id, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal)
        .filter(|rate| rate.is_finite() && *rate > 0.0)
        .unwrap_or(f64::from(sample_rate));
    (Duration::from_secs_f64(f64::from(total) / rate), Duration::from_secs_f64(f64::from(after_output_time) / rate))
}

/// Outputs by their current CoreAudio number.
fn output_device_ids() -> Result<Vec<AudioDeviceID>, String> {
    Ok(get_audio_device_ids_for_scope(Scope::Output)
        .map_err(coreaudio_error)?
        .into_iter()
        .filter(|device_id| get_audio_device_supports_scope(*device_id, Scope::Output).unwrap_or(false))
        .collect())
}

/// CoreAudio renumbers a device when it reconnects or the Mac restarts; its UID stays the
/// same, so settings and other devices refer to it by UID.
fn device_uid(device_id: AudioDeviceID) -> Option<String> {
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioDevicePropertyDeviceUID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut uid: *const CFString = std::ptr::null();
    let mut size = std::mem::size_of::<*const CFString>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(
            device_id,
            std::ptr::NonNull::from(&address),
            0,
            std::ptr::null(),
            std::ptr::NonNull::from(&mut size),
            std::ptr::NonNull::from(&mut uid).cast(),
        )
    };
    if status != 0 {
        return None;
    }
    // The UID is returned retained; taking ownership releases it.
    let uid = unsafe { CFRetained::from_raw(std::ptr::NonNull::new(uid.cast_mut())?) };
    Some(uid.to_string())
}

fn device_for_uid(uid: &str) -> Result<AudioDeviceID, String> {
    output_device_ids()?
        .into_iter()
        .find(|device_id| device_uid(*device_id).as_deref() == Some(uid))
        .ok_or_else(|| "The selected CoreAudio device is not connected".to_owned())
}

struct RenderBlock {
    generation: u64,
    samples: Vec<i32>,
}

impl AudioOutput for PlatformOutput {
    fn list_devices() -> Result<Vec<NativeAudioDevice>, String> {
        let default_device_id = get_default_device_id(false);

        output_device_ids()?
            .into_iter()
            // A device without a UID can't be found again, so it can't be chosen.
            .filter_map(|device_id| device_uid(device_id).map(|uid| (device_id, uid)))
            .map(|(device_id, uid)| {
                let name = get_device_name(device_id).map_err(coreaudio_error)?;

                Ok(NativeAudioDevice {
                    id: uid,
                    name,
                    is_default: Some(device_id) == default_device_id,
                })
            })
            .collect()
    }

    fn open(spec: StreamSpec) -> Result<Self, String> {
        Self::open_device(spec, None)
    }

    fn open_device(spec: StreamSpec, device_id: Option<&str>) -> Result<Self, String> {
        Self::open_device_with_mode(spec, device_id, true, false)
    }

    fn open_device_with_mode(
        spec: StreamSpec,
        selected_device_id: Option<&str>,
        exclusive_mode: bool,
        processed: bool,
    ) -> Result<Self, String> {
        let device_id = match selected_device_id {
            Some(uid) => device_for_uid(uid)?,
            None => get_default_device_id(false)
                .ok_or_else(|| "No default CoreAudio output device is available".to_owned())?,
        };

        let owns_hog_mode = if exclusive_mode {
            claim_hog_mode(device_id)?
        } else {
            false
        };
        let result = Self::open_configured(
            spec,
            device_id,
            owns_hog_mode,
            exclusive_mode,
            processed,
            selected_device_id.is_none(),
        );

        if result.is_err() && owns_hog_mode {
            let _ = toggle_hog_mode(device_id);
        }

        result
    }

    fn start(&mut self) -> Result<(), String> {
        if !self.started {
            // A time from before the unit stopped says nothing about when it plays now.
            self.timing.taken_until.store(0, Ordering::SeqCst);
            self.audio_unit.start().map_err(coreaudio_error)?;
            self.started = true;
        }
        Ok(())
    }

    fn pause(&mut self) -> Result<(), String> {
        if self.started {
            self.audio_unit.stop().map_err(coreaudio_error)?;
            self.started = false;
        }
        Ok(())
    }

    fn reset(&mut self) -> Result<(), String> {
        self.pause()?;
        self.generation.fetch_add(1, Ordering::AcqRel);
        self.queued_samples.store(0, Ordering::Release);
        Ok(())
    }

    fn set_gain(&mut self, gain: f64) -> Result<(), String> {
        if !gain.is_finite() || !(0.0..=1.0).contains(&gain) {
            return Err("The CoreAudio gain must be between 0 and 1".to_owned());
        }
        self.gain_bits.store(gain.to_bits(), Ordering::Release);
        Ok(())
    }

    fn quantization_bits(&self) -> Option<u32> {
        self.physical_bits
    }

    fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String> {
        if first.is_empty() && second.is_empty() {
            return Ok(0);
        }
        let frames = ((first.len() + second.len()) / self.channels).min(MAX_RENDER_BLOCK_FRAMES);
        let sample_count = frames * self.channels;
        let mut block = match self.pool_rx.try_recv() {
            Ok(block) => block,
            Err(TryRecvError::Empty) => {
                thread::sleep(Duration::from_millis(1));
                return Ok(0);
            }
            Err(TryRecvError::Disconnected) => {
                return Err("The CoreAudio render callback stopped".to_owned());
            }
        };
        block.clear();
        block.extend(
            first
                .iter()
                .chain(second)
                .take(sample_count)
                .map(|sample| normalized_to_signed(*sample, 32) as i32),
        );
        let block = RenderBlock {
            generation: self.generation.load(Ordering::Acquire),
            samples: block,
        };
        self.queued_samples
            .fetch_add(sample_count as u64, Ordering::AcqRel);
        match self.ready_tx.try_send(block) {
            Ok(()) => Ok(frames),
            Err(TrySendError::Full(block)) => {
                subtract_queued_samples(&self.queued_samples, block.samples.len());
                let _ = self.pool_tx.try_send(block.samples);
                thread::sleep(Duration::from_millis(1));
                Ok(0)
            }
            Err(TrySendError::Disconnected(block)) => {
                subtract_queued_samples(&self.queued_samples, block.samples.len());
                let _ = self.pool_tx.try_send(block.samples);
                Err("The CoreAudio render callback stopped".to_owned())
            }
        }
    }

    fn queued_frames(&mut self) -> Result<usize, String> {
        Ok(self.queued_samples.load(Ordering::Acquire) as usize / self.channels)
    }

    fn sample_rate(&self) -> Option<u32> {
        Some(self.sample_rate)
    }

    fn configuration_changed(&mut self, _device_id: Option<&str>) -> bool {
        let now = Instant::now();
        if now < self.next_configuration_check {
            return false;
        }
        self.next_configuration_check = now + Duration::from_millis(250);
        (self.system_default && get_default_device_id(false).is_some_and(|id| id != self.device_id))
            || nominal_sample_rate(self.device_id).is_some_and(|rate| Some(rate) != self.device_rate)
    }

    fn presentation_latency(&self) -> Duration {
        self.presentation_latency
    }

    fn heard_in(&mut self) -> Option<Duration> {
        if !self.started {
            return None;
        }
        // Retried if a callback ran in between; a callback is short, so this rarely loops.
        for _ in 0..4 {
            let before = self.timing.sequence.load(Ordering::SeqCst);
            if before % 2 == 1 {
                std::hint::spin_loop();
                continue;
            }
            let queued = self.queued_samples.load(Ordering::SeqCst) as usize / self.channels;
            let taken_until = self.timing.taken_until.load(Ordering::SeqCst);
            let now = unsafe { mach_absolute_time() };
            if self.timing.sequence.load(Ordering::SeqCst) != before {
                continue;
            }
            if taken_until == 0 {
                return None;
            }
            let until_taken = (taken_until as f64 - now as f64) * host_tick_nanos() / 1e9;
            let seconds = until_taken.max(0.0) + queued as f64 / f64::from(self.sample_rate);
            return Some(Duration::from_secs_f64(seconds) + self.after_output_time);
        }
        None
    }

    fn is_drained(&mut self) -> Result<bool, String> {
        Ok(self.queued_samples.load(Ordering::Acquire) == 0)
    }
}

impl PlatformOutput {
    fn open_configured(
        mut spec: StreamSpec,
        device_id: AudioDeviceID,
        owns_hog_mode: bool,
        exclusive_mode: bool,
        processed: bool,
        system_default: bool,
    ) -> Result<Self, String> {
        let nominal_rate = nominal_sample_rate(device_id);
        let mut physical_bits = None;
        if exclusive_mode {
            // Untouched 16-bit audio goes out at its own depth. Everything else, processed
            // audio included, goes out at 24 bits, the most music ever carries; a 32-bit
            // format only pads it. Nothing drops below the source's depth.
            let find_format = |sample_rate: u32, processed: bool| {
                let physical_candidates: &[SampleFormat] = match spec.bits_per_sample {
                    0..=16 if !processed => &[
                        SampleFormat::I16,
                        SampleFormat::I24,
                        SampleFormat::I32,
                        SampleFormat::F32,
                    ],
                    0..=16 => &[
                        SampleFormat::I24,
                        SampleFormat::I32,
                        SampleFormat::F32,
                        SampleFormat::I16,
                    ],
                    _ => &[SampleFormat::I24, SampleFormat::I32, SampleFormat::F32],
                };
                physical_candidates
                    .iter()
                    .find_map(|sample_format| {
                        find_matching_physical_format(
                            device_id,
                            StreamFormat {
                                sample_rate: f64::from(sample_rate),
                                sample_format: *sample_format,
                                flags: LinearPcmFlags::empty(),
                                channels: spec.channels as u32,
                            },
                        )
                        .map(|description| (*sample_format, description))
                    })
            };
            let (rate, (physical_format, physical_description)) = find_format(spec.sample_rate, processed)
                .map(|format| (spec.sample_rate, format))
                .or_else(|| {
                    let rate = nominal_rate.filter(|rate| *rate != spec.sample_rate)?;
                    Some((rate, find_format(rate, true)?))
                })
                .ok_or_else(|| {
                    format!(
                        "The selected audio device does not support {} Hz, {} channel, {}-bit playback in CoreAudio exclusive mode",
                        spec.sample_rate, spec.channels, spec.bits_per_sample
                    )
                })?;
            spec.sample_rate = rate;
            set_device_physical_stream_format(device_id, physical_description)
                .map_err(coreaudio_error)?;
            physical_bits = match physical_format {
                SampleFormat::I16 => Some(16),
                // A 32-bit format still carries 24-bit music, which CoreAudio converts exactly.
                SampleFormat::I24 | SampleFormat::I32 => Some(24),
                _ => None,
            };
        } else if let Some(rate) = nominal_rate {
            spec.sample_rate = rate;
        }

        let mut audio_unit = if system_default && !exclusive_mode {
            AudioUnit::new(IOType::DefaultOutput).map_err(coreaudio_error)?
        } else {
            audio_unit_from_device_id(device_id, false).map_err(coreaudio_error)?
        };
        audio_unit
            .set_stream_format(
                StreamFormat {
                    sample_rate: f64::from(spec.sample_rate),
                    sample_format: SampleFormat::I32,
                    flags: LinearPcmFlags::IS_SIGNED_INTEGER | LinearPcmFlags::IS_PACKED,
                    channels: spec.channels as u32,
                },
                Scope::Input,
                Element::Output,
            )
            .map_err(coreaudio_error)?;

        let (ready_tx, ready_rx) = bounded::<RenderBlock>(RENDER_BLOCKS);
        let (pool_tx, pool_rx) = bounded::<Vec<i32>>(RENDER_BLOCKS);
        let callback_pool_tx = pool_tx.clone();
        let generation = Arc::new(AtomicU64::new(0));
        let callback_generation = generation.clone();
        let queued_samples = Arc::new(AtomicU64::new(0));
        let callback_queued_samples = queued_samples.clone();
        let gain_bits = Arc::new(AtomicU64::new(1.0_f64.to_bits()));
        let callback_gain_bits = gain_bits.clone();
        let timing = Arc::new(OutputTiming::default());
        let callback_timing = timing.clone();
        let sample_rate = spec.sample_rate;
        for _ in 0..RENDER_BLOCKS {
            let _ = pool_tx.try_send(Vec::with_capacity(MAX_RENDER_BLOCK_FRAMES * spec.channels));
        }
        let channels = spec.channels;
        let mut active_block = Vec::new();
        let mut active_offset = 0;
        let mut active_generation = 0;
        let mut current_gain = 1.0_f64;
        let mut target_gain = 1.0_f64;
        let mut gain_step = 0.0_f64;
        let mut gain_frames_remaining = 0_usize;
        let gain_ramp_frames = (spec.sample_rate as usize * GAIN_RAMP_MILLISECONDS / 1_000).max(1);
        let mut dither = Dither::default();
        type Args = render_callback::Args<data::Interleaved<i32>>;
        audio_unit
            .set_render_callback(move |args: Args| {
                callback_timing.sequence.fetch_add(1, Ordering::SeqCst);
                let output = args.data.buffer;
                output.fill(0);
                let requested_gain = f64::from_bits(callback_gain_bits.load(Ordering::Acquire));
                if requested_gain != target_gain {
                    target_gain = requested_gain;
                    gain_step = (target_gain - current_gain) / gain_ramp_frames as f64;
                    gain_frames_remaining = gain_ramp_frames;
                }
                let current_generation = callback_generation.load(Ordering::Acquire);
                if active_generation != current_generation && !active_block.is_empty() {
                    subtract_queued_samples(
                        &callback_queued_samples,
                        active_block.len().saturating_sub(active_offset),
                    );
                    active_block.clear();
                    active_offset = 0;
                    let _ = callback_pool_tx.try_send(std::mem::take(&mut active_block));
                }
                let mut output_offset = 0;
                while output_offset < output.len() {
                    if active_offset >= active_block.len() {
                        if !active_block.is_empty() {
                            active_block.clear();
                            let _ = callback_pool_tx.try_send(std::mem::take(&mut active_block));
                        }
                        match ready_rx.try_recv() {
                            Ok(block) => {
                                if block.generation == callback_generation.load(Ordering::Acquire) {
                                    active_block = block.samples;
                                    active_offset = 0;
                                    active_generation = block.generation;
                                } else {
                                    subtract_queued_samples(
                                        &callback_queued_samples,
                                        block.samples.len(),
                                    );
                                    let _ = callback_pool_tx.try_send(block.samples);
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    let count =
                        (active_block.len() - active_offset).min(output.len() - output_offset);
                    for sample_offset in 0..count {
                        if sample_offset % channels == 0 && gain_frames_remaining > 0 {
                            current_gain += gain_step;
                            gain_frames_remaining -= 1;
                            if gain_frames_remaining == 0 {
                                current_gain = target_gain;
                                gain_step = 0.0;
                            }
                        }
                        let sample = active_block[active_offset + sample_offset];
                        // Full volume passes samples through untouched; any other level is
                        // dithered to the hogged device's depth so CoreAudio never rounds it.
                        output[output_offset + sample_offset] = match physical_bits {
                            _ if current_gain == 1.0 => sample,
                            Some(bits) => normalized_to_signed(
                                dither.quantize_sample(
                                    f64::from(sample) / I32_SCALE * current_gain,
                                    bits,
                                ),
                                32,
                            ) as i32,
                            None => (f64::from(sample) * current_gain)
                                .round()
                                .clamp(i32::MIN as f64, i32::MAX as f64)
                                as i32,
                        };
                    }
                    subtract_queued_samples(&callback_queued_samples, count);
                    active_offset += count;
                    output_offset += count;
                }
                debug_assert_eq!(output.len() % channels, 0);
                // This buffer's first frame is heard (less the device's own latency) at the
                // time stamp; the queue's head follows straight after its last.
                let stamp = args.time_stamp;
                let taken_until = if stamp.mFlags.0 & HOST_TIME_VALID != 0 && stamp.mHostTime != 0 {
                    let frames = (output.len() / channels) as f64;
                    stamp.mHostTime + (frames / f64::from(sample_rate) * 1e9 / host_tick_nanos()).round() as u64
                } else {
                    0
                };
                callback_timing.taken_until.store(taken_until, Ordering::SeqCst);
                callback_timing.sequence.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
            .map_err(coreaudio_error)?;

        let unit_latency = audio_unit
            .get_property::<f64>(AUDIO_UNIT_LATENCY, Scope::Global, Element::Output)
            .ok()
            .filter(|seconds| seconds.is_finite() && (0.0..1.0).contains(seconds))
            .map_or(Duration::ZERO, Duration::from_secs_f64);
        let (device_delay, after_output_time) = device_latency(device_id, spec.sample_rate);
        let presentation_latency = device_delay + unit_latency;

        Ok(Self {
            audio_unit,
            device_id,
            ready_tx,
            pool_tx,
            pool_rx,
            generation,
            queued_samples,
            gain_bits,
            channels: spec.channels,
            physical_bits,
            started: false,
            owns_hog_mode,
            presentation_latency,
            after_output_time: after_output_time + unit_latency,
            sample_rate: spec.sample_rate,
            device_rate: nominal_sample_rate(device_id),
            system_default,
            next_configuration_check: Instant::now() + Duration::from_millis(250),
            timing,
        })
    }
}

impl Drop for PlatformOutput {
    fn drop(&mut self) {
        let _ = self.pause();
        if self.owns_hog_mode && get_hogging_pid(self.device_id).ok() == Some(process::id() as i32)
        {
            let _ = toggle_hog_mode(self.device_id);
        }
    }
}

fn claim_hog_mode(device_id: AudioDeviceID) -> Result<bool, String> {
    let process_id = process::id() as i32;
    match get_hogging_pid(device_id).map_err(coreaudio_error)? {
        owner if owner == process_id => Ok(false),
        -1 => {
            let owner = toggle_hog_mode(device_id).map_err(coreaudio_error)?;
            if owner == process_id {
                Ok(true)
            } else {
                Err("CoreAudio did not grant exclusive access".to_owned())
            }
        }
        owner => Err(format!(
            "The default audio device is already in use by process {owner}"
        )),
    }
}

fn coreaudio_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn subtract_queued_samples(counter: &AtomicU64, count: usize) {
    let _ = counter.fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
        Some(value.saturating_sub(count as u64))
    });
}
