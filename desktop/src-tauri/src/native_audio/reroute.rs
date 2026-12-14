//! Another app can take this app's sound and play it itself, later: per-app volume and EQ tools
//! on macOS do, through Core Audio process taps. The device this app opens then reports none of
//! that delay, and the Mac is heard behind the rest of a synced group (FineTune added ~180 ms).
//! So it's measured: this app's own output and every other app's are recorded side by side on
//! one clock (`reroute.m`), and the lag at which this app's sound turns up in theirs is added
//! to the output's latency.
#[cfg(not(target_os = "macos"))]
use std::time::Duration;

#[cfg(target_os = "macos")]
pub use macos::{delay, wanted};

/// Elsewhere nothing reroutes an app's sound out of its sight.
#[cfg(not(target_os = "macos"))]
pub fn delay() -> Duration {
    Duration::ZERO
}

#[cfg(not(target_os = "macos"))]
pub fn wanted() {}

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        sync::{
            OnceLock,
            atomic::{AtomicU64, Ordering},
        },
        thread,
        time::{Duration, Instant},
    };

    /// Longest delay looked for.
    const MAX_LAG: Duration = Duration::from_secs(1);
    /// A match this close (normalized correlation) is this app's sound played again; one below
    /// `UNMATCHED` means it isn't there at all. In between, too unclear to change anything.
    const MATCHED: f64 = 0.5;
    const UNMATCHED: f64 = 0.2;
    /// Quieter than this (RMS), this app played too little to be recognized.
    const AUDIBLE_RMS: f64 = 1e-3;

    /// What one recording showed.
    #[derive(Debug, PartialEq)]
    enum Finding {
        /// This app's sound plays through another app this much later.
        Rerouted(Duration),
        /// No other app plays this app's sound.
        Direct,
        Unclear,
    }

    /// Finds `own` in `others`, up to `MAX_LAG` later, by cross-correlation.
    fn find(own: &[f32], others: &[f32], sample_rate: f64) -> Finding {
        use realfft::RealFftPlanner;
        let frames = own.len().min(others.len());
        let max_lag = ((MAX_LAG.as_secs_f64() * sample_rate) as usize).min(frames / 2);
        if frames < 1024 || max_lag == 0 || !sample_rate.is_finite() {
            return Finding::Unclear;
        }
        let energy = |samples: &[f32]| samples.iter().map(|sample| f64::from(*sample).powi(2)).sum::<f64>();
        // Only what lines up with `others` at every lag looked for: the start of this app's sound.
        let own = &own[..frames - max_lag];
        let others = &others[..frames];
        let own_energy = energy(own);
        if (own_energy / own.len() as f64).sqrt() < AUDIBLE_RMS {
            return Finding::Unclear;
        }
        let size = (frames * 2).next_power_of_two();
        let mut planner = RealFftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(size);
        let inverse = planner.plan_fft_inverse(size);
        let spectrum = |samples: &[f32]| {
            let mut input = forward.make_input_vec();
            input[..samples.len()].copy_from_slice(samples);
            let mut output = forward.make_output_vec();
            forward.process(&mut input, &mut output).ok().map(|()| output)
        };
        let (Some(a), Some(b)) = (spectrum(own), spectrum(others)) else { return Finding::Unclear };
        let mut product: Vec<_> = a.iter().zip(&b).map(|(a, b)| a.conj() * b).collect();
        let mut correlation = inverse.make_output_vec();
        if inverse.process(&mut product, &mut correlation).is_err() {
            return Finding::Unclear;
        }
        // Each lag against the energy of the part of `others` it lines up with.
        let squares: Vec<f64> = others.iter().map(|sample| f64::from(*sample).powi(2)).collect();
        let mut window: f64 = squares[..own.len()].iter().sum();
        let mut best = (0, 0.0_f64);
        for lag in 0..=max_lag {
            if lag > 0 {
                window += squares[lag + own.len() - 1] - squares[lag - 1];
            }
            let score = f64::from(correlation[lag]) / size as f64 / (own_energy * window.max(1e-12)).sqrt();
            if score > best.1 {
                best = (lag, score);
            }
        }
        if best.1 >= MATCHED {
            Finding::Rerouted(Duration::from_secs_f64(best.0 as f64 / sample_rate))
        } else if best.1 < UNMATCHED {
            Finding::Direct
        } else {
            Finding::Unclear
        }
    }

    unsafe extern "C" {
        fn ambra_reroute_others_playing() -> i32;
        fn ambra_reroute_capture(seconds: f64, own: *mut f32, others: *mut f32, capacity: usize, frames: *mut usize, sample_rate: *mut f64) -> i32;
    }

    /// How long each recording lasts: enough music to recognize, little enough to repeat.
    const RECORDING: Duration = Duration::from_secs(3);
    /// How often a synced group's output is measured again (the tool may be quit or changed).
    const MEASURE_EVERY: Duration = Duration::from_secs(30);
    /// How often it's checked that some other app still plays at all.
    const CHECK_EVERY: Duration = Duration::from_secs(2);
    /// A synced output asked within this long ago is still in its group.
    const WANTED_FOR: Duration = Duration::from_secs(5);

    static DELAY_US: AtomicU64 = AtomicU64::new(0);
    /// Milliseconds after `start()` that a synced output last asked; 0 for never.
    static WANTED_AT_MS: AtomicU64 = AtomicU64::new(0);

    fn start() -> Instant {
        static START: OnceLock<Instant> = OnceLock::new();
        *START.get_or_init(|| {
            thread::Builder::new()
                .name("ambra-reroute-timing".into())
                .spawn(watch)
                .ok();
            Instant::now()
        })
    }

    /// How much later than its device says this app's sound is heard, as last measured.
    pub fn delay() -> Duration {
        start();
        Duration::from_micros(DELAY_US.load(Ordering::Relaxed))
    }

    /// A synced output plays: measure it. Recording other apps' sound needs macOS's permission,
    /// which is only asked for where timing matters this much.
    pub fn wanted() {
        let since = start().elapsed().as_millis() as u64;
        WANTED_AT_MS.store(since.max(1), Ordering::Relaxed);
    }

    fn watch() {
        let mut measured: Option<Instant> = None;
        loop {
            thread::sleep(CHECK_EVERY);
            // With no other app playing, none can be playing this one's sound.
            if unsafe { ambra_reroute_others_playing() } == 0 {
                DELAY_US.store(0, Ordering::Relaxed);
                continue;
            }
            let wanted_at = WANTED_AT_MS.load(Ordering::Relaxed);
            let wanted = wanted_at > 0 && start().elapsed().saturating_sub(Duration::from_millis(wanted_at)) < WANTED_FOR;
            if !wanted || measured.is_some_and(|at| at.elapsed() < MEASURE_EVERY) {
                continue;
            }
            measured = Some(Instant::now());
            match measure() {
                Finding::Rerouted(delay) => DELAY_US.store(delay.as_micros() as u64, Ordering::Relaxed),
                Finding::Direct => DELAY_US.store(0, Ordering::Relaxed),
                Finding::Unclear => {}
            }
        }
    }

    fn measure() -> Finding {
        // Room for the recording at up to 192 kHz.
        let capacity = (RECORDING.as_secs_f64() * 192_000.0) as usize;
        let mut own = vec![0.0_f32; capacity];
        let mut others = vec![0.0_f32; capacity];
        let (mut frames, mut sample_rate) = (0_usize, 0.0_f64);
        let status = unsafe {
            ambra_reroute_capture(RECORDING.as_secs_f64(), own.as_mut_ptr(), others.as_mut_ptr(), capacity, &mut frames, &mut sample_rate)
        };
        if status != 0 || frames == 0 {
            return Finding::Unclear;
        }
        find(&own[..frames], &others[..frames], sample_rate)
    }
}
