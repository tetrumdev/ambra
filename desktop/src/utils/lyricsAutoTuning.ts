import { getPersistentItem, setPersistentItem } from "./persistentStorage";
import { bestCorrectionWith, fitTuning, parseSyncSamples, trustedCorrectionWith, type AutoSyncTuning, type OffsetEvidence, type SyncSample } from "./lyricsSyncModel";

export { LARGE_SHIFT_MS, defaultTuning, type AutoSyncTuning, type OffsetEvidence, type SyncSample } from "./lyricsSyncModel";

// Auto-sync sensitivity is learned from how the listener corrects it (lyricsSyncModel.ts).
const storageKey = "ambra.lyrics-autosync-samples.v1";

function readSamples() {
  try { return parseSyncSamples(getPersistentItem(storageKey)); } catch { return {}; }
}

const MAX_SAMPLES = 500;

let cachedTuning: AutoSyncTuning | null = null;

/**
 * Records where the listener left this song's timing. An edit is never downgraded by a
 * later viewing, and resetting the timing withdraws the sample.
 */
export function recordSyncSample(trackId: string, sample: SyncSample | null) {
  const samples = readSamples();
  const previous = samples[trackId];
  delete samples[trackId];
  if (sample) {
    if (sample.bestMs === null) return;
    const edited = sample.edited || (previous?.timing === sample.timing && previous.edited);
    samples[trackId] = { ...sample, edited };
  } else if (!previous) {
    return;
  }
  const trackIds = Object.keys(samples);
  for (const stale of trackIds.slice(0, Math.max(0, trackIds.length - MAX_SAMPLES))) delete samples[stale];
  try {
    setPersistentItem(storageKey, JSON.stringify(samples));
  } catch (error) {
    console.warn("Could not save lyric auto-sync feedback:", error);
  }
  cachedTuning = null;
}

export function autoSyncTuning(): AutoSyncTuning {
  cachedTuning ??= fitTuning(Object.values(readSamples()));
  return cachedTuning;
}

/** The correction at the best match, trusted or not, or null when nothing could be scored. */
export function bestCorrection(evidence: OffsetEvidence): number | null {
  return bestCorrectionWith(evidence, autoSyncTuning());
}

/** The correction to apply for this evidence under the current tuning, or null when it is not trusted. */
export function trustedCorrection(evidence: OffsetEvidence): number | null {
  return trustedCorrectionWith(evidence, autoSyncTuning());
}
