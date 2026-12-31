import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PlaybackClock } from "../utils/playbackClock";

/** Delay only the notice. Recovery stays immediate. */
export function useSustained(active: boolean, delay = 4000) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delay);
    return () => clearTimeout(timer);
  }, [active, delay]);
  return active && elapsed;
}

/** Music that stopped this recently (ms) stopped because of the error, not before it. */
const STOPPED_BY_ERROR_MS = 2000;

/**
 * A playback error, only once the listener would notice it: music they wanted has been silent for
 * a while. One that recovers, or that comes while paused or with sound still playing, is only logged.
 */
export function usePlaybackNotice(error: string | null | undefined, isPlaying: boolean, clock: PlaybackClock, delay?: number) {
  const silent = !useSyncExternalStore(clock.subscribe, clock.running);
  const stoppedAt = useRef(-Infinity);
  const [interrupted, setInterrupted] = useState(false);
  useEffect(() => {
    if (isPlaying) return () => { stoppedAt.current = performance.now(); };
  }, [isPlaying]);
  useEffect(() => {
    if (!error) setInterrupted(false);
    else if (isPlaying || performance.now() - stoppedAt.current < STOPPED_BY_ERROR_MS) setInterrupted(true);
  }, [error, isPlaying]);
  useEffect(() => { if (error) console.warn("Playback error:", error); }, [error]);
  return useSustained(Boolean(error) && interrupted && silent, delay) ? error : null;
}
