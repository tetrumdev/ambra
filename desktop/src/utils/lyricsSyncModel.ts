/**
 * Lyric timing shared by the desktop app and the phone: what a listener chose for a song, what
 * auto-sync found in it, and how far that finding is trusted. Pure, so both apps run the same
 * rules on the same synced state; each app's storage lives in the files that import this.
 */
import { lyricsSources, type LyricLine, type LyricsSource, type TrackLyrics } from "./lyricsWire";

export const MAX_CORRECTION_MS = 60_000;

/** A listener's own timing choices for one track, kept across sessions. */
export type LyricSyncOverride = {
  /** Milliseconds added to the lyrics' own offset; replaces automatic detection. */
  correctionMs?: number;
  /** Show the lyrics as plain text even though they are timed. */
  unsynced?: boolean;
  /** The one lyrics provider chosen for this track instead of the automatic pick. */
  source?: LyricsSource;
};

export function parseLyricSyncOverrides(text: string | null): Record<string, LyricSyncOverride> {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    const overrides: Record<string, LyricSyncOverride> = {};
    for (const [trackId, entry] of Object.entries(value)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { correctionMs, unsynced, source } = entry as Record<string, unknown>;
      const override: LyricSyncOverride = {};
      if (typeof correctionMs === "number" && Number.isFinite(correctionMs)
        && Math.abs(correctionMs) <= MAX_CORRECTION_MS) override.correctionMs = correctionMs;
      if (unsynced === true) override.unsynced = true;
      if (lyricsSources.includes(source as LyricsSource)) override.source = source as LyricsSource;
      if (Object.keys(override).length) overrides[trackId] = override;
    }
    return overrides;
  } catch {
    return {};
  }
}

/**
 * Auto-sync sensitivity, learned from how the listener corrects it.
 *
 * Each analysis yields a best shift and how strongly it stands out. Whether that is
 * trusted used to be fixed thresholds; instead, every song the listener retimes (or
 * watches without retiming) becomes a sample of where the lyrics really belong, and
 * the thresholds and any steady lag are re-fit to those samples.
 */

/** What one analysis found, before deciding whether to trust it. */
export type OffsetEvidence = {
  /** Milliseconds to add to the lyric offset at the best match; null when nothing could be scored. */
  bestMs: number | null;
  prominence: number;
  /** Lead over the strongest rival peak; null when there is no rival. */
  margin: number | null;
  /** Playback milliseconds where the singing stops; null when the recording can't tell. */
  vocalEndMs?: number | null;
  /** Matched against the server's isolated vocals rather than estimated from the mix. */
  vocal?: boolean;
};

export type AutoSyncTuning = {
  minProminence: number;
  minMargin: number;
  /** Added to every detected shift, for a lag the listener corrects on every song. */
  biasMs: number;
};

export const defaultTuning: AutoSyncTuning = { minProminence: 4, minMargin: 0.75, biasMs: 0 };

/** Shifts smaller than this are left alone; they are within what a listener notices. */
const MIN_CORRECTION_MS = 150;
/** Isolated vocals place phrases to within a frame or two, so smaller shifts are real. */
const MIN_VOCAL_CORRECTION_MS = 40;
/**
 * Lyrics matched to the recording are rarely off by more than a second or two. A larger shift
 * is far more often a repeated section scoring well than a real offset, so it needs much
 * stronger evidence, and an untrusted guess this large is never applied.
 */
export const LARGE_SHIFT_MS = 3000;
const LARGE_PROMINENCE_FACTOR = 2;
const LARGE_MARGIN_FACTOR = 3;
/** A detection within this of where the listener settled counts as right; nudges move in 100 ms steps. */
const MATCH_TOLERANCE_MS = 250;
/** Samples needed before the thresholds move away from the defaults. */
const MIN_SAMPLES = 5;
/** Samples needed before a steady lag is corrected for. */
const MIN_BIAS_SAMPLES = 4;
const MAX_BIAS_MS = 400;
/** A wrong jump is worse than leaving the original timing, so it costs more. */
const FALSE_ACCEPT_COST = 2;
const MISSED_COST = 1;
/** Pulls the fit towards the defaults, so a handful of songs only nudges it. */
const PRIOR_WEIGHT = 0.15;
/** Retiming a song is direct evidence; watching without retiming is weaker. */
const EDIT_WEIGHT = 1;
const WATCH_WEIGHT = 0.5;

