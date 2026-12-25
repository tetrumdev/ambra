import { COLOR_TRANSITION_MS, easedProgress } from "../utils/swirlShader";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { cancelMotion, expressiveMotion, motion } from "../utils/motion";
import {
  artworkPalette,
  thumbnailArtwork,
  type ArtworkPalette,
} from "../api/server";
import {
  cachedBigscreenArtwork,
  preloadArtwork,
  preloadBigscreenArtwork,
  settledBigscreenArtwork,
} from "../utils/artworkImages";
import type { Track } from "../types/music";
import { RIM_ANGLES, coverRim, rimMask, swirlPalette, type CoverRim } from "../utils/artworkPalette";
import { luminance, parseColor } from "../utils/backgroundPalette";
import { whiteArtwork } from "../utils/artworkPlaceholder";
import { FluidGradientBackground } from "./FluidGradientBackground";
import "./BigscreenArtwork.css";
import { SURFACE_BLACK } from "../utils/surfaceBlack";
import { reducedMotion } from "../utils/reducedMotion";
import { createFrameScheduler } from "../utils/frameRate";
import { lowGraphics } from "../utils/graphicsTier";

type ArtworkProps = {
  track: Track | undefined;
};

type CoverLayout = "center" | "lyrics" | "queue";

type BackgroundArtworkProps = ArtworkProps & {
  active: boolean;
  animate?: boolean;
  playing?: boolean;
};

type CoverLayer = {
  id: number;
  src: string;
  /** Which album the image belongs to; a different album slides, a sharper copy of the same one fades. */
  album: string;
  motion: "none" | "fade" | "slide";
  direction: number;
  leaving: boolean;
};


const albumKey = (track: Track) => JSON.stringify([track.provider, track.albumId, track.cover, track.fullCover, track.nativeCover, track.upc]);
/** How long a song's cover may load before a smaller copy stands in for it. */
const COVER_WAIT_MS = 500;

