const MIN_VOLUME: f64 = 0.0;
const MAX_VOLUME: f64 = 100.0;
const RAMP_MILLISECONDS: u32 = 15;

#[derive(Clone)]
pub struct GainStage {
    volume: f64,
    current_amplitude: f64,
    target_amplitude: f64,
    ramp_step: f64,
    ramp_frames_remaining: usize,
}

impl Default for GainStage {
    fn default() -> Self {
        Self {
            volume: MAX_VOLUME,
            current_amplitude: 1.0,
            target_amplitude: 1.0,
            ramp_step: 0.0,
            ramp_frames_remaining: 0,
        }
    }
}

impl GainStage {
    pub fn volume(&self) -> f64 {
        self.volume
    }

    pub fn set_volume(&mut self, volume: f64, sample_rate: Option<u32>) -> Result<(), String> {
        self.set_volume_with_ramp(volume, sample_rate, RAMP_MILLISECONDS)
    }

    pub fn set_volume_with_ramp(
        &mut self,
        volume: f64,
        sample_rate: Option<u32>,
        ramp_ms: u32,
    ) -> Result<(), String> {
        if !volume.is_finite() || !(MIN_VOLUME..=MAX_VOLUME).contains(&volume) {
            return Err("The native audio volume must be between 0 and 100".to_owned());
        }
        if volume == self.volume {
            return Ok(());
        }

        self.volume = volume;
        self.target_amplitude = volume / MAX_VOLUME;
        let ramp_frames = sample_rate
            .map(|rate| rate as usize * ramp_ms as usize / 1_000)
            .unwrap_or_default();
        if ramp_frames == 0 {
            self.current_amplitude = self.target_amplitude;
            self.ramp_step = 0.0;
            self.ramp_frames_remaining = 0;
        } else {
            self.ramp_step = (self.target_amplitude - self.current_amplitude) / ramp_frames as f64;
            self.ramp_frames_remaining = ramp_frames;
        }
        Ok(())
    }

    pub fn is_unity(&self) -> bool {
        self.ramp_frames_remaining == 0 && self.target_amplitude == 1.0
    }

    pub fn amplitude(&self) -> f64 {
        self.target_amplitude
    }

    pub fn settle(&mut self) {
        self.current_amplitude = self.target_amplitude;
        self.ramp_step = 0.0;
        self.ramp_frames_remaining = 0;
    }

    pub fn process_in_place(&mut self, samples: &mut [f64], channels: usize) {
        for frame in samples.chunks_exact_mut(channels) {
            if self.ramp_frames_remaining > 0 {
                self.current_amplitude += self.ramp_step;
                self.ramp_frames_remaining -= 1;
                if self.ramp_frames_remaining == 0 {
                    self.current_amplitude = self.target_amplitude;
                }
            }
            for sample in frame {
                *sample *= self.current_amplitude;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::GainStage;

    #[test]
    fn the_short_mute_ramp_spans_blocks_and_uses_the_same_gain_on_each_channel() {
        let mut gain = GainStage::default();
        gain.set_volume_with_ramp(0.0, Some(1000), 8).unwrap();

        let mut first = [1.0; 6];
        gain.process_in_place(&mut first, 2);
        assert_eq!(first, [0.875, 0.875, 0.75, 0.75, 0.625, 0.625]);

        let mut rest = [1.0; 12];
        gain.process_in_place(&mut rest, 2);
        assert_eq!(rest, [0.5, 0.5, 0.375, 0.375, 0.25, 0.25, 0.125, 0.125, 0.0, 0.0, 0.0, 0.0]);
    }
}
