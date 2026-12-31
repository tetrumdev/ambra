use super::{NativeAudioDevice, StreamSpec};

mod rate;
pub use rate::RateMatched;

pub trait AudioOutput {
    fn list_devices() -> Result<Vec<NativeAudioDevice>, String> {
        Err("Native audio device enumeration is not connected to this platform yet".to_owned())
    }

    fn open(spec: StreamSpec) -> Result<Self, String>
    where
        Self: Sized;

    fn open_device(spec: StreamSpec, device_id: Option<&str>) -> Result<Self, String>
    where
        Self: Sized,
    {
        match device_id {
            Some(_) => {
                Err("Selecting an audio device is not supported on this platform".to_owned())
            }
            None => Self::open(spec),
        }
    }

    /// `processed` means DSP will change the samples, so an exclusive stream asks for the
    /// device's widest integer format instead of the source's own bit depth.
    fn open_device_with_mode(
        spec: StreamSpec,
        device_id: Option<&str>,
        exclusive_mode: bool,
        _processed: bool,
    ) -> Result<Self, String>
    where
        Self: Sized,
    {
        if !exclusive_mode {
            return Err(
                "Shared native audio playback is not supported on this platform".to_owned(),
            );
        }
        Self::open_device(spec, device_id)
    }

    fn start(&mut self) -> Result<(), String>;
    fn pause(&mut self) -> Result<(), String>;
    fn reset(&mut self) -> Result<(), String>;
    /// The stream rate the backend actually opened, when it can report it.
    fn sample_rate(&self) -> Option<u32> {
        None
    }
    fn resampled_to(&self) -> Option<u32> {
        None
    }
    /// Whether a same-format song can still join this stream without resetting it.
    fn can_join_source(&self) -> bool {
        true
    }
    /// Whether this stream can join a new region to its queued audio.
    fn supports_splice(&self) -> bool {
        false
    }
    fn begin_splice(&mut self) {}
    fn set_interactive_buffering(&mut self, _enabled: bool) {}
    /// Whether a device selector resolves to this already-open stream.
    fn matches_device(&self, _device_id: Option<&str>) -> bool {
        false
    }
    /// Whether the host changed the device or its format since the stream opened. `device_id` is
    /// the selected device, None for the system default.
    fn configuration_changed(&mut self, _device_id: Option<&str>) -> bool {
        false
    }
    fn set_gain(&mut self, _gain: f64) -> Result<(), String> {
        Ok(())
    }
    /// Integer resolution the device itself receives, which processed audio is dithered to.
    /// None when the path ends in floating point and needs no requantization.
    fn quantization_bits(&self) -> Option<u32> {
        None
    }
    /// Closes an output that is done for now (paused long enough, the queue ended, or playback
    /// failed), as opposed to one replaced by a new stream at once.
    fn hand_back(self)
    where
        Self: Sized,
    {
    }
    fn write(&mut self, first: &[f64], second: &[f64]) -> Result<usize, String>;
    /// Frames written and not yet taken by the device.
    fn queued_frames(&mut self) -> Result<usize, String>;
    /// Frames that can play while no new decoded samples are arriving.
    fn playable_frames(&mut self) -> Result<usize, String> {
        self.queued_frames()
    }
    /// How long the device takes to make a sample heard once it has left `queued_frames`:
    /// its own buffering and conversion, as the platform reports them. Synced outputs start
    /// that much earlier so they're heard together.
    fn presentation_latency(&self) -> std::time::Duration {
        std::time::Duration::ZERO
    }
    /// How long until the next frame written is heard, timed from the device's own clock where
    /// the platform reports it. None leaves the estimate from `queued_frames` and
    /// `presentation_latency`, which only moves in whole device periods.
    fn heard_in(&mut self) -> Option<std::time::Duration> {
        None
    }
    fn is_drained(&mut self) -> Result<bool, String>;
}

fn normalized_to_signed(sample: f64, bits: u32) -> i64 {
    let scale = (1_u64 << (bits - 1)) as f64;
    (sample.clamp(-1.0, 1.0) * scale)
        .round()
        .clamp(-scale, scale - 1.0) as i64
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn writable_frames(available_frames: usize, sample_count: usize, channels: usize) -> usize {
    available_frames.min(sample_count / channels)
}


#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "windows")]
pub use windows::{PlatformOutput, register_playback_thread};

/// Gives the playback thread audio scheduling priority where the platform offers it.
#[cfg(not(target_os = "windows"))]
pub fn register_playback_thread() {}

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "macos")]
pub use macos::PlatformOutput;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
mod reservation;

#[cfg(target_os = "linux")]
mod system_audio;

#[cfg(target_os = "linux")]
pub use linux::PlatformOutput;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub struct PlatformOutput;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
impl AudioOutput for PlatformOutput {
    fn open(_spec: StreamSpec) -> Result<Self, String> {
        Err("Native audio playback is only available on Windows, macOS and Linux".to_owned())
    }

    fn start(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn pause(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn reset(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn write(&mut self, _first: &[f64], _second: &[f64]) -> Result<usize, String> {
        Ok(0)
    }

    fn queued_frames(&mut self) -> Result<usize, String> {
        Ok(0)
    }

    fn is_drained(&mut self) -> Result<bool, String> {
        Ok(true)
    }
}