export function AlbumArtwork({ track, active, layout = "center", resting = false, direction, paused = false, minimal = false }: ArtworkProps & {
  active: boolean;
  minimal?: boolean;
  /** Shrinks the cover a little, as the phone does. */
  paused?: boolean;
  layout?: CoverLayout;
  /** The lyrics left on their own at the end of the vocals, or are returning on their own with the next song, so the cover drifts instead of gliding. */
  resting?: boolean;
  /** 1 when the player moved forward, -1 when it went back; the next cover slides in from that side. */
  direction?: () => number;
}) {
  const [layers, setLayers] = useState<CoverLayer[]>(() => {
    const src = track ? cachedBigscreenArtwork(track) ?? whiteArtwork : whiteArtwork;
    return [{ id: 0, src, album: track ? albumKey(track) : "", motion: "none", direction: 1, leaving: false }];
  });
  const nextId = useRef(1);
  const onstage = useRef(active);
  onstage.current = active;
  const show = useCallback((src: string, album: string) => {
    setLayers((current) => {
      const top = current[current.length - 1];
      if (top && !top.leaving && top.src === src) return current;
      if (!onstage.current || document.hidden || reducedMotion() || lowGraphics()) {
        return [{ id: nextId.current++, src, album, motion: "none", direction: 1, leaving: false }];
      }
      const motion: CoverLayer["motion"] = !top || top.src === whiteArtwork || top.album === album ? "fade" : "slide";
      const step = motion === "slide" ? direction?.() ?? 1 : 1;
      // Older layers leave the same way the new one arrives; at most one stays behind to cover the swap.
      const leaving = current.filter((layer) => !layer.leaving).map((layer) => ({ ...layer, leaving: true, motion, direction: step }));
      return [...leaving.slice(-1), { id: nextId.current++, src, album, motion, direction: step, leaving: false }];
    });
  }, [direction]);
  const key = track ? albumKey(track) : "";

  // The cover glides between layouts, but follows a window resize at once. Rather than a CSS
  // transition (which a resize would set off too), the switch itself animates from where the
  // cover was on screen, read while the old layout is still showing.
  const cover = useRef<HTMLDivElement>(null);
  // Each stretch of rim gets a shadow if light, a halo if dark; the palette request is shared with the swirl.
  const shadow = useRef<HTMLDivElement>(null);
  const halo = useRef<HTMLDivElement>(null);
  const rim = useRef<CoverRim>({
    shadow: RIM_ANGLES.map(() => 1), halo: RIM_ANGLES.map(() => 0), shadowTint: [0, 0, 0], haloTint: [1, 1, 1],
  });
  const paint = (value: CoverRim) => {
    rim.current = value;
    const rgb = (color: number[]) => color.map(channel => Math.round(channel * 255)).join(" ");
    for (const [element, strength, tint] of [
      [shadow.current, value.shadow, value.shadowTint],
      [halo.current, value.halo, value.haloTint],
    ] as const) {
      element?.style.setProperty("--rim-mask", rimMask(strength));
      element?.style.setProperty("--rim-tint", rgb(tint));
    }
  };
  useLayoutEffect(() => paint(rim.current), []);
  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    const scheduler = createFrameScheduler();
    const canAnimate = () => onstage.current && !document.hidden && !reducedMotion() && !lowGraphics();
    void artworkPalette(track).then((palette) => {
      if (cancelled || palette.colors.length !== 4) return;
      const from = rim.current;
      const to = coverRim(palette);
      if (!canAnimate()) return paint(to);
      // Masks don't transition in CSS, so the shift between covers is eased here, in step with the swirl's.
      const start = performance.now();
      const step = (now: number) => {
        if (!canAnimate()) return paint(to);
        const progress = Math.min(1, (now - start) / COLOR_TRANSITION_MS);
        const eased = easedProgress(progress);
        const mix = <T extends number[]>(a: T, b: T) => a.map((value, index) => value + (b[index] - value) * eased) as T;
        paint({
          shadow: mix(from.shadow, to.shadow),
          halo: mix(from.halo, to.halo),
          shadowTint: mix(from.shadowTint, to.shadowTint),
          haloTint: mix(from.haloTint, to.haloTint),
        });
        if (progress < 1) scheduler.request(step);
      };
      scheduler.request(step);
    });
    return () => {
      cancelled = true;
      scheduler.cancel();
    };
  }, [key]);
  const laidOutAs = useRef(layout);
  const before = useRef<{ bounds: DOMRect; layout: CoverLayout } | null>(null);
  const glide = useRef<Animation | null>(null);
  const reduced = reducedMotion();
  const wasActive = useRef(active);
  if (laidOutAs.current !== layout) {
    // Mid-glide, this is wherever the cover is on screen, so turning back is seamless.
    // A cover that was hidden starts in its new place rather than gliding from where it last sat.
    const bounds = wasActive.current ? cover.current?.getBoundingClientRect() : undefined;
    before.current = bounds ? { bounds, layout: laidOutAs.current } : null;
    laidOutAs.current = layout;
  }
  wasActive.current = active;
  useLayoutEffect(() => {
    const element = cover.current;
    const previous = before.current;
    before.current = null;
    if (!element || (!previous && active && !reduced && !minimal)) return;
    if (glide.current) cancelMotion(glide.current);
    glide.current = null;
    if (!previous || !active || minimal || reduced || lowGraphics()) return;
    const from = previous.bounds;
    const to = element.getBoundingClientRect();
    if (!to.width || !from.width) return;
    // Only the transform moves, so the glide runs on the compositor instead of laying the
    // cover out and resampling its image on every frame. Its resting transform centres it.
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const scale = from.width / to.width;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(from.width - to.width) < 0.5) return;
    const timing = layout === "queue" || previous.layout === "queue"
      ? (expressiveMotion() ? motion.smooth : motion.enter)
      : (resting ? motion.drift : motion.smooth);
    glide.current = element.animate([
      { transform: `translate(${dx}px, ${dy}px) translate(-50%, -50%) scale(${scale})` },
      { transform: "translate(0px, 0px) translate(-50%, -50%) scale(1)" },
    ], timing);
  }, [layout, active, reduced, minimal]);

  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    const cached = cachedBigscreenArtwork(track);
    if (cached) {
      show(cached, key);
      if (settledBigscreenArtwork(track)) return;
      // A fallback cover stays up while a larger one is looked for again.
    }
    // Hold the last cover briefly instead of flashing a blank, then let the thumbnail stand in.
    let displayed = !!cached;
    let resolving = true;
    const timer = setTimeout(() => {
      if (!cancelled && !displayed) show(thumbnailArtwork(track), key);
    }, COVER_WAIT_MS);
    // Load the provider's full image alongside the optional cross-service lookup.
    // A slow or failed resolver must never leave a working full-size cover unused.
    const native = track.fullCover ?? track.nativeCover ?? track.cover;
    if (!cached) void preloadArtwork(native, true, { timeoutMs: 10_000 }).then(() => {
      if (!cancelled && resolving) { displayed = true; show(native, key); }
    }).catch(() => {});
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const resolve = async () => {
      const source = await preloadBigscreenArtwork(track);
      if (cancelled) return;
      clearTimeout(timer);
      if (source) { resolving = false; displayed = true; show(source, key); }
      else if (!displayed) show(thumbnailArtwork(track), key);
      if (!settledBigscreenArtwork(track)) {
        retry = setTimeout(() => { void resolve(); }, [1000, 3000, 10_000, 30_000][Math.min(attempt++, 3)]);
      }
    };
    void resolve();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(retry);
    };
  }, [key, show]);

  const drop = (id: number) => setLayers((current) => current.filter((layer) => layer.id !== id || !layer.leaving));

  return (
    <div id="albumCover" ref={cover} data-active={active} data-paused={paused && !!track} data-layout={layout} data-empty={!track} aria-hidden={!active}>
      <div ref={shadow} className="coverGlow" data-tone="shadow" />
      <div ref={halo} className="coverGlow" data-tone="halo" />
      {layers.map((layer) => (
        <img
          key={layer.id}
          src={layer.src}
          alt={track && !layer.leaving ? `${track.album} album cover` : ""}
          className="albumCoverImg"
          data-motion={layer.motion}
          data-leaving={layer.leaving}
          style={{ "--direction": layer.direction } as CSSProperties}
          aria-hidden={!track || layer.leaving}
          onAnimationEnd={() => { if (layer.leaving) drop(layer.id); }}
          onError={() => { if (!layer.leaving && layer.src !== whiteArtwork) show(whiteArtwork, layer.album); }}
        />
      ))}
      <img
        src="/ambraIcon.svg"
        alt="Ambra"
        className="albumCoverPlaceholder"
        aria-hidden={!!track}
      />
    </div>
  );
}

