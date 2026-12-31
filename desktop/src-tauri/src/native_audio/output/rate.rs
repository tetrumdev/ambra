use super::{AudioOutput, NativeAudioDevice, StreamSpec};
use crate::native_audio::{dither::Dither, dsp::sinc_resampler};
use rubato::{Resampler, SincFixedIn};
use std::time::Duration;

const BLOCK_FRAMES: usize = 512;

/// Runs after the native DSP. The worker continues to count frames at the source rate,
/// including when it retrieves queued audio for a seek, handoff, or synced start.
pub struct RateMatched<O> {
    output: O,
    conversion: Option<Conversion>,
}

struct Conversion {
    source_rate: u32,
    output_rate: u32,
    channels: usize,
    sinc: SincFixedIn<f64>,
    input: Vec<Vec<f64>>,
    planar: Vec<Vec<f64>>,
    pending: Vec<f64>,
    pending_offset: usize,
    buffered_frames: usize,
    input_frames: u64,
    generated_frames: u64,
    written_frames: u64,
    finishing: bool,
    dither: Dither,
}

impl Conversion {
    fn new(spec: StreamSpec, output_rate: u32) -> Result<Self, String> {
        if !crate::live_pcm::supports_sample_rate(output_rate) || spec.sample_rate == 0 {
            return Err("The device returned an unsupported playback sample rate".into());
        }
        let sinc = sinc_resampler(spec.sample_rate, output_rate, BLOCK_FRAMES, spec.channels)?;
        Ok(Self {
            source_rate: spec.sample_rate,
            output_rate,
            channels: spec.channels,
            input: sinc.input_buffer_allocate(true),
            planar: sinc.output_buffer_allocate(true),
            pending: Vec::with_capacity(sinc.output_frames_max() * spec.channels),
            sinc,
            pending_offset: 0,
            buffered_frames: 0,
            input_frames: 0,
            generated_frames: 0,
            written_frames: 0,
            finishing: false,
            dither: Dither::default(),
        })
    }

    fn reset(&mut self) {
        self.sinc.reset();
        self.pending.clear();
        self.pending_offset = 0;
        self.buffered_frames = 0;
        self.input_frames = 0;
        self.generated_frames = 0;
        self.written_frames = 0;
        self.finishing = false;
    }

    fn target_frames(&self) -> u64 {
        let scaled = self.input_frames * u64::from(self.output_rate);
        let rate = u64::from(self.source_rate);
        if self.finishing {
            scaled.div_ceil(rate)
        } else {
            scaled / rate
        }
    }

    fn append(&mut self, first: &[f64], second: &[f64]) -> usize {
        let frames =
            ((first.len() + second.len()) / self.channels).min(BLOCK_FRAMES - self.buffered_frames);
        for (index, sample) in first
            .iter()
            .chain(second)
            .take(frames * self.channels)
            .enumerate()
        {
            self.input[index % self.channels][self.buffered_frames + index / self.channels] =
                *sample;
        }
        self.buffered_frames += frames;
        self.input_frames += frames as u64;
        frames
    }

    fn render(&mut self, bits: Option<u32>) -> Result<(), String> {
        for channel in &mut self.input {
            channel[self.buffered_frames..].fill(0.0);
        }
        let (_, frames) = self
            .sinc
            .process_into_buffer(&self.input, &mut self.planar, None)
            .map_err(|error| format!("Audio resampling failed: {error}"))?;
        // The fixed-input sinc converter holds back its right-hand window. Its first
        // output already starts at the input origin; the pending window drains at EOF.
        let frames =
            frames.min(self.target_frames().saturating_sub(self.generated_frames) as usize);
        self.pending.clear();
        self.pending_offset = 0;
        for frame in 0..frames {
            self.pending
                .extend(self.planar.iter().map(|channel| channel[frame]));
        }
        if let Some(bits) = bits {
            self.dither.quantize(&mut self.pending, bits);
        }
        self.generated_frames += frames as u64;
        self.buffered_frames = 0;
        Ok(())
    }

    fn flush(&mut self, output: &mut impl AudioOutput) -> Result<bool, String> {
        if self.pending_offset < self.pending.len() {
            let frames = output.write(&self.pending[self.pending_offset..], &[])?;
            self.pending_offset += frames * self.channels;
            self.written_frames += frames as u64;
        }
        Ok(self.pending_offset == self.pending.len())
    }

