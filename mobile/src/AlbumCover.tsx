import { Image, type ImageRef } from "expo-image";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PixelRatio, StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type AnimatedStyle,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { coverRim } from "../../desktop/src/utils/artworkPalette";
import { coverPalette, type Track } from "./client";
import {
  COVER_SCALE,
  COVER_TRAVEL,
  coverFadeTiming,
  playerTiming,
  type SkipDirection,
} from "./playerMotion";

const placeholder = require("../assets/ambra.png");
const COVER_WAIT_MS = 100;
type Layer = {
  id: number;
  source: ImageRef | number;
  uri: string;
  album: string;
  label: string;
  motion: "none" | "fade" | "slide";
  direction: number;
  leaving: boolean;
};

function CoverLayer({
  layer,
  size,
  drop,
  cornerStyle,
}: {
  layer: Layer;
  /** How far a cover slides when the song changes. */
  size: number;
  drop: (id: number) => void;
  cornerStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
}) {
  const { id, motion, direction, leaving } = layer;
  const sliding = motion === "slide";
  const opacity = useSharedValue(motion === "none" ? 1 : 0);
  const x = useSharedValue(sliding ? direction * size * COVER_TRAVEL : 0);
  const scale = useSharedValue(sliding ? COVER_SCALE : 1);
  useEffect(() => {
    const timing = sliding ? playerTiming : coverFadeTiming;
    // Keep the old copy underneath a quality upgrade until the sharper one covers it.
    opacity.set(
      withTiming(leaving && sliding ? 0 : 1, timing, (finished) => {
        if (finished && leaving) scheduleOnRN(drop, id);
      }),
    );
    x.set(
      withTiming(
        leaving && sliding ? -direction * size * COVER_TRAVEL : 0,
        timing,
      ),
    );
    scale.set(withTiming(leaving && sliding ? COVER_SCALE : 1, timing));
  }, [id, sliding, direction, leaving, size, drop, opacity, x, scale]);
  const style = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateX: x.value }, { scale: scale.value }],
  }));
  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, styles.clip, cornerStyle, style]}
      accessibilityElementsHidden={leaving}
      importantForAccessibility={leaving ? "no-hide-descendants" : "auto"}
    >
      <Image
        source={layer.source}
        style={StyleSheet.absoluteFill}
        contentFit={layer.uri ? "cover" : "contain"}
        transition={0}
        accessibilityLabel={layer.label}
      />
    </Animated.View>
  );
}

const rgb = (tint: number[]) => tint.map(channel => Math.round(channel * 255)).join(", ");
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/**
 * Desktop's rim glow (BigscreenArtwork.css, coverRim): a soft shadow under a cover lighter than
 * the swirl, a soft halo around a darker one, tinted with the swirl's hue, so the cover always
 * lifts off a field drawn from its own colors.
 * shortcut: one strength per tone for the whole rim (desktop varies it by angle with a conic mask,
 * which React Native can't draw); upgrade with per-side masked layers if mixed rims look off.
 */
const GLOW_OUT_MS = 150;