export function BackgroundArtwork({ track, active, animate, playing }: BackgroundArtworkProps) {
  const [palette, setPalette] = useState<ArtworkPalette>({
    colors: [SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK],
    weights: [1, 0, 0, 0],
  });

  useEffect(() => {
    if (!track) {
      setPalette({ colors: [SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK], weights: [1, 0, 0, 0] });
      return;
    }
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const load = () => void artworkPalette(track).then(palette => {
      if (cancelled) return;
      if (palette.colors.length === 4) {
        setPalette(swirlPalette(palette));
      } else {
        // A failed request would otherwise leave an earlier song's swirl up for this whole song.
        setPalette({ colors: [SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK], weights: [1, 0, 0, 0] });
        retry = setTimeout(load, [1000, 3000, 10_000, 30_000][Math.min(attempt++, 3)]);
      }
    });
    load();

    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [
    track?.albumId,
    track?.cover,
    track?.fullCover,
    track?.nativeCover,
    track?.provider,
    track?.upc,
  ]);

  // The minimal readout sits directly on the swirl, so soften bright palettes behind it.
  const peakLightness = Math.max(0.32, ...palette.colors.map(color => luminance(parseColor(color))));
  return (
    <div id="backgroundFX" aria-hidden="true" data-active={active} data-empty={!track}
      style={{ "--minimal-background-shade": 1 - 0.32 / peakLightness } as CSSProperties}>
      <FluidGradientBackground
        colors={palette.colors}
        weights={palette.weights}
        active={active && !!track}
        animate={track ? animate : false}
        playing={playing}
      />
    </div>
  );
}
