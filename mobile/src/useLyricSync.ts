import { useEffect, useMemo, useState } from "react";
import * as SecureStore from "expo-secure-store";
import { ENDING_VERSION, lyricWindows, parseStoredOffsets, timingKey, type LyricSyncOverride, type OffsetEvidence } from "../../desktop/src/utils/lyricsSyncModel";
import { lyricOffset, type Track } from "./client";
import type { LyricsSource, TrackLyrics } from "../../desktop/src/utils/lyricsWire";
import { editState, refreshState, stateValue } from "./sharedState";
import { lyricSyncFor, lyricSyncKeys, lyricSyncStorageKey, parseLyricSync, sharedLyricSync, type LyricSync, type SharedLyricSync } from "./lyricSync";

let shared: SharedLyricSync | null = null;
const listeners = new Set<(value: SharedLyricSync) => void>();
const publish = (value: SharedLyricSync) => {
  if (shared === value) return;
  shared = value;
  for (const listener of listeners) listener(value);
};

/** Writes one song's choice into the shared timing, on top of what other devices saved. */
function saveOverride(trackId: string, override: LyricSyncOverride) {
  return editState(lyricSyncKeys.overrides, current => {
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(current ?? "{}") ?? {}; } catch { /* unreadable: replaced */ }
    // Reinserting keeps the most recently edited songs at the end, as desktop does.
    delete all[trackId];
    if (override.correctionMs !== undefined || override.unsynced || override.source) all[trackId] = override;
    return JSON.stringify(all);
  });
}

/** As desktop keeps them (lyricsOffset.ts): each song analyzed once, the most recent last. */
const MAX_ANALYZED = 2000;
/** How often timing saved on other devices is looked for while lyrics show, so it lands without reopening them. */
const SHARED_POLL_MS = 10_000;
/** Analyses under way, by song and timing, so a song is asked about once at a time. */
const analyzing = new Set<string>();

/** Keeps what auto-sync found for a song in the shared timing, where every device reads it. */
function saveAnalysis(trackId: string, timing: string, evidence: OffsetEvidence) {
  return editState(lyricSyncKeys.autoSync, current => {
    const offsets = parseStoredOffsets(current);
    delete offsets[trackId];
    offsets[trackId] = { timing, ...evidence, ending: ENDING_VERSION };
    const ids = Object.keys(offsets);
    for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_ANALYZED))) delete offsets[stale];
    return JSON.stringify(offsets);
  });
}

/** The lyrics provider chosen for a song, on any device; undefined picks automatically. */
export function useLyricSource(trackId: string) {
  const [state, setState] = useState(shared);
  useEffect(() => { listeners.add(setState); return () => { listeners.delete(setState); }; }, []);
  return state?.overrides[trackId]?.source;
}

/**
 * Lyric timing shared with desktop through the server: a song's own correction, auto-sync's
 * finding when it's on, and the global offset. Edits made here reach every device.
 */
export function useLyricSync(track: Track | null, lyrics: TrackLyrics | null) {
  const trackId = track?.globalId ?? "";
  const [state, setState] = useState(shared);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { listeners.add(setState); return () => { listeners.delete(setState); }; }, []);
  useEffect(() => {
    if (!trackId) return;
    const abort = new AbortController();
    void refreshState(abort.signal).then(async snapshot => {
      if (abort.signal.aborted) return;
      const fresh = sharedLyricSync(key => stateValue(snapshot, key));
      publish(fresh);
      // A correction this phone kept to itself before timing was shared moves to the server once.
      const local = await SecureStore.getItemAsync(lyricSyncStorageKey(trackId)).catch(() => null);
      if (local === null || abort.signal.aborted) return;
      const saved = parseLyricSync(local);
      if (!fresh.overrides[trackId] && (saved.correctionMs || saved.unsynced)) {
        const override: LyricSyncOverride = { ...(saved.correctionMs ? { correctionMs: saved.correctionMs } : {}), ...(saved.unsynced ? { unsynced: true } : {}) };
        publish({ ...fresh, overrides: { ...fresh.overrides, [trackId]: override } });
        await saveOverride(trackId, override);
      }
      await SecureStore.deleteItemAsync(lyricSyncStorageKey(trackId));
    }).catch(() => { if (!abort.signal.aborted) setError("Timing from your other devices couldn’t load."); });
    return () => abort.abort();
  }, [trackId]);
  // Timing saved elsewhere (desktop's analysis, a correction) shows up while the lyrics are open.
  useEffect(() => {
    if (!trackId) return;
    const abort = new AbortController();
    const timer = setInterval(() => void refreshState(abort.signal).then(snapshot => {
      if (!abort.signal.aborted) publish(sharedLyricSync(key => stateValue(snapshot, key)));
    }).catch(() => {}), SHARED_POLL_MS);
    return () => { abort.abort(); clearInterval(timer); };
  }, [trackId]);
  // Auto-sync on and nothing found yet for these lyrics: the server listens to the song's vocals
  // for this phone, as desktop listens to the audio, and the lyrics move into place once it has.
  const windows = useMemo(() => lyrics && lyrics.status === "lyrics" && lyrics.sync !== "none" && lyrics.vocalTiming === "aligned" ? lyricWindows(lyrics) : null, [lyrics]);
  const timing = lyrics && windows ? timingKey(lyrics, windows) : null;
  const wanted = !!state?.enabled && !!track && !!windows && !!timing && state.overrides[trackId]?.correctionMs === undefined
    && !state.overrides[trackId]?.unsynced && state.autoSync[trackId]?.timing !== timing;
  useEffect(() => {
    if (!wanted || !track || !windows || !timing) return;
    const key = JSON.stringify([track.globalId, timing]);
    if (analyzing.has(key)) return;
    analyzing.add(key);
    void lyricOffset(track, windows).then(async evidence => {
      if (!evidence || evidence === "pending") return;
      if (shared) publish({ ...shared, autoSync: { ...shared.autoSync, [track.globalId]: { timing, ...evidence, ending: ENDING_VERSION } } });
      await saveAnalysis(track.globalId, timing, evidence);
    }).catch(() => {}).finally(() => analyzing.delete(key));
    // Asked once per song and timing; the track object changing for the same song doesn't ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, timing]);
  const value = useMemo(() => state ? lyricSyncFor(state, trackId, lyrics) : { correctionMs: 0, unsynced: false, auto: false }, [state, trackId, lyrics]);
  const current = state?.overrides[trackId] ?? {};
  const save = (override: LyricSyncOverride) => {
    if (!state) return;
    publish({ ...state, overrides: { ...state.overrides, [trackId]: override } });
    setError(null);
    void saveOverride(trackId, override).catch(() => setError("Timing changed for now, but couldn’t be saved. Try again."));
  };
  return {
    value, loaded: state !== null, error, globalMs: state?.globalMs ?? 0,
    /** A new correction is the listener's own, as on desktop; turning sync off keeps auto-sync's. */
    update: (change: (value: LyricSync) => LyricSync) => {
      const next = change(value);
      save({ ...current, correctionMs: next.correctionMs !== value.correctionMs ? next.correctionMs : current.correctionMs, unsynced: next.unsynced || undefined });
    },
    /** Back to auto-sync's timing, or the original when there's none. */
    reset: () => save({ ...current, correctionMs: undefined }),
    source: current.source,
    /** Another provider's lines are timed afresh, so the song's timing choices start over, as on desktop. */
    chooseSource: (source: LyricsSource | undefined) => { if (source !== current.source) save(source ? { source } : {}); },
  };
}
