import { useSyncExternalStore } from "react";
import type { Track } from "../types/music";

/** The song whose Versions dialog is open, and how a chosen copy takes its place; without one, it plays. */
export type ShownTrackVersions = { track: Track; onReplace?: (copy: Track) => void };

let shown: ShownTrackVersions | null = null;
const listeners = new Set<() => void>();

export function showTrackVersions(value: ShownTrackVersions | null) {
  shown = value;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useShownTrackVersions() {
  return useSyncExternalStore(subscribe, () => shown);
}
