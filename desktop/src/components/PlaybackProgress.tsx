import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { haptic } from "../utils/haptics";
import { expressiveMotion, motion } from "../utils/motion";
import { createFrameScheduler } from "../utils/frameRate";
import { lowGraphics } from "../utils/graphicsTier";
import { reducedMotion } from "../utils/reducedMotion";
import { useLyricsHeldForSkip, usePlaybackTime, type PlaybackClock } from "../utils/playbackClock";
import type { QueueStep } from "../hooks/useQueueStep";
import "./PlaybackProgress.css";

type PlaybackProgressProps = {
  clock: PlaybackClock;
  duration: number;
  isPlaying?: boolean;
  onSeek: (time: number) => void;
  disabled?: boolean;
  /** Changes with each new song, so the bar shows the change instead of gliding back. */
  songKey?: string;
  /** How the queue got to the song: only moving through it wipes the bar, each way. */
  queueStep?: QueueStep | null;
};

type Clock = "songLength" | "timeRemaining";

/** A CSS cubic-bezier curve as a function, for animating outside CSS. */
function cubicBezier([x1, y1, x2, y2]: number[]) {
  const axis = (first: number, second: number, t: number) => 3 * first * t * (1 - t) ** 2 + 3 * second * t * t * (1 - t) + t ** 3;
  return (x: number) => {
    let low = 0, high = 1;
    for (let step = 0; step < 20; step++) {
      const middle = (low + high) / 2;
      if (axis(x1, x2, middle) < x) low = middle; else high = middle;
    }
    return axis(y1, y2, (low + high) / 2);
  };
}

/** Track changes move the old progress away in the direction the queue moved. */
const EXPRESSIVE_WIPE_MS = 480;
const glideEase = cubicBezier(motion.smooth.easing.match(/[\d.]+/g)!.map(Number));
const backEase = cubicBezier([0.45, 0, 0.15, 1]);
const exitEase = (t: number) => 1 - backEase(1 - t);
const WIPE_FADE = 0.25;
/** Wipes run at once, so quick skips send one after another rather than restarting one (PlaybackProgress.css has a layer each). */
const WIPES = 4;
const WIPE_STOPS = ["clear", "solid", "end", "fade-out"];
const wipeStops = Array.from({ length: WIPES }, (_, slot) => WIPE_STOPS.map(stop => `--wipe${slot}-${stop}`));
type Wipe = { from: number; start: number; back: boolean; duration: number };

function progressAt(time: number, duration: number) {
  return duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
}

