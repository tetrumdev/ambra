import { useCallback, useEffect, useRef, useState } from "react";
import type { GlobalTrackId, Playlist, Track } from "../types/music";
import { findPlaylistUpgrades } from "../utils/playlistImprovement";
import { playlistTracks } from "../utils/playlists";
import { isTrackAvailable, useServiceAvailability } from "./useServiceAvailability";

export type PlaylistUpgrade = { from: Track; to: Track };

/** Upgrades made since the playlist was last left, or why a requested scan stopped. */
export type PlaylistImprovementReport = { upgrades: PlaylistUpgrade[]; error?: string; missing?: boolean };

/** Better copies a background scan found, waiting for the user to approve or dismiss them. */
export type PlaylistSuggestions = Record<string, PlaylistUpgrade[]>;

/** A scan the user asked for; background scans only suggest. */
export type PlaylistImprovementProgress = { playlistId: string; done: number; total: number; missing?: boolean };

const SCANS_KEY = "ambra.playlist-improvement-scans.v1";
const SUGGESTIONS_KEY = "ambra.playlist-suggestions.v1";
const DISMISSED_KEY = "ambra.playlist-dismissed-upgrades.v1";
// Searching every song on every service is heavy, so each playlist is rechecked twice a day.
const RESCAN_AFTER_MS = 12 * 60 * 60_000;
const CHECK_EVERY_MS = 15 * 60_000;
const FIRST_CHECK_MS = 60_000;

function lastScans(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SCANS_KEY) ?? "{}");
    return typeof value === "object" && value !== null ? value as Record<string, number> : {};
  } catch {
    return {};
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return value !== null && typeof value === "object" ? value as T : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Kept for this session only. */ }
}

const upgradeKey = (upgrade: { from: Track; to: Track }) => `${upgrade.from.globalId}>${upgrade.to.globalId}`;

