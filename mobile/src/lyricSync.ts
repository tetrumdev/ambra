import { fitTuning, lyricWindows, parseLyricSyncOverrides, parseStoredOffsets, parseSyncSamples, timingKey, trustedCorrectionWith, type AutoSyncTuning, type LyricSyncOverride, type StoredOffsets } from "../../desktop/src/utils/lyricsSyncModel";
import type { TrackLyrics } from "../../desktop/src/utils/lyricsWire";

export const MAX_LYRIC_CORRECTION_MS = 60_000;
export type LyricSync = { correctionMs: number; unsynced: boolean };

/** The keys desktop syncs lyric timing through (desktop/src/utils/serverState.ts). */
export const lyricSyncKeys = { overrides: "ambra.lyrics-sync.v1", autoSync: "ambra.lyrics-autosync.v2", samples: "ambra.lyrics-autosync-samples.v1", preferences: "ambra.ui-preferences.v1" } as const;

/** Every device's lyric timing, as the server keeps it. */
export type SharedLyricSync = { overrides: Record<string, LyricSyncOverride>; autoSync: StoredOffsets; tuning: AutoSyncTuning; enabled: boolean; globalMs: number };
let parsed: { preferences: string | null; overrides: string | null; autoSync: string | null; samples: string | null; value: SharedLyricSync } | undefined;

export function sharedLyricSync(value: (key: string) => string | null): SharedLyricSync {
  const preferences = value(lyricSyncKeys.preferences);
  const overrides = value(lyricSyncKeys.overrides);
  const autoSync = value(lyricSyncKeys.autoSync);
  const samples = value(lyricSyncKeys.samples);
  if (parsed && parsed.preferences === preferences && parsed.overrides === overrides
    && parsed.autoSync === autoSync && parsed.samples === samples) return parsed.value;
  let ui: Record<string, unknown> = {};
  try { ui = (JSON.parse(preferences ?? "{}") as { ui?: Record<string, unknown> }).ui ?? {}; } catch { /* unreadable: defaults */ }
  const offset = ui.lyricsOffsetMs;
  const result = {
    overrides: parseLyricSyncOverrides(overrides),
    autoSync: parseStoredOffsets(autoSync),
    tuning: fitTuning(Object.values(parseSyncSamples(samples))),
    enabled: ui.autoSyncLyrics === true,
    globalMs: typeof offset === "number" && Number.isFinite(offset) ? Math.max(-MAX_LYRIC_CORRECTION_MS, Math.min(MAX_LYRIC_CORRECTION_MS, offset)) : 0,
  };
  parsed = { preferences, overrides, autoSync, samples, value: result };
  return result;
}

/**
 * A song's timing as desktop shows it: the listener's own correction, or else what auto-sync
 * found in these lyrics and trusts, when auto-sync is on.
 */
export function lyricSyncFor(shared: SharedLyricSync, trackId: string, lyrics: TrackLyrics | null): LyricSync & { auto: boolean } {
  const override = shared.overrides[trackId];
  const unsynced = override?.unsynced === true;
  if (override?.correctionMs !== undefined) return { correctionMs: override.correctionMs, unsynced, auto: false };
  const found = shared.enabled && lyrics && lyrics.sync !== "none" ? shared.autoSync[trackId] : undefined;
  const correctionMs = found && lyrics && found.timing === timingKey(lyrics, lyricWindows(lyrics)) ? trustedCorrectionWith(found, shared.tuning) ?? 0 : 0;
  return { correctionMs, unsynced, auto: correctionMs !== 0 };
}
export const defaultLyricSync: LyricSync = { correctionMs: 0, unsynced: false };

export function parseLyricSync(encoded: string | null): LyricSync {
  try {
    const value = JSON.parse(encoded ?? "null");
    if (!value || typeof value !== "object") return defaultLyricSync;
    return {
      correctionMs: typeof value.correctionMs === "number" && Number.isFinite(value.correctionMs)
        ? Math.max(-MAX_LYRIC_CORRECTION_MS, Math.min(MAX_LYRIC_CORRECTION_MS, Math.round(value.correctionMs))) : 0,
      unsynced: value.unsynced === true,
    };
  } catch { return defaultLyricSync; }
}

export function nudgeLyricSync(current: LyricSync, delta: number): LyricSync {
  return { ...current, correctionMs: Math.max(-MAX_LYRIC_CORRECTION_MS, Math.min(MAX_LYRIC_CORRECTION_MS, current.correctionMs + delta)) };
}

export function lyricPositionMs(view: { positionSeconds: number; playing: boolean; buffering: boolean } | null, ageSeconds: number, duration: number, offsetMs: number) {
  const position = (view?.positionSeconds ?? 0) + (view?.playing && !view.buffering ? Math.max(0, ageSeconds) : 0);
  return Math.max(0, Math.min(duration || Infinity, position)) * 1000 + offsetMs;
}

/** SecureStore keys allow only letters, digits, periods, hyphens and underscores. */
export const lyricSyncStorageKey = (trackId: string) => `ambra.lyricSync.${Array.from(trackId, char => char.codePointAt(0)!.toString(16)).join(".")}`;