function formatTime(time: number) {
  const totalSeconds = Math.max(0, Math.floor(time));

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(Math.ceil(totalSeconds % 60)).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`;
  } else {
    return `${minutes}:${seconds}`;
  }
}

export function PlaybackProgress({
  clock,
  duration,
  isPlaying = false,
  onSeek,
  disabled = false,
  songKey,
  queueStep,
}: PlaybackProgressProps) {
  const playbackTime = usePlaybackTime(clock);
  // While pressed, the bar shows where it would seek; one seek goes out on release.
  const [scrub, setScrub] = useState<number | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const seek = useRef(onSeek);
  seek.current = onSeek;
  const held = useLyricsHeldForSkip(songKey);
  const lastTime = useRef(playbackTime);
  const lastScrub = useRef<number | null>(null);
  const shownTime = scrub ?? (held ? lastTime.current : playbackTime);
  const press = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const timeLabel = useRef<HTMLSpanElement>(null);
  const lastProgress = useRef<number | undefined>(undefined);
  const lastSong = useRef(songKey);
  const wipes = useRef<Wipe[]>([]);
  const glide = useRef<{ from: number; start: number; length: number } | null>(null);
  const paintedWipe = useRef(false);
  const reduced = reducedMotion();
  const expressive = expressiveMotion();
  const step = queueStep?.songKey === songKey ? queueStep?.step : undefined;
  /** The bar's length in device pixels; 0 until measured, which keeps every frame. */
  const barPixels = useRef(0);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      barPixels.current = entry.devicePixelContentBoxSize?.[0]?.inlineSize
        ?? entry.contentRect.width * (window.devicePixelRatio || 1);
    });
    // The device-pixel box also reports moving to a screen of another density.
    try { observer.observe(element, { box: "device-pixel-content-box" }); }
    catch { observer.observe(element); }
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    const style = element.style;
    const scheduler = createFrameScheduler();
    let nextMove: ReturnType<typeof setTimeout> | undefined;
    const canWipe = () => !disabled && scrub === null && !reducedMotion() && !lowGraphics() && !document.hidden;
    const followClock = isPlaying && !disabled && duration > 0 && !held && scrub === null;
    const now = performance.now();
    if (songKey && lastSong.current !== songKey) {
      if (lastSong.current && lastProgress.current !== undefined && step && canWipe()) {
        wipes.current = [...wipes.current, { from: lastProgress.current, start: now, back: step < 0, duration: expressive ? EXPRESSIVE_WIPE_MS : motion.enter.duration }].slice(-WIPES);
      } else wipes.current = [];
      lastSong.current = songKey;
    }
    // The expressive style eases a seek from the currently drawn bar, a press on it included. Clock
    // samples retarget it without restarting its timer. A drag never starts one, and cuts a press's
    // short from where the fill is, so the fill catches up with the pointer and then stays under it.
    const dragging = scrub !== null && lastScrub.current !== null;
    lastScrub.current = scrub;
    if (dragging && glide.current && glide.current.length > motion.feedback.duration && lastProgress.current !== undefined) {
      glide.current = { from: lastProgress.current, start: now, length: motion.feedback.duration };
    } else if (expressive && !dragging && !glide.current && !wipes.current.length && !disabled && !held && duration > 0
      && Math.abs(shownTime - lastTime.current) > 1.5 && lastProgress.current !== undefined) {
      glide.current = { from: lastProgress.current, start: now, length: motion.smooth.duration };
    }
    lastTime.current = shownTime;

    const paint = (now: number) => {
      const target = held && scrub === null ? lastProgress.current ?? 0
        : progressAt(followClock ? clock.getSmooth() : shownTime, duration);
      const seeking = glide.current;
      let progress = target;
      if (seeking) {
        const elapsed = (now - seeking.start) / seeking.length;
        if (!expressiveMotion() || document.hidden || elapsed >= 1 || wipes.current.length || held) glide.current = null;
        else progress = seeking.from + (target - seeking.from) * glideEase(Math.max(0, elapsed));
        // The time beside the bar moves with it, rather than arriving first.
        const text = timeLabel.current?.firstChild;
        if (text) text.nodeValue = formatTime(glide.current ? progress * duration : shownTime);
      }
      // While the bar only follows the clock, skip frames where its edge would move less than a
      // sixteenth of a device pixel: each write restyles and repaints the bar, and at high refresh
      // rates most frames moved it by far less than the soft edge can show.
      const following = followClock && !seeking && !wipes.current.length && barPixels.current > 0;
      const unseen = following && lastProgress.current !== undefined
        && Math.abs(progress - lastProgress.current) * barPixels.current < 1 / 16;
      if (lastProgress.current !== progress && !unseen) {
        lastProgress.current = progress;
        style.setProperty("--progress", `${progress * 100}%`);
      }
      wipes.current = canWipe() ? wipes.current.filter(active => now - active.start < active.duration) : [];
      // Going back, the old song's bar stays until the bar sweeping in covers it.
      let heldTo = 0;
      wipes.current.forEach(({ from, start: started, back, duration }, slot) => {
        const elapsed = Math.max(0, now - started) / duration;
        let stops: number[];
        if (back) {
          const moved = (2 - progress) * backEase(elapsed);
          const start = Math.max(0, 1 - moved);
          const end = Math.min(1, 2 - moved);
          if (moved < 1) heldTo = Math.max(heldTo, from);
          stops = [start, start, end, end + WIPE_FADE * Math.max(0, end - progress) / Math.max(1 - progress, 0.01)];
        } else {
          const moved = (2 - from) * exitEase(elapsed);
          const start = Math.max(0, moved - (1 - from));
          const end = Math.min(1, from + moved);
          stops = [start, start + WIPE_FADE * Math.min(1, start), end, end];
        }
        wipeStops[slot].forEach((stop, index) => style.setProperty(stop, `${stops[index] * 100}%`));
      });
      if (wipes.current.length || paintedWipe.current) {
        style.setProperty("--wipe-held", `${heldTo * 100}%`);
        for (const stops of wipeStops.slice(wipes.current.length)) for (const stop of stops) style.removeProperty(stop);
        if (!wipes.current.length) style.removeProperty("--wipe-held");
        paintedWipe.current = wipes.current.length > 0;
      }
      if (document.hidden || !(followClock || wipes.current.length || glide.current)) return;
      // Asking for a frame costs the WebView one even when it draws nothing, so wait until the edge
      // has moved far enough to show.
      if (following) nextMove = setTimeout(() => scheduler.request(paint), duration * 1000 / (barPixels.current * 16));
      else scheduler.request(paint);
    };
    const cancel = () => {
      clearTimeout(nextMove);
      scheduler.cancel();
    };
    const updateVisibility = () => {
      cancel();
      paint(performance.now());
    };
    paint(now);
    if (followClock || wipes.current.length || glide.current) document.addEventListener("visibilitychange", updateVisibility);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", updateVisibility);
    };
  }, [clock, disabled, duration, expressive, held, isPlaying, reduced, scrub, shownTime, songKey, step]);

  useEffect(() => {
    const release = (event: PointerEvent) => {
      if (!press.current) return;
      press.current = false;
      const time = pendingSeek.current;
      pendingSeek.current = null;
      if (time !== null && event.type === "pointerup") seek.current(time);
      setScrub(null);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, []);
  const currentTime = shownTime;
  // Scrubbing ticks at every 5% of the song it crosses.
  const lastSeek = useRef(0);
  const notch = (time: number) => (duration > 0 ? Math.floor((time / duration) * 20) : 0);
  const [clockType, setClockType] = useState<Clock>("songLength");
  const songLength = Math.max(0, duration);
  const timeRemaining = Math.max(0, duration - currentTime);
  const otherTime =
    clockType === "songLength"
      ? formatTime(songLength)
      : `-${formatTime(timeRemaining)}`;

  const toggleClockType = () => {
    setClockType((currentClock) =>
      currentClock === "songLength" ? "timeRemaining" : "songLength",
    );
  };

  return (
    <div id="progressContainer">
      <span id="currentTime" ref={timeLabel}>{formatTime(currentTime)}</span>
      <input
        ref={input}
        id="progressBar"
        type="range"
        min="0"
        max={duration || 1}
        step="0.01"
        value={shownTime}
        aria-label="Playback position"
        disabled={disabled}
        onPointerDown={() => { lastSeek.current = playbackTime; press.current = true; }}
        onChange={(event) => {
          const time = Number(event.target.value);
          if (notch(time) !== notch(lastSeek.current)) haptic();
          lastSeek.current = time;
          // Arrow keys seek at once; a press waits for its release.
          if (!press.current) onSeek(time);
          else { pendingSeek.current = time; setScrub(time); }
        }}
      />
      <button
        id="otherTime"
        type="button"
        onClick={toggleClockType}
        disabled={disabled}
        aria-label={
          clockType === "songLength"
            ? "Show time remaining"
            : "Show total song length"
        }
      >
        {otherTime}
      </button>
    </div>
  );
}
