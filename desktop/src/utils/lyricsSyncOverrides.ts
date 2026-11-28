import { getPersistentItem, setPersistentItem } from "./persistentStorage";
import { parseLyricSyncOverrides, type LyricSyncOverride } from "./lyricsSyncModel";

export { MAX_CORRECTION_MS } from "./lyricsSyncModel";

export type { LyricSyncOverride } from "./lyricsSyncModel";

export const lyricSyncKey = "ambra.lyrics-sync.v1";
const storageKey = lyricSyncKey;
const MAX_TRACKS = 2000;

function readOverrides() {
  try { return parseLyricSyncOverrides(getPersistentItem(storageKey)); } catch { return {}; }
}

export function lyricSyncOverride(trackId: string): LyricSyncOverride | undefined {
  return readOverrides()[trackId];
}

export function saveLyricSyncOverride(trackId: string, override: LyricSyncOverride | undefined) {
  const overrides = readOverrides();
  // Reinserting keeps the most recently edited tracks at the end.
  delete overrides[trackId];
  if (override && (override.correctionMs !== undefined || override.unsynced || override.source)) overrides[trackId] = override;
  const trackIds = Object.keys(overrides);
  for (const stale of trackIds.slice(0, Math.max(0, trackIds.length - MAX_TRACKS))) delete overrides[stale];
  try {
    setPersistentItem(storageKey, JSON.stringify(overrides));
  } catch (error) {
    console.warn("Could not save lyric timing:", error);
  }
}