    fn queued_source_frames(&self, device_frames: usize) -> usize {
        let emitted = self.written_frames.saturating_sub(device_frames as u64);
        if self.finishing && emitted >= self.target_frames() {
            return 0;
        }
        let played = emitted * u64::from(self.source_rate) / u64::from(self.output_rate);
        self.input_frames.saturating_sub(played) as usize
    }
}

impl<O: AudioOutput> RateMatched<O> {
    fn wrap(output: O, spec: StreamSpec) -> Result<Self, String> {
        let conversion = output
            .sample_rate()
            .filter(|rate| *rate != spec.sample_rate)
            .map(|rate| Conversion::new(spec, rate))
            .transpose()?;
        Ok(Self { output, conversion })
    }
}

impl<O: AudioOutput> AudioOutput for RateMatched<O> {
    fn list_devices() -> Result<Vec<NativeAudioDevice>, String> {
        O::list_devices()
    }
    fn open(spec: StreamSpec) -> Result<Self, String> {
        Self::wrap(O::open(spec)?, spec)
    }
    fn open_device(spec: StreamSpec, device_id: Option<&str>) -> Result<Self, String> {
        Self::wrap(O::open_device(spec, device_id)?, spec)
    }
    fn open_device_with_mode(
        spec: StreamSpec,
        device_id: Option<&str>,
        exclusive: bool,
        processed: bool,
    ) -> Result<Self, String> {
        Self::wrap(
            O::open_device_with_mode(spec, device_id, exclusive, processed)?,
            spec,
        )
    }
    fn start(&mut self) -> Result<(), String> {
        self.output.start()
    }
    fn pause(&mut self) -> Result<(), String> {
        self.output.pause()
    }
    fn reset(&mut self) -> Result<(), String> {
        self.output.reset()?;
        if let Some(conversion) = &mut self.conversion {
            conversion.reset();
        }
        Ok(())
    }
    fn resampled_to(&self) -> Option<u32> {
        self.conversion
            .as_ref()
            .map(|conversion| conversion.output_rate)
    }
    fn can_join_source(&self) -> bool {
        self.conversion
            .as_ref()
            .is_none_or(|conversion| !conversion.finishing)
    }
    fn supports_splice(&self) -> bool {
        self.conversion.is_none() && self.output.supports_splice()
    }
    fn begin_splice(&mut self) {
        self.output.begin_splice();
    }
    fn set_interactive_buffering(&mut self, enabled: bool) {
        self.output.set_interactive_buffering(enabled);
    }
    fn matches_device(&self, id: Option<&str>) -> bool {
        self.output.matches_device(id)
    }
    fn configuration_changed(&mut self, device_id: Option<&str>) -> bool {
        self.output.configuration_changed(device_id)
    }
    fn set_gain(&mut self, gain: f64) -> Result<(), String> {
        self.output.set_gain(gain)
    }
    fn quantization_bits(&self) -> Option<u32> {
        // Dither after the sinc filter at the actual integer output resolution.
        self.conversion
            .is_none()
            .then(|| self.output.quantization_bits())
            .flatten()
    }
    fn hand_back(self) {
        self.output.hand_back();
    }
    fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String> {
        let Some(conversion) = &mut self.conversion else {
            return self.output.write(first, second);
        };
        if !conversion.flush(&mut self.output)? {
            return Ok(0);
        }
        let frames = conversion.append(first, second);
        if conversion.buffered_frames == BLOCK_FRAMES {
            conversion.render(self.output.quantization_bits())?;
            conversion.flush(&mut self.output)?;
        }
        Ok(frames)
    }
    fn queued_frames(&mut self) -> Result<usize, String> {
        let Some(conversion) = &mut self.conversion else {
            return self.output.queued_frames();
        };
        conversion.flush(&mut self.output)?;
        Ok(conversion.queued_source_frames(self.output.queued_frames()?))
    }
    fn playable_frames(&mut self) -> Result<usize, String> {
        if let Some(conversion) = &mut self.conversion {
            conversion.flush(&mut self.output)?;
        }
        self.output.queued_frames()
    }
    fn presentation_latency(&self) -> Duration {
        self.output.presentation_latency()
    }
    fn heard_in(&mut self) -> Option<Duration> {
        // During conversion the worker uses the source-rate queue length, which includes
        // input still in the filter, in addition to the device's presentation latency.
        if self.conversion.is_some() {
            None
        } else {
            self.output.heard_in()
        }
    }
    fn is_drained(&mut self) -> Result<bool, String> {
        if let Some(conversion) = &mut self.conversion {
            conversion.finishing = true;
            if !conversion.flush(&mut self.output)? {
                return Ok(false);
            }
            if conversion.generated_frames < conversion.target_frames() {
                conversion.render(self.output.quantization_bits())?;
                conversion.flush(&mut self.output)?;
                return Ok(false);
            }
        }
        self.output.is_drained()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Device {
        rate: u32,
        samples: Vec<f64>,
        queued: usize,
    }

    impl AudioOutput for Device {
        fn open(spec: StreamSpec) -> Result<Self, String> {
            Ok(Self {
                rate: spec.sample_rate,
                samples: Vec::new(),
                queued: 0,
            })
        }
        fn sample_rate(&self) -> Option<u32> {
            Some(self.rate)
        }
        fn start(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn pause(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn reset(&mut self) -> Result<(), String> {
            self.queued = 0;
            Ok(())
        }
        fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String> {
            let frames = ((first.len() + second.len()) / 2).min(113 - self.queued);
            self.samples
                .extend(first.iter().chain(second).take(frames * 2).copied());
            self.queued += frames;
            Ok(frames)
        }
        fn queued_frames(&mut self) -> Result<usize, String> {
            Ok(self.queued)
        }
        fn is_drained(&mut self) -> Result<bool, String> {
            Ok(self.queued == 0)
        }
    }

    fn spec(sample_rate: u32) -> StreamSpec {
        StreamSpec {
            sample_rate,
            channels: 2,
            bits_per_sample: 24,
            requantize: false,
        }
    }

    fn write_and_drain(output: &mut RateMatched<Device>, source: &[f64]) {
        let mut position = 0;
        while position < source.len() {
            let remaining = &source[position..];
            let (first, second) = remaining.split_at(remaining.len().min(31));
            position += output.write(first, second).unwrap() * 2;
            output.output.queued = 0;
        }
        for _ in 0..30 {
            output.output.queued = 0;
            if output.is_drained().unwrap() {
                assert_eq!(output.queued_frames().unwrap(), 0);
                return;
            }
        }
        panic!("output did not drain");
    }

    #[test]
    fn same_rate_passes_every_sample_through_unmodified() {
        let mut output = RateMatched::<Device>::open(spec(48_000)).unwrap();
        let source: Vec<_> = (0..526).map(|n| f64::from(n) / 16_777_216.0).collect();
        write_and_drain(&mut output, &source);
        assert_eq!(output.resampled_to(), None);
        assert_eq!(output.output.samples, source);
    }

    #[test]
    fn sinc_preserves_duration_alignment_and_channels_across_short_writes() {
        let mut output =
            RateMatched::wrap(Device::open(spec(48_000)).unwrap(), spec(44_100)).unwrap();
        let frames = 4_579u64;
        let signal = |frame: u64, rate: f64| {
            (2.0 * std::f64::consts::PI * 1_000.0 * frame as f64 / rate).sin() * 0.5
        };
        let source: Vec<_> = (0..frames)
            .flat_map(|frame| [signal(frame, 44_100.0), 0.0])
            .collect();
        write_and_drain(&mut output, &source);
        assert_eq!(output.resampled_to(), Some(48_000));
        assert_eq!(
            output.output.samples.len() / 2,
            (frames * 48_000).div_ceil(44_100) as usize
        );
        let samples = output.output.samples.chunks_exact(2);
        assert!(samples.clone().all(|frame| frame[1] == 0.0));
        let worst = samples
            .enumerate()
            .skip(400)
            .take(3_000)
            .map(|(frame, samples)| (samples[0] - signal(frame as u64, 48_000.0)).abs())
            .fold(0.0, f64::max);
        assert!(worst < 0.04, "phase or amplitude error: {worst}");
    }

    #[test]
    fn downsampling_rejects_out_of_band_audio_and_reset_discards_old_frames() {
        let mut output =
            RateMatched::wrap(Device::open(spec(48_000)).unwrap(), spec(96_000)).unwrap();
        assert_eq!(output.write(&[0.7; 1024], &[]).unwrap(), BLOCK_FRAMES);
        output.reset().unwrap();
        output.output.samples.clear();
        let source: Vec<_> = (0..4097)
            .flat_map(|frame| {
                let sample = (2.0 * std::f64::consts::PI * 30_000.0 * f64::from(frame) / 96_000.0)
                    .sin()
                    * 0.5;
                [sample; 2]
            })
            .collect();
        write_and_drain(&mut output, &source);
        assert_eq!(output.output.samples.len(), 4098);
        assert!(
            output.output.samples[400..3600]
                .iter()
                .all(|sample| sample.abs() < 0.0001)
        );
    }
}