const prominenceSteps = Array.from({ length: 23 }, (_, i) => 2.5 + i * 0.25);
const marginSteps = Array.from({ length: 9 }, (_, i) => i * 0.25);

export type SyncSample = OffsetEvidence & {
  /** Identifies the lyric timing the sample was taken against. */
  timing: string;
  /** Where the listener left the timing, as milliseconds added to the lyric offset. */
  finalMs: number;
  edited: boolean;
};

export function parseSyncSamples(text: string | null): Record<string, SyncSample> {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    const samples: Record<string, SyncSample> = {};
    for (const [trackId, entry] of Object.entries(value)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { timing, bestMs, prominence, margin, finalMs, edited } = entry as Record<string, unknown>;
      if (typeof timing !== "string" || typeof finalMs !== "number" || !Number.isFinite(finalMs)) continue;
      if (typeof bestMs !== "number" || typeof prominence !== "number") continue;
      samples[trackId] = {
        timing,
        bestMs,
        prominence,
        margin: typeof margin === "number" ? margin : null,
        finalMs,
        edited: edited === true,
      };
    }
    return samples;
  } catch {
    return {};
  }
}

const accepts = (evidence: OffsetEvidence, minProminence: number, minMargin: number) =>
  evidence.bestMs !== null &&
  evidence.prominence >= minProminence &&
  (evidence.margin === null || evidence.margin >= minMargin);

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function fitTuning(samples: SyncSample[]): AutoSyncTuning {
  // A steady gap between the detector and where the listener settles is lag, not a miss.
  // Only edits say where the lyrics belong; a watched song just echoes the correction it was shown.
  const close = samples.filter(
    (sample) => sample.edited && Math.abs(sample.finalMs - sample.bestMs!) <= MATCH_TOLERANCE_MS * 2,
  );
  const bias = close.length >= MIN_BIAS_SAMPLES
    ? Math.max(-MAX_BIAS_MS, Math.min(MAX_BIAS_MS, Math.round(median(close.map((sample) => sample.finalMs - sample.bestMs!)) / 10) * 10))
    : 0;
  if (samples.length < MIN_SAMPLES) return { ...defaultTuning, biasMs: bias };
  let best = defaultTuning;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const minProminence of prominenceSteps) {
    for (const minMargin of marginSteps) {
      let cost =
        PRIOR_WEIGHT *
        (Math.abs(minProminence - defaultTuning.minProminence) / 0.5 +
          Math.abs(minMargin - defaultTuning.minMargin) / 0.5);
      for (const sample of samples) {
        const weight = sample.edited ? EDIT_WEIGHT : WATCH_WEIGHT;
        const right = Math.abs(sample.bestMs! + bias - sample.finalMs) <= MATCH_TOLERANCE_MS;
        // Where the original timing was already right, rejecting costs nothing either way.
        const needed = Math.abs(sample.finalMs) >= MIN_CORRECTION_MS;
        if (accepts(sample, minProminence, minMargin)) {
          if (!right) cost += FALSE_ACCEPT_COST * weight;
        } else if (right && needed) {
          cost += MISSED_COST * weight;
        }
      }
      if (cost < bestCost - 1e-9) {
        bestCost = cost;
        best = { minProminence, minMargin, biasMs: bias };
      }
    }
  }
  return best;
}

/** The correction at the best match, trusted or not, or null when nothing could be scored. */
export function bestCorrectionWith(evidence: OffsetEvidence, tuning: AutoSyncTuning): number | null {
  return evidence.bestMs === null ? null : evidence.bestMs + tuning.biasMs;
}

