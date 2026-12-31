import "./PlayerControls.css";
import { useLayoutEffect, useRef, useState } from "react";
import { gsap } from "gsap";
import { useGSAP } from "@gsap/react";
import { MorphSVGPlugin } from "gsap/MorphSVGPlugin";
import { CustomEase } from "gsap/CustomEase";
import { expressiveMotion, motion } from "../utils/motion";
import { reducedMotion, subscribeReducedMotion } from "../utils/reducedMotion";
import { lowGraphics } from "../utils/graphicsTier";
import type { RepeatMode } from "../api/connect";

gsap.registerPlugin(useGSAP, MorphSVGPlugin, CustomEase);

const skipEase = CustomEase.create("", motion.smooth.easing.slice("cubic-bezier(".length, -1));
const playbackEase = CustomEase.create("", motion.feedback.easing.slice("cubic-bezier(".length, -1));

// Play is split down the middle into two halves that fold into the pause bars,
// so every corner has a partner and the icon morphs instead of swapping. The left
// half runs past the split along the triangle's edges so the anti-aliased seam is covered.
const shapes = {
  play: ["M5 3L13.2 7.73L13.2 16.27L5 21Z", "M12.8 7.5L20.6 12L20.6 12L12.8 16.5Z"],
  pause: ["M5.5 3L9.75 3L9.75 21L5.5 21Z", "M14.25 3L18.5 3L18.5 21L14.25 21Z"],
};

function PlayPauseIcon({ playing, buffering, desktop }: { playing: boolean; buffering: boolean; desktop: boolean }) {
  const icon = useRef<SVGSVGElement>(null);
  // React draws the first shape only; GSAP owns the paths from then on, so a re-render never cuts a morph short.
  const [initial] = useState(() => shapes[playing ? "pause" : "play"]);
  useLayoutEffect(() => {
    const target = shapes[playing ? "pause" : "play"];
    const paths = icon.current!.querySelectorAll("path");
    if (Array.from(paths).every((path, index) => path.getAttribute("d") === target[index])) return;
    const snap = () => paths.forEach((path, index) => path.setAttribute("d", target[index]));
    if (reducedMotion() || (desktop && lowGraphics())) {
      snap();
      return;
    }
    const brief = desktop && !expressiveMotion();
    const tweens = Array.from(paths, (path, index) => gsap.to(path, {
      morphSVG: target[index],
      duration: brief ? motion.feedback.duration / 1000 : 0.32,
      // Moving from the first frame: an in-out curve left the icon looking unchanged for about 100 ms after a press.
      ease: brief ? playbackEase : "power3.out",
    }));
    const stop = () => tweens.forEach(tween => tween.kill());
    const unsubscribe = subscribeReducedMotion(() => {
      if (!reducedMotion()) return;
      stop();
      snap();
    });
    return () => { unsubscribe(); stop(); };
  }, [playing, desktop]);
  // While the song loads, the pause bars hand the light back and forth, then settle when it starts.
  useLayoutEffect(() => {
    if (!buffering) return;
    const paths = icon.current!.querySelectorAll("path");
    let pulse: gsap.core.Tween | undefined;
    const wait = () => {
      // Killed itself, not by its targets: a path still waiting for its turn is missed that way, and
      // the endless pulse then keeps GSAP asking for every display frame until the app restarts.
      pulse?.kill();
      gsap.killTweensOf(paths, "opacity");
      if (reducedMotion()) {
        gsap.set(paths, { opacity: 0.5 });
        return;
      }
      // Keep the edges fixed so they don't shimmer across fractional pixels.
      pulse = gsap.to(paths, { opacity: 0.4, duration: 0.6, ease: "sine.inOut", stagger: { each: 0.6, repeat: -1, yoyo: true } });
    };
    wait();
    const unsubscribe = subscribeReducedMotion(wait);
    return () => {
      unsubscribe();
      pulse?.kill();
      gsap.to(paths, { opacity: 1, duration: reducedMotion() ? 0 : 0.25, ease: "power3.out" });
    };
  }, [buffering]);
  return (
    // A pixel of room all round: against the edge of its box, the bars' last row could stay on screen after a morph.
    <svg ref={icon} viewBox="2.25 2.25 19.5 19.5" aria-hidden="true">
      {initial.map((d, index) => <path key={index} d={d} style={{ fill: "var(--ink)" }} />)}
    </svg>
  );
}