function CoverGlow({ track, cornerStyle, style }: { track: Track | null; cornerStyle?: StyleProp<AnimatedStyle<ViewStyle>>; style?: StyleProp<AnimatedStyle<ViewStyle>> }) {
  const [rim, setRim] = useState<{ shadow: string; halo: string } | null>(null);
  const shadow = useSharedValue(0);
  const halo = useSharedValue(0);
  const provider = track?.provider;
  const nativeCover = track?.nativeCover;
  const artwork = track?.cover;
  useEffect(() => {
    if (!provider) { shadow.set(withTiming(0, { duration: 600 })); halo.set(withTiming(0, { duration: 600 })); return; }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void coverPalette(provider, nativeCover ?? null, artwork).then(palette => {
      if (cancelled || !palette) return;
      const next = coverRim(palette);
      // Out before its colours change, then back in: changing them on a glow that showed made the new
      // cover's shadow pop in, all at once.
      shadow.set(withTiming(0, { duration: GLOW_OUT_MS }));
      halo.set(withTiming(0, { duration: GLOW_OUT_MS }));
      timer = setTimeout(() => {
        setRim({ shadow: rgb(next.shadowTint), halo: rgb(next.haloTint) });
        shadow.set(withTiming(mean(next.shadow), { duration: 600 }));
        halo.set(withTiming(mean(next.halo), { duration: 600 }));
      }, GLOW_OUT_MS);
    });
    return () => { cancelled = true; clearTimeout(timer); };
  }, [provider, nativeCover, artwork, shadow, halo]);
  const shadowStyle = useAnimatedStyle(() => ({ opacity: shadow.get() }));
  const haloStyle = useAnimatedStyle(() => ({ opacity: halo.get() }));
  if (!rim) return null;
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, style]}>
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.glow, cornerStyle, shadowStyle,
      { boxShadow: `0 4px 16px rgba(${rim.shadow}, 0.3), 0 18px 60px rgba(${rim.shadow}, 0.42)` }]} />
    {/* Wide and starting just inside the cover, so it never hugs the rim as a band. */}
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.glow, cornerStyle, haloStyle,
      { boxShadow: `0 0 48px -8px rgba(${rim.halo}, 0.2), 0 6px 100px -12px rgba(${rim.halo}, 0.16)` }]} />
  </Animated.View>;
}