/** The correction to apply for this evidence under the current tuning, or null when it is not trusted. */
export function trustedCorrectionWith(evidence: OffsetEvidence, tuning: AutoSyncTuning): number | null {
  if (!accepts(evidence, tuning.minProminence, tuning.minMargin)) return null;
  const correctionMs = bestCorrectionWith(evidence, tuning)!;
  if (Math.abs(correctionMs) > LARGE_SHIFT_MS && !accepts(evidence,
    tuning.minProminence * LARGE_PROMINENCE_FACTOR, Math.max(tuning.minMargin, 0.25) * LARGE_MARGIN_FACTOR)) return null;
  return Math.abs(correctionMs) < (evidence.vocal ? MIN_VOCAL_CORRECTION_MS : MIN_CORRECTION_MS) ? 0 : correctionMs;
}

export type LyricWindow = { startMs: number; endMs: number };

// Line-only timings rarely carry ends; assume a line is sung for at most this long.
const LINE_FALLBACK_MS = 6000;
/** Longer than any sung line; a final line is sometimes timed as held through the whole outro. */
export const MAX_LINE_MS = 15_000;

/** Sung intervals on the audio timeline the lyrics currently assume. */
export function lyricWindows(lyrics: TrackLyrics): LyricWindow[] {
  const windows: LyricWindow[] = [];
  const add = (line: LyricLine, nextStart: number | null) => {
    if (!line.text.trim() || line.startMs === null) return;
    const timed = line.segments.filter(segment => segment.text.trim()
      && segment.startMs !== null && segment.endMs !== null && segment.endMs > segment.startMs);
    const spans = timed.length > 1
      ? timed.map(segment => [segment.startMs!, segment.endMs!])
      : [[line.startMs, Math.min(line.endMs ?? Math.min(nextStart ?? Infinity, line.startMs + LINE_FALLBACK_MS), line.startMs + MAX_LINE_MS)]];
    for (const [start, end] of spans) {
      if (end > start) windows.push({ startMs: start - lyrics.offsetMs, endMs: end - lyrics.offsetMs });
    }
  };
  lyrics.lines.forEach((line, index) => {
    const nextStart = lyrics.lines.slice(index + 1).find(next => next.startMs !== null && next.startMs > line.startMs!)?.startMs ?? null;
    add(line, nextStart);
    for (const background of line.backgroundVocals) add(background, nextStart);
  });
  return windows;
}

/** Identifies one lyric timing, so a saved result is dropped if the lyrics change. */
export function timingKey(lyrics: TrackLyrics, windows: LyricWindow[]): string {
  // Lyrics aligned by the server's vocal model are matched again, against its vocal curve.
  return JSON.stringify([lyrics.source, lyrics.offsetMs, windows.length,
    windows[0]?.startMs, windows[windows.length - 1]?.endMs, lyrics.vocalTiming === "aligned"]);
}

/** Raised when vocal endings are measured differently, so songs where none was found are heard again. */
export const ENDING_VERSION = 3;

export type StoredOffsets = Record<string, OffsetEvidence & { timing: string; ending?: number }>;

export function parseStoredOffsets(text: string | null): StoredOffsets {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    const offsets: StoredOffsets = {};
    for (const [trackId, entry] of Object.entries(value)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { timing, bestMs, prominence, margin, vocalEndMs, ending, vocal } = entry as Record<string, unknown>;
      if (typeof timing !== "string" || typeof prominence !== "number" || !Number.isFinite(prominence)) continue;
      // Analyzed before vocal endings were measured, so the song is analyzed again once.
      if (!("vocalEndMs" in entry)) continue;
      if (vocalEndMs === null && ending !== ENDING_VERSION) continue;
      offsets[trackId] = {
        timing,
        bestMs: typeof bestMs === "number" && Number.isFinite(bestMs) ? bestMs : null,
        prominence,
        margin: typeof margin === "number" && Number.isFinite(margin) ? margin : null,
        vocalEndMs: typeof vocalEndMs === "number" && Number.isFinite(vocalEndMs) ? vocalEndMs : null,
        ...(vocal === true ? { vocal } : {}),
        ...(typeof ending === "number" ? { ending } : {}),
      };
    }
    return offsets;
  } catch {
    return {};
  }
}