function SkipIcon({ backwards = false, activation }: { backwards?: boolean; activation?: number }) {
  const icon = useRef<SVGSVGElement>(null);
  const seenActivation = useRef(activation);
  const animation = useRef<gsap.core.Timeline | null>(null);
  useGSAP(() => {
    const previous = seenActivation.current;
    seenActivation.current = activation;
    if (previous === activation) return;
    animation.current?.progress(1).kill();
    animation.current = null;
    if (previous === undefined || activation === undefined || reducedMotion()) return;

    const paths = icon.current!.querySelectorAll("path");
    // Three triangles roll through two visible positions. Resetting at the end
    // swaps identical shapes, ready for the next activation without a visible jump.
    const reset = () => {
      gsap.set(paths, { x: 0, scale: 1, transformOrigin: "50% 50%" });
      gsap.set(paths[0], { opacity: 0, scale: 0 });
      gsap.set(paths[2], { opacity: 1 });
    };
    reset();
    animation.current = gsap.timeline({
      defaults: { duration: motion.smooth.duration / 1000, ease: skipEase },
      onComplete: reset,
    })
      .to(paths, { x: 191.25 }, 0)
      .to(paths[0], { opacity: 1, scale: 1 }, 0)
      .to(paths[2], { opacity: 0, scale: 0 }, 0);
  }, { dependencies: [activation], scope: icon });
  return (
    <svg ref={icon} className="skipIcon" viewBox="0 0 430 276" aria-hidden="true">
      <g transform={backwards ? "translate(430 276) rotate(180)" : undefined} style={{ fill: "var(--ink)" }}>
        <path d="M-191.25 0L47.5 138L-191.25 276Z" opacity="0" />
        <path d="M0 0L238.75 138L0 276Z" />
        <path d="M191.25 0L430 138L191.25 276Z" />
      </g>
    </svg>
  );
}

export type PlaybackOptions = {
  shuffle: { pressed: boolean; onPress?: (reshuffle: boolean) => void };
  repeat: { mode: RepeatMode; onPress?: () => void };
};

const repeatLabels: Record<RepeatMode, string> = { off: "Repeat off", context: "Repeat all", track: "Repeat one" };

type PlayerControlsProps = {
  isPlaying: boolean;
  /** Playing, but the song is still loading. */
  buffering?: boolean;
  desktop?: boolean;
  previousActivation?: number;
  nextActivation?: number;
  onPrevious: () => void;
  onTogglePlayback: () => void | Promise<void>;
  onNext: () => void;
  options?: PlaybackOptions;
  disabled?: boolean;
  /** False on the first song played, with nothing to go back to. */
  canGoBack?: boolean;
  /** False with nothing left in the queue. */
  canSkip?: boolean;
  canTogglePlayback?: boolean;
};

export function PlayerControls({
  isPlaying,
  buffering = false,
  desktop = false,
  previousActivation,
  nextActivation,
  onPrevious,
  onTogglePlayback,
  onNext,
  options,
  disabled = false,
  canGoBack = true,
  canSkip = true,
  canTogglePlayback = true,
}: PlayerControlsProps) {
  return (
    <div id="controls">
      {options && <button
        className="uiIconButton playbackShuffle"
        type="button"
        onClick={event => options.shuffle.onPress?.(event.metaKey)}
        disabled={disabled || !options.shuffle.onPress}
        data-tooltip={options.shuffle.pressed ? "Turn off shuffle · ⌘-click to reshuffle" : "Turn on shuffle"}
        aria-label="Shuffle"
        aria-pressed={options.shuffle.pressed}
      >
        <img src="/shuffle.svg" alt="" />
      </button>}

      <button
        id="backBtn"
        className="uiIconButton"
        type="button"
        onClick={onPrevious}
        disabled={disabled || !canGoBack}
        data-tooltip="Previous"
        aria-label="Previous"
      >
        <SkipIcon backwards activation={previousActivation} />
      </button>

      <button
        id="playBtn"
        type="button"
        onClick={onTogglePlayback}
        className={isPlaying ? "uiIconButton pause" : "uiIconButton play"}
        disabled={disabled || !canTogglePlayback}
        data-tooltip={buffering ? "Loading…" : isPlaying ? "Pause" : "Play"}
        aria-label={isPlaying ? "Pause" : "Play"}
      >
        <PlayPauseIcon playing={isPlaying} buffering={buffering} desktop={desktop} />
      </button>
      <span className="playbackBuffering" role="status">{buffering ? "Loading song" : ""}</span>

      <button className="uiIconButton" id="skipBtn" type="button" onClick={onNext} disabled={disabled || !canSkip} data-tooltip="Next" aria-label="Next">
        <SkipIcon activation={nextActivation} />
      </button>
      {options && <button
        className="uiIconButton playbackRepeat"
        type="button"
        onClick={options.repeat.onPress}
        disabled={disabled || !options.repeat.onPress}
        data-mode={options.repeat.mode}
        data-tooltip={repeatLabels[options.repeat.mode]}
        aria-label="Repeat"
        aria-description={repeatLabels[options.repeat.mode]}
        aria-pressed={options.repeat.mode !== "off"}
      >
        <img src="/resync.svg" alt="" />
      </button>}
    </div>
  );
}