/** One cover in both player sizes: directional slide for albums, fade for sharper copies. */
export const AlbumCover = memo(function AlbumCover({
  track,
  size,
  travel = size,
  direction,
  cornerStyle,
  instant,
  onShown,
  glowStyle,
  glowCornerStyle = cornerStyle,
  glow = true,
}: {
  track: Track | null;
  size: number;
  /** The size the cover is shown at, for how far it slides: drawn small at rest, it's no longer scaled down. */
  travel?: number;
  direction: SkipDirection;
  cornerStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  /** True when the new cover already slid in with the finger (the carousel): swap without motion. */
  instant?: () => boolean;
  /** The swapped-in cover (of this song) is on screen. */
  onShown?: (song: string | null) => void;
  glowStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  /** Corner radius for the resting-open glow, kept off per-frame expansion updates so boxShadow layers aren't rebuilt while hidden. */
  glowCornerStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  /** false: no rim glow (a copy drawn small, where it wouldn't show). */
  glow?: boolean;
}) {
  const hooks = useRef({ instant, onShown });
  useLayoutEffect(() => { hooks.current = { instant, onShown }; });
  const announce = useRef<{ id: number; song: string | null } | null>(null);
  // The cover last asked for: a swipe to a song with the same cover has nothing to swap.
  const shownUri = useRef("");
  const [layers, setLayers] = useState<Layer[]>([
    {
      id: 0,
      source: placeholder,
      uri: "",
      album: "",
      label: "Ambra",
      motion: "none",
      direction: 1,
      leaving: false,
    },
  ]);
  const nextId = useRef(1);
  const show = useCallback(
    (
      source: ImageRef | number,
      uri: string,
      album: string,
      label: string,
      step: number,
      song: string | null,
    ) => {
      const quick = hooks.current.instant?.() ?? false;
      if (shownUri.current === uri) {
        if (quick) hooks.current.onShown?.(song);
        return;
      }
      shownUri.current = uri;
      const id = nextId.current++;
      if (quick) announce.current = { id, song };
      setLayers((current) => {
        const top = current[current.length - 1];
        if (top?.uri === uri) return current;
        const motion = quick ? "none"
          : !top?.uri || !uri || top.album === album ? "fade" : "slide";
        return [
          ...current
            .filter((layer) => !layer.leaving)
            .slice(-1)
            .map(
              (layer) =>
                ({ ...layer, leaving: true, motion, direction: step }) as Layer,
            ),
          {
            id,
            source,
            uri,
            album,
            label,
            motion,
            direction: step,
            leaving: false,
          },
        ];
      });
    },
    [],
  );
  const drop = useCallback(
    (id: number) =>
      setLayers((current) =>
        current.filter((layer) => layer.id !== id || !layer.leaving),
      ),
    [],
  );
  const provider = track?.provider;
  const album = track?.album;
  const nativeCover = track?.nativeCover;
  const thumbnail = track?.cover;
  const full = track?.fullCover;
  const song = track?.globalId;
  // Runs for every song, even one sharing the last cover, so a swipe always hears its cover is in place.
  useEffect(() => {
    const step = direction();
    if (!thumbnail && !full) {
      show(placeholder, "", "", "Ambra", step, song ?? null);
      return;
    }
    let cancelled = false;
    let fullReady = false;
    const key = JSON.stringify([provider, album, nativeCover ?? thumbnail]);
    const options = {
      maxWidth: Math.ceil(size * PixelRatio.get()),
      maxHeight: Math.ceil(size * PixelRatio.get()),
    };
    const reveal = (source: ImageRef, uri: string) => {
      if (!cancelled) show(source, uri, key, `${album} album cover`, step, song ?? null);
    };
    const unavailable = () => {
      if (!cancelled && !fullReady)
        show(placeholder, "", key, "Artwork unavailable", step, song ?? null);
    };
    let requestedThumbnail = false;
    const fallback = async () => {
      if (cancelled || requestedThumbnail) return;
      requestedThumbnail = true;
      if (!thumbnail || thumbnail === full) {
        unavailable();
        return;
      }
      try {
        const source = await Image.loadAsync(thumbnail, options);
        if (!fullReady) reveal(source, thumbnail);
      } catch {
        unavailable();
      }
    };
    // Give a cached full cover a head start, then show the thumbnail during the skip.
    const timer = setTimeout(() => {
      if (full && thumbnail && thumbnail !== full) void fallback();
    }, COVER_WAIT_MS);
    void Image.loadAsync(full || thumbnail!, options)
      .then((source) => {
        fullReady = true;
        clearTimeout(timer);
        reveal(source, full || thumbnail!);
      })
      .catch(() => {
        clearTimeout(timer);
        if (!cancelled) void fallback();
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [song, provider, album, nativeCover, thumbnail, full, size, direction, show]);

  useLayoutEffect(() => {
    const pending = announce.current;
    if (pending && layers.some((layer) => layer.id === pending.id && !layer.leaving)) {
      announce.current = null;
      hooks.current.onShown?.(pending.song);
    }
  }, [layers]);

  return <>
    {glow && <CoverGlow track={track} cornerStyle={glowCornerStyle} style={glowStyle} />}
    {layers.map((layer) => (
      <CoverLayer key={layer.id} layer={layer} size={travel} drop={drop} cornerStyle={cornerStyle} />
    ))}
  </>;
}, (before, after) => {
  // The player re-renders with every session update, each with a new copy of the same song.
  // `onShown` is read through a ref, so only whether there is one matters.
  for (const key of Object.keys({ ...before, ...after }) as (keyof typeof before)[]) {
    if (key === "track" ? !sameCover(before.track, after.track) : key === "onShown" ? !before.onShown !== !after.onShown : before[key] !== after[key]) return false;
  }
  return true;
});

/** The same song, its cover drawn the same way. */
const sameCover = (a: Track | null, b: Track | null) => a === b || (!!a && !!b && a.globalId === b.globalId && a.provider === b.provider
  && a.album === b.album && a.nativeCover === b.nativeCover && a.cover === b.cover && a.fullCover === b.fullCover);

const styles = StyleSheet.create({
  glow: { borderRadius: 15 },
  clip: {
    overflow: "hidden",
    borderRadius: 15,
    backgroundColor: "#0f0f0f",
  },
});