function rememberScan(playlistId: string, playlists: Playlist[]) {
  const scans = lastScans();
  const kept = Object.fromEntries(playlists.filter(playlist => playlist.id in scans).map(playlist => [playlist.id, scans[playlist.id]]));
  try {
    localStorage.setItem(SCANS_KEY, JSON.stringify({ ...kept, [playlistId]: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

/** A song upgraded twice reads as one change, from the first copy to the latest. */
function mergeUpgrades(previous: PlaylistUpgrade[], next: PlaylistUpgrade[]) {
  const merged = [...previous];
  for (const upgrade of next) {
    const index = merged.findIndex(item => item.to.globalId === upgrade.from.globalId);
    if (index < 0) merged.push(upgrade);
    else merged[index] = { from: merged[index].from, to: upgrade.to };
  }
  return merged;
}

/**
 * Keeps AMBRA playlists on the best-sounding copy of each song: playlists are rescanned in
 * the background, one at a time, and what they find waits as suggestions to approve or
 * dismiss; the user can also improve one now, or find copies for its missing songs.
 */
export function usePlaylistImprovement(
  playlists: Playlist[],
  savedTracks: Track[],
  replaceTracks: (id: string, replacements: Map<GlobalTrackId, Track>) => boolean,
  enabled: boolean,
) {
  const connectedServices = useServiceAvailability();
  const [progress, setProgress] = useState<PlaylistImprovementProgress | null>(null);
  const [reports, setReports] = useState<Record<string, PlaylistImprovementReport>>({});
  const [suggestions, setSuggestions] = useState<PlaylistSuggestions>(() => readJson(SUGGESTIONS_KEY, {}));
  const updateSuggestions = useCallback((playlistId: string, upgrades: PlaylistUpgrade[]) => {
    setSuggestions(current => {
      const { [playlistId]: _, ...rest } = current;
      const next = upgrades.length ? { ...rest, [playlistId]: upgrades } : rest;
      writeJson(SUGGESTIONS_KEY, next);
      return next;
    });
  }, []);
  const running = useRef<{ controller: AbortController; requested: boolean } | null>(null);
  const latest = useRef({ playlists, savedTracks, replaceTracks });
  latest.current = { playlists, savedTracks, replaceTracks };

  const report = useCallback((playlistId: string, upgrades: PlaylistUpgrade[], error?: string, missing?: boolean) => {
    setReports(current => ({ ...current, [playlistId]: { upgrades: mergeUpgrades(current[playlistId]?.upgrades ?? [], upgrades), error, missing } }));
  }, []);

  /**
   * Background scans suggest; one the user asked for applies what it finds. `missing` searches
   * only for the songs that can't play, on every service, even worse-sounding copies.
   */
  const scan = useCallback(async (playlistId: string, requested: boolean, missing = false) => {
    const playlist = latest.current.playlists.find(item => item.id === playlistId);
    if (!playlist) return;
    const all = playlistTracks(playlist, latest.current.savedTracks);
    const tracks = missing ? all.filter(track => !isTrackAvailable(track)) : all;
    if (!tracks.length) return;
    const controller = new AbortController();
    running.current = { controller, requested };
    if (requested) setProgress({ playlistId, done: 0, total: tracks.length, missing });
    try {
      const found = await findPlaylistUpgrades(tracks, done => {
        if (requested) setProgress({ playlistId, done, total: tracks.length, missing });
      }, controller.signal, playlist.packages, requested);
      controller.signal.throwIfAborted();
      const upgrades = [...found].map(([from, to]) => ({ from: tracks.find(track => track.globalId === from)!, to }));
      if (!requested) {
        const dismissed = new Set(readJson<string[]>(DISMISSED_KEY, []));
        updateSuggestions(playlistId, upgrades.filter(upgrade => !dismissed.has(upgradeKey(upgrade))));
        return rememberScan(playlistId, latest.current.playlists);
      }
      if (upgrades.length && !latest.current.replaceTracks(playlistId, found)) {
        if (requested) report(playlistId, [], "Could not save the improved playlist. Please try again.", missing);
        return false;
      }
      // What was asked for supersedes what the background suggested; a missing-song search leaves the rest standing.
      if (!missing) updateSuggestions(playlistId, []);
      const remembered = missing || rememberScan(playlistId, latest.current.playlists);
      // An empty report still tells someone who asked that nothing better exists.
      if (upgrades.length || requested) report(playlistId, upgrades, undefined, missing);
      return remembered;
    } catch {
      if (requested && !controller.signal.aborted) report(playlistId, [], "Could not reach your music services. Please try again.", missing);
      return false;
    } finally {
      if (running.current?.controller === controller) running.current = null;
      if (requested) setProgress(null);
    }
  }, [report, updateSuggestions]);

  // Background scans take the stalest playlist first and leave the rest for later checks.
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const check = () => {
      if (disposed || running.current) return;
      const scans = lastScans();
      const due = latest.current.playlists
        .filter(playlist => playlist.trackIds.length > 0 && Date.now() - (scans[playlist.id] ?? 0) >= RESCAN_AFTER_MS)
        .sort((a, b) => (scans[a.id] ?? 0) - (scans[b.id] ?? 0))[0];
      // A failed scan is still due. Leave it for the next scheduled check.
      if (due) void scan(due.id, false).then(scanned => { if (scanned) check(); });
    };
    const first = window.setTimeout(check, FIRST_CHECK_MS);
    const interval = window.setInterval(check, CHECK_EVERY_MS);
    return () => {
      disposed = true;
      window.clearTimeout(first);
      window.clearInterval(interval);
      running.current?.controller.abort();
    };
  }, [enabled, scan, connectedServices]);

  /** A requested scan replaces a background one, which is picked up again on a later check. */
  const improve = useCallback((playlistId: string) => {
    if (running.current?.requested) return;
    running.current?.controller.abort();
    void scan(playlistId, true);
  }, [scan]);

  const findMissing = useCallback((playlistId: string) => {
    if (running.current?.requested) return;
    running.current?.controller.abort();
    void scan(playlistId, true, true);
  }, [scan]);

  /** Applies a playlist's suggestions to the songs still in it. */
  const approve = useCallback((playlistId: string) => {
    const playlist = latest.current.playlists.find(item => item.id === playlistId);
    const upgrades = (suggestions[playlistId] ?? []).filter(upgrade => playlist?.trackIds.includes(upgrade.from.globalId));
    if (upgrades.length && !latest.current.replaceTracks(playlistId, new Map(upgrades.map(upgrade => [upgrade.from.globalId, upgrade.to])))) {
      report(playlistId, [], "Could not save the improved playlist. Please try again.");
      return;
    }
    updateSuggestions(playlistId, []);
    report(playlistId, upgrades);
  }, [suggestions, report, updateSuggestions]);

  /** Drops a playlist's suggestions, and never suggests those same moves again. */
  const dismiss = useCallback((playlistId: string) => {
    const dismissed = new Set(readJson<string[]>(DISMISSED_KEY, []));
    for (const upgrade of suggestions[playlistId] ?? []) dismissed.add(upgradeKey(upgrade));
    writeJson(DISMISSED_KEY, [...dismissed]);
    updateSuggestions(playlistId, []);
  }, [suggestions, updateSuggestions]);

  /** Leaving a playlist clears what it reported. */
  const clear = useCallback((playlistId: string) => {
    setReports(current => {
      if (!(playlistId in current)) return current;
      const { [playlistId]: _, ...rest } = current;
      return rest;
    });
  }, []);

  return { progress, reports, suggestions, improve, findMissing, approve, dismiss, clear };
}
