// Pure, so mobile can share these without pulling in desktop storage.
/** The longest output latency the engine accepts (native_audio/settings.rs). */
export const MAX_OUTPUT_LATENCY_MS = 2000;

/** ReplayGain's reference loudness, and the range a listener may move the target within (matches the engine). */
export const REFERENCE_LUFS = -18;
export const MIN_TARGET_LUFS = -30;
export const MAX_TARGET_LUFS = -6;
