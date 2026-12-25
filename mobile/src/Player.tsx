import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentRef,
  type ComponentType,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { AppState, BackHandler, Keyboard, Platform, StyleSheet, Text, View, useWindowDimensions, type ViewProps } from "react-native";
import { BlurTargetView, BlurView } from "expo-blur";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { GestureDetector, useExclusiveGestures, useLongPressGesture, usePanGesture, useTapGesture, type PanGestureConfig } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  Easing,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { Image } from "expo-image";
import {
  command,
  coverPalette,
  currentTrack,
  offlineActive,
  playingOutputs,
  serverAnswering,
  sessionView,
  sessionViewAge,
  subscribe,
  subscribePosition,
  type SessionView,
  type Track,
} from "./client";
import { phoneEndpointInfo, subscribePhoneEndpoint } from "./phoneEndpoint";
import { playbackNotice } from "./connectionNotices";
import { Controls, PlayPauseButton } from "./Controls";
import { usePlaybackNotice } from "../../desktop/src/hooks/useSustained";
import { ConnectionStatus } from "./StatusDot";
import { AlbumCover } from "./AlbumCover";
import { Artwork } from "./Artwork";
import { LyricsView } from "./LyricsView";
import { prefetchLyrics } from "./useLyrics";
import { playerTiming, type SkipDirection } from "./playerMotion";
import { Progress } from "./Progress";
import { queueStep } from "./queueModel";
import { SongText } from "./SongText";
import { Swirl, holdSwirl } from "./Swirl";
import { Icon } from "./Icons";
import { QueueSheet } from "./TrackBrowser";
import { DownloadButton } from "./DownloadButton";
import { TabPager, ToastHost, headTo, holdPages, reason, showToast, tabs, type Navigator, type Route, type Tab } from "./navigation";
import { AudioScreen } from "./AudioScreen";
import { StatsScreen } from "./StatsScreen";
import { SpotifyScreen } from "./SpotifyScreen";
import { ServerAdminScreen } from "./ServerAdminScreen";
import { DownloadProgressScreen } from "./screens/DownloadProgress";
import { AlbumScreen, ArtistScreen, DownloadsScreen, HomeScreen, LibraryScreen, MixScreen, PlaylistScreen, SectionScreen } from "./screens/Pages";
import { SheetHosts } from "./Sheets";
import { OutputPicker } from "./OutputPicker";
import { VolumeSlider } from "./shell/Slider";
import { useOutputVolumes } from "./useOutputVolumes";
import { PHONE_DEVICE_ID } from "./phonePlayback";
import { hideSystemVolumeOverlay, subscribeSystemOutput, systemOutputName } from "../modules/ambra-activity/src";
import { colors, fonts, haptic, radius, rubberBand, space, springs, textSize, fill, glass } from "./theme";
import { HOLD_MS, Touchable } from "./Touchable";
import { MINI_ART_SIZE, MINI_HEIGHT, PLAYER_HANDLE_HEIGHT, playerBackdrop, playerFrame, playerLayout, screenCorner, TITLE_GAP } from "./playerGeometry";
import { SearchScreen } from "./SearchScreen";
import { DOCK_FIELD_GAP, DockBarHost } from "./shell/DockField";
import { useKeyboardHeight } from "./shell/keyboard";
import { SettingsScreen } from "./SettingsScreen";
import { connectProviderName } from "./providers";
import { loadServicePreferences } from "./servicePreferences";
import { ContextMenuHost, menuOpen, openMenu, subscribeMenu } from "./shell/ContextMenu";
import { HoldWarmup } from "./reorder";
import { sheetDepth } from "./shell/chrome";
import { morph, morphSheet, useFluid, useLag } from "./shell/fluid";
import { TabBar } from "./shell/TabBar";
import { noteTouch, whenQuiet } from "./shell/scrolling";
import { albumRoute, artistRoute, editActions, prefetchTrackPages } from "./TrackMenus";
import { rememberPlace, restoredPlace } from "./place";

const PAUSED_COVER_SCALE = 0.9;
/**
 * The dock's blur dissolves into the page over a long, eased stretch: from a third of the way down the
 * mini-player (two thirds of the way up it) to its bottom edge, rather than a short straight ramp.
 */
const DOCK_FADE_STEPS = Array.from({ length: 13 }, (_, i) => i / 12);
const DOCK_FADE_COLORS = ["transparent", ...DOCK_FADE_STEPS.map(t => `rgba(0, 0, 0, ${Math.round(t * t * t * (t * (t * 6 - 15) + 10) * 1000) / 1000})`)] as unknown as readonly [string, string, ...string[]];
const dockFadeLocations = (dockHeight: number) => {
  const from = (8 + MINI_HEIGHT / 3) / dockHeight;
  const to = (8 + MINI_HEIGHT) / dockHeight;
  return [0, ...DOCK_FADE_STEPS.map(t => from + (to - from) * t)] as unknown as readonly [number, number, ...number[]];
};
/** Space between covers in the open player's carousel. */
const CAROUSEL_GAP = 28;
/** Song text size in each placement, relative to the open player's 19-point title. */
const TEXT_SCALE = { mini: 14 / 19, expanded: 1, header: 16 / 19 };
const tick = () => haptic.tick();
const firm = () => haptic.firm();
const tap = () => haptic.tap();
const coverSpring = { damping: 20, stiffness: 140, mass: 1 };
/** Opening and closing the player: quick, settled, never bouncing past the screen's edge. */
const sheetSpring = springs.player;
/** How long a song stays before the hidden lyrics are built for it. */
const HIDDEN_LYRICS_SETTLE_MS = 2500;
const TEXT_MODES = ["mini", "expanded", "header"] as const;
/** The open player's title and artist lines, stacked (styles.title and styles.artist). */
const TEXT_HEIGHT = 24 + 6 + 20;
/** Where the title's line ends and the artist's begins, within TEXT_HEIGHT (halfway through the gap). */
const TITLE_LINE = 24 + 3;
type TextMode = typeof TEXT_MODES[number];
/**
 * Android before 12 has no live blur, so the mini-player and dock would show the page through a
 * thin wash. There they're a denser tinted glass instead, still a layer but clearly deliberate.
 */
const NO_BLUR = Platform.OS === "android" && Number(Platform.Version) < 31;
const MINI_ALPHA = NO_BLUR ? 0.9 : 0.4;
/** The open player's footer row (output, lyrics, queue): how far above the safe area it sits, and how tall it is. */
const FOOTER_BOTTOM = 8;
const FOOTER_ROW = 44;
/** The queue pill a pull up shows, centred on that row. */
const PULL_HINT_HEIGHT = 36;
/** Pulling the open player up this far, then letting go, opens the queue. */
const PULL_FOR_QUEUE = 72;
/** A flick up this fast opens the queue too, once it has stretched the player this far. */
const FLICK_FOR_QUEUE = { velocity: 600, pulled: 16 };
/** The time, read outside the component: the compiler takes a clock read in it for one during render. */
const clock = () => Date.now();
// MaskedView 0.3.2's constructor intersection loses React component props with TypeScript 6.
const DockMask = MaskedView as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** Whether the app is on screen; in the background, nothing that only draws needs to tick. */
function useOnScreen() {
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => setActive(state === "active"));
    return () => subscription.remove();
  }, []);
  return active;
}

/** Where the song is now: the last report carried forward while playing. */
function usePosition(active: boolean, view: SessionView | null, duration: number) {
  const [, tick] = useState(0);
  const onScreen = useOnScreen();
  const playing = !!view?.playing && !view.buffering;
  useEffect(() => {
    if (!active || !onScreen) return;
    const update = () => tick(value => value + 1);
    // Reports update the session in place. A paused seek needs a tick too.
    if (!playing) return subscribePosition(update);
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [active, playing, onScreen]);
  return Math.min(duration, (view?.positionSeconds ?? 0) + (active && playing ? sessionViewAge() : 0));
}

/** The clock ticks here alone, and only while the player is open, so the rest of the screen stays still. */
function LiveProgress({ view, duration, active, disabled, onSeek }: {
  view: SessionView | null;
  duration: number;
  active: boolean;
  disabled: boolean;
  onSeek: (seconds: number) => void;
}) {
  const position = usePosition(active, view, duration);
  // How the queue got to this song, worked out once when it changes.
  const queue = view?.queue ?? null;
  const songKey = queue?.current?.globalTrackId;
  const [song, setSong] = useState<{ key: string | undefined; queue: SessionView["queue"] | null; step: -1 | 0 | 1 }>({ key: songKey, queue, step: 0 });
  if (songKey !== undefined && songKey !== song.key) setSong({ key: songKey, queue, step: queueStep(song.queue, queue) });
  else if (queue !== song.queue) setSong({ ...song, queue });
  return <Progress position={position} duration={duration} revision={view?.revision ?? 0} disabled={disabled} onSeek={onSeek} songKey={songKey} step={song.key === songKey ? song.step : 0} />;
}

/**
 * The mini-player's line. It moves about a point a second, so it's set twice a second rather
 * than animated every frame for a whole song, which kept the display redrawing nonstop.
 */
/** Apple Music's bar under the controls: the leading output's level, every output playing moving with it. */
function PlayerVolume({ view, active }: { view: SessionView | null; active: boolean }) {
  const outputs = playingOutputs(view);
  const { levelOf, setGroupVolume } = useOutputVolumes(outputs, active);
  const lead = outputs[0];
  const phoneLeads = lead?.deviceId === PHONE_DEVICE_ID;
  // Two bars showing this phone's level would be one too many: iOS's overlay stays away meanwhile.
  useEffect(() => (active && phoneLeads ? hideSystemVolumeOverlay() : undefined), [active, phoneLeads]);
  const spotify = view?.spotifyConnect;
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(volumeTimer.current), [spotify?.deviceId]);
  if (spotify) return <VolumeSlider thin value={spotify.volumePercent ?? 0} disabled={spotify.volumePercent === null} label={`${connectProviderName()} volume`}
    onChange={volume => {
      clearTimeout(volumeTimer.current);
      volumeTimer.current = setTimeout(() => void command("volume", { volume }).catch(() => {}), 80);
    }} />;
  return <VolumeSlider thin value={lead ? levelOf(lead) : 0} disabled={!lead} label="Volume" onChange={level => setGroupVolume(outputs, level)} />;
}

/**
 * A menu over the open player (a held cover) halts the swirl outright, as the queue and output
 * sheets stop it: GL drawing on the JS thread under the menu's live blur hung the app. Read here,
 * not in the player, so a menu opening anywhere doesn't re-render the whole player.
 */
const PlayerSwirl = memo(function PlayerSwirl({ track, playing, expansion }: { track: Track | null; playing: boolean; expansion: SharedValue<number> }) {
  const menuShown = useSyncExternalStore(subscribeMenu, menuOpen);
  const resting = useRestingOpen(expansion);
  const [behindSheet, setBehindSheet] = useState(false);
  useAnimatedReaction(() => sheetDepth.get() > 0.001, (covered, before) => { if (covered !== before) scheduleOnRN(setBehindSheet, covered); });
  // Closed, a new song's colours swap at once: fading them unseen left the last song's showing as the player was pulled up.
  const [closed, setClosed] = useState(() => expansion.get() < 0.001);
  useAnimatedReaction(() => expansion.get() < 0.001, (now, before) => { if (now !== before) scheduleOnRN(setClosed, now); });
  return <Swirl track={track} playing={playing && resting} still={!resting || menuShown || behindSheet} instant={closed} darkened />;
});

/**
 * Whether the player is open and still. Read by the few parts that change with it (the swirl, the
 * mini player's glass and strip), so the player itself doesn't re-render as a drag starts or ends.
 */
function useRestingOpen(expansion: SharedValue<number>) {
  const [resting, setResting] = useState(() => expansion.get() > 0.999);
  useAnimatedReaction(() => expansion.get() > 0.999, (now, before) => { if (now !== before) scheduleOnRN(setResting, now); });
  return resting;
}

/** Its children only while the player is moving or small. */
function WhileNotRestingOpen({ expansion, children }: { expansion: SharedValue<number>; children: ReactNode }) {
  return useRestingOpen(expansion) ? null : children;
}

/**
 * A layer live on one side of the committed open state (`expandedUI`), which flips the moment an
 * open or close is committed rather than once the motion ends, so the app answers under a closing
 * player at once. Only it re-renders. Where the moving card still covers the app, the card's
 * clipped surface takes the touch first, so nothing reaches a layer it hides.
 */
function OpenGate({ open, side, pointerEvents, ...props }: ComponentProps<typeof Animated.View> & { open: SharedValue<boolean>; side: boolean }) {
  const [now, setNow] = useState(() => open.get());
  useAnimatedReaction(() => open.get(), (value, before) => { if (value !== before) scheduleOnRN(setNow, value); });
  const live = now === side;
  return <Animated.View {...props} pointerEvents={live ? pointerEvents : "none"} accessibilityElementsHidden={!live} importantForAccessibility={live ? "auto" : "no-hide-descendants"} />;
}

function MiniProgress({ view, duration, shown, width, pos }: { view: SessionView | null; duration: number; shown: boolean; width: number; pos: SharedValue<number> }) {
  const fill = useSharedValue(0);
  const onScreen = useOnScreen();
  const reduced = useReducedMotion();
  // A song changed by anything but a swipe here (media controls, another device, the song ending)
  // wipes the old wash away as the big player's playhead and desktop's do: ahead, it fills the
  // rest of the way and leaves right; back, a band sweeps in from the right and draws back onto
  // the new song's place.
  const wipeFrom = useSharedValue(0);
  const wipeBack = useSharedValue(false);
  const wipeAt = useSharedValue(1);
  const held = useSharedValue(0);
  const holding = useSharedValue(false);
  const queue = view?.queue ?? null;
  const songKey = queue?.current?.globalTrackId;
  const [song, setSong] = useState<{ key: string | undefined; queue: SessionView["queue"] | null; step: -1 | 0 | 1 }>({ key: songKey, queue, step: 0 });
  if (songKey !== undefined && songKey !== song.key) setSong({ key: songKey, queue, step: song.key === undefined ? 0 : queueStep(song.queue, queue) });
  else if (queue !== song.queue) setSong({ ...song, queue });
  // Before the wash follows the new song below, so the old song's place is still in `fill`.
  useLayoutEffect(() => {
    // Changed under a swipe (the skip it let go): the wash stays as the old song left it while it
    // is carried away, rather than snapping to the new song's start.
    if (Math.abs(pos.get()) > 0.001) { held.set(fill.get()); holding.set(true); return; }
    if (!song.step || reduced) return;
    wipeFrom.set(fill.get());
    wipeBack.set(song.step < 0);
    wipeAt.set(0);
    wipeAt.set(withTiming(1, { duration: MINI_WIPE_MS, easing: Easing.linear }));
    // Only when the song changes, not as its queue updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song.key]);
  useEffect(() => {
    if (!view || duration <= 0) { fill.set(0); return; }
    const playing = view.playing && !view.buffering;
    const at = () => Math.min(1, (view.positionSeconds + (playing ? sessionViewAge() : 0)) / duration);
    fill.set(at());
    if (!playing || !shown || !onScreen) return;
    // Glides between readings rather than stepping: the wash is wide enough for a step to show.
    const timer = setInterval(() => fill.set(withTiming(at(), { duration: 500, easing: Easing.linear })), 500);
    return () => clearInterval(timer);
  }, [view, duration, fill, shown, onScreen]);
  // The wash belongs to the song: a swipe carries it with the song, and it fades as the song gives
  // way to the next. It keeps playing on while held, and holds only once the skip is let go.
  useAnimatedReaction(() => Math.abs(pos.get()) < 0.001, rest => { if (rest) holding.set(false); });
  const songStyle = useAnimatedStyle(() => {
    const moved = Math.min(1, Math.abs(pos.get()) / 0.6);
    return { opacity: 1 - moved * moved * (3 - 2 * moved), transform: [{ translateX: -pos.get() * width }] };
  });
  // What the wash covers: the song's played part, and during a wipe the old song's band, as one
  // piece where they touch and two where they don't.
  const bands = useDerivedValue(() => {
    const f = holding.get() ? held.get() : fill.get();
    const at = wipeAt.get();
    if (at >= 1) return { first: f, from: 0, to: 0 };
    const ease = Easing.bezierFn(0.45, 0, 0.15, 1);
    const old = wipeFrom.get();
    let clear: number, end: number, kept = 0;
    if (wipeBack.get()) {
      const moved = (2 - f) * ease(at);
      clear = Math.max(0, 1 - moved);
      end = Math.min(1, 2 - moved);
      // Going back, the old song's part stays until the sweep reaches it.
      kept = Math.min(old, clear);
    } else {
      const moved = (2 - old) * (1 - ease(1 - at));
      end = Math.min(1, old + moved);
      clear = Math.max(0, moved - (1 - old));
    }
    const first = Math.max(f, kept);
    if (clear <= first) return { first: Math.max(first, end), from: 0, to: 0 };
    return { first, from: clear, to: end };
  });
  // Moved, never resized, so it costs nothing to follow.
  const firstStyle = useAnimatedStyle(() => ({ transform: [{ translateX: (bands.get().first - 1) * (width + WASH_EDGE) }] }));
  const secondStyle = useAnimatedStyle(() => {
    const { from, to } = bands.get();
    return { opacity: to > from ? 1 : 0, transform: [{ translateX: from * width }] };
  });
  const secondBody = useAnimatedStyle(() => {
    const { from, to } = bands.get();
    return { transform: [{ scaleX: Math.max(0.0001, to - from) }] };
  });
  const secondEdge = useAnimatedStyle(() => {
    const { from, to } = bands.get();
    return { transform: [{ translateX: (to - from) * width }] };
  });
  // Carried right (back), the song's own left side fades into the one before it the same way.
  const leading = useAnimatedStyle(() => ({ opacity: Math.min(1, bands.get().first * width / WASH_EDGE) }));
  const fadeOut = <LinearGradient colors={WASH_FADE as unknown as readonly [string, string, ...string[]]} locations={WASH_STOPS as unknown as readonly [number, number, ...number[]]} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }} style={StyleSheet.absoluteFill} />;
  const fadeIn = <LinearGradient colors={WASH_FADE as unknown as readonly [string, string, ...string[]]} locations={WASH_STOPS as unknown as readonly [number, number, ...number[]]} start={{ x: 1, y: 0.5 }} end={{ x: 0, y: 0.5 }} style={StyleSheet.absoluteFill} />;
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, songStyle]}>
    <Animated.View style={[styles.washLead, leading]}>{fadeIn}</Animated.View>
    <View style={[styles.washClip, { width: width + WASH_EDGE }]}>
      <Animated.View style={[styles.wash, { width: width + WASH_EDGE }, firstStyle]}>
        <View style={styles.washBody} />
        <View style={styles.washEdge}>{fadeOut}</View>
      </Animated.View>
      {/* The old song's band, apart from the played part: soft at both ends. */}
      <Animated.View style={[styles.washBand, { width }, secondStyle]}>
        <View style={styles.washLead}>{fadeIn}</View>
        <Animated.View style={[styles.washSpan, { width }, secondBody]} />
        <Animated.View style={[styles.washTail, secondEdge]}>{fadeOut}</Animated.View>
      </Animated.View>
    </View>
  </Animated.View>;
}

/** As the big player's playhead (Progress WIPE_MS). */
const MINI_WIPE_MS = 750;

/** The slim player's played part: a faint lift of the ink, and how far its edge fades. */
const WASH_ALPHA = 0.15;
const WASH = `rgba(235, 235, 235, ${WASH_ALPHA})`;
const WASH_EDGE = 110;
/**
 * The edge's fade, eased at both ends (smoothstep) and in the wash's own colour: a straight fade
 * from solid leaves a bright band where it starts, and fading to `transparent` (clear black) dims.
 */
const WASH_STOPS = Array.from({ length: 9 }, (_, i) => i / 8);
const WASH_FADE = WASH_STOPS.map(t => `rgba(235, 235, 235, ${Math.round(WASH_ALPHA * (1 - t * t * (3 - 2 * t)) * 1000) / 1000})`);

/** The songs a swipe moves through, as the queue was when the swiping began; `at` is the song then playing. */
type SkipStrip = { songs: (Track | null)[]; at: number };
/** Songs either side of the playing one the strip holds: more than anyone skips before the session catches up. */
const STRIP_REACH = 20;
type TextFrame = ReturnType<typeof playerFrame>;
type TextPlacer = (f: TextFrame, lyrics: number, laid: number, offset: number, lag?: number) => object;

// The text is laid out at the open player's size and scaled, so its size follows the
// transition continuously. Its layout width changes only between placements, while invisible.
// The song's text travels with its cover, and the neighbours' text with theirs, fading in as it
// nears its place: when a swipe lands, the neighbour's title sits exactly where the new one is.
// Module-level, so the memoized strip pieces keep the same function between renders.
const textFrame: TextPlacer = (f, lyrics, laid, offset, lag = 0) => {
  "worklet";
  return {
    opacity: f.textOpacity[laid] * (1 - Math.min(1, Math.abs(offset) / 140)),
    transform: [
      { translateX: f.textLeft[laid] + offset },
      { translateY: f.textTop[laid] + lag },
      { scale: TEXT_SCALE.mini + (TEXT_SCALE.expanded + (TEXT_SCALE.header - TEXT_SCALE.expanded) * lyrics - TEXT_SCALE.mini) * f.expansion },
    ],
  };
};

/** The strip's slots worth drawing: the few around where it is now. */
function useNear(pos: SharedValue<number>, strip: SkipStrip) {
  const [center, setCenter] = useState(0);
  // Moved on only when two songs off, with the next one either way still built: following every song
  // built another full-size cover halfway through each swipe, which dropped frames under the finger.
  const built = useSharedValue(0);
  useAnimatedReaction(() => Math.round(pos.get()), now => {
    if (Math.abs(now - built.get()) < 2) return;
    built.set(now);
    scheduleOnRN(setCenter, now);
  });
  // Keyed by the song, not its slot: once a swipe lands, the strip is re-based on the new song, every
  // slot number shifts, and slot-keyed covers all unmounted and remounted (images and text) in one frame.
  // A song queued twice is told apart by which time it comes up in the strip.
  const seen = new Map<string, number>();
  const counted = (index: number) => {
    const id = strip.songs[index]?.globalId ?? "";
    const again = seen.get(id) ?? 0;
    seen.set(id, again + 1);
    return `${id}:${again}`;
  };
  const near: { k: number; key: string }[] = [];
  for (let index = 0; index < strip.songs.length; index++) {
    const key = counted(index);
    const k = index - strip.at;
    if (Math.abs(k - center) <= 2) near.push({ k, key });
  }
  return near.map(({ k, key }) => ({ k, song: strip.songs[strip.at + k] ?? null, key }));
}

/**
 * One song's cover on the open player's strip. Slot 0 is the song the strip started on, drawn
 * only while the player's own cover is hidden.
 */
const StripCover = memo(function StripCover({ song, k, pos, step, left, size, scale, veil }: {
  song: Track | null; k: number; pos: SharedValue<number>; step: number; left: number; size: number;
  scale: SharedValue<number>; veil: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => {
    const s = scale.get();
    return {
      opacity: k === 0 ? veil.get() : 1,
      borderRadius: 15 / s,
      transform: [{ translateX: (k - pos.get()) * step }, { scale: s }],
    };
  });
  const source = song ? song.fullCover || song.cover : null;
  return <Animated.View style={[styles.neighbour, { left, width: size, height: size }, style]}>
    {source ? <Image source={source} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="memory-disk" transition={0} /> : null}
  </Animated.View>;
});

function CoverStrip(props: { strip: SkipStrip } & Omit<Parameters<typeof StripCover>[0], "song" | "k">) {
  const { strip, ...rest } = props;
  return <>{useNear(rest.pos, strip).map(({ k, song, key }) => <StripCover key={key} song={song} k={k} {...rest} />)}</>;
}

/** One song's cover on the mini-player's strip, fading in as it nears the middle. */
const StripGhost = memo(function StripGhost({ song, k, pos, width, veil }: {
  song: Track | null; k: number; pos: SharedValue<number>; width: number; veil: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => {
    const offset = (k - pos.get()) * width;
    return {
      opacity: k === 0 ? veil.get() : interpolate(width - Math.abs(offset), [10, 120], [0, 1], "clamp"),
      transform: [{ translateX: offset }],
    };
  });
  return <Animated.View pointerEvents="none" style={[styles.ghost, style]}>
    <Artwork track={song} size={MINI_ART_SIZE} />
  </Animated.View>;
});

function GhostStrip(props: { strip: SkipStrip } & Omit<Parameters<typeof StripGhost>[0], "song" | "k">) {
  const { strip, ...rest } = props;
  return <>{useNear(rest.pos, strip).map(({ k, song, key }) => <StripGhost key={key} song={song} k={k} {...rest} />)}</>;
}

/** One song's title and artist, travelling with its cover on the strip. */
const StripText = memo(function StripText({ song, k, pos, active, frame, lyrics, laid, place, mini, step, veil, width }: {
  song: Track | null; k: number; pos: SharedValue<number>; active: SharedValue<number>; frame: SharedValue<TextFrame>; lyrics: SharedValue<number>;
  laid: number; place: TextPlacer; mini: number; step: number; veil: SharedValue<number>; width: number;
}) {
  const style = useAnimatedStyle(() => {
    if (!active.get()) return { opacity: 0 };
    const f = frame.get();
    const placed = place(f, lyrics.get(), laid, (k - pos.get()) * (f.expansion < 0.5 ? mini : step)) as { opacity: number };
    return k === 0 ? { ...placed, opacity: placed.opacity * veil.get() } : placed;
  });
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.info, { width }, style]}>
    <Text numberOfLines={1} style={styles.title}>{song?.name.replace(/\s+/g, " ") ?? ""}</Text>
    <Text numberOfLines={1} style={styles.artist}>{song?.artist?.replace(/\s+/g, " ") ?? ""}</Text>
  </Animated.View>;
});

/**
 * The playing song's title and artist in one placement, shown while the motion is in that placement.
 * Memoized on plain values: the player re-renders with every session update.
 */
const ModeText = memo(function ModeText({ laid, unit = 1, frame, lyrics, pos, veil, lag, place, mini, step, width, accessible, small, title, artist, alert, direction, instant }: {
  /** The scale the copy's own type is already set at; the motion's scale is shared out of it. */
  unit?: number;
  laid: number; frame: SharedValue<TextFrame>; lyrics: SharedValue<number>; pos: SharedValue<number>; veil: SharedValue<number>;
  lag: SharedValue<number>; place: TextPlacer; mini: number; step: number; width: number; accessible: boolean;
  /** The small player's copy, set at its own size. */
  small: boolean; title: string; artist: string;
  /** The artist line shows an error instead. */
  alert: boolean; direction: SkipDirection; instant: () => boolean;
}) {
  const style = useAnimatedStyle(() => {
    const f = frame.get();
    const v = veil.get();
    if (f.textOpacity[laid] <= 0 || v >= 1) return { opacity: 0 };
    // Trails the surface a little as it moves, settling once open; the title under the cover
    // never trails up into it (the cover itself doesn't trail).
    const open = Math.min(1, Math.max(0, (f.expansion - 0.15) / 0.5));
    const trailing = Math.max(-40, Math.min(40, lag.get() * 0.3 * 0.8)) * open;
    const trail = laid === 1 ? Math.max(Math.min(trailing, f.height - f.textTop[1] - 50), f.artTop + f.artSize + 8 - f.textTop[1]) : trailing;
    const placed = place(f, lyrics.get(), laid, -pos.get() * (f.expansion < 0.5 ? mini : step), trail) as { opacity: number; transform: Record<string, number>[] };
    const transform = unit === 1 ? placed.transform : placed.transform.map(step => "scale" in step ? { scale: step.scale / unit } : step);
    return { ...placed, transform, opacity: placed.opacity * (1 - v) };
  });
  return <Animated.View pointerEvents="none" accessibilityElementsHidden={!accessible} importantForAccessibility={accessible ? "auto" : "no-hide-descendants"} style={[styles.info, { width }, style]}>
    <SongText style={[styles.title, small && styles.miniTitle]} direction={direction} instant={instant}>{title}</SongText>
    <SongText style={[styles.artist, small && styles.miniArtist, alert && styles.alert]} direction={direction} instant={instant}>{artist}</SongText>
  </Animated.View>;
});

function TextStrip(props: { strip: SkipStrip } & Omit<Parameters<typeof StripText>[0], "song" | "k">) {
  const { strip, ...rest } = props;
  return <>{useNear(rest.pos, strip).map(({ k, song, key }) => <StripText key={key} song={song} k={k} {...rest} />)}</>;
}

/**
 * The queue sheet, opened without re-rendering the player: the whole player re-rendering held the
 * sheet's rise up by half a second. The player hears it is covered once the sheet is up.
 */
function QueueHost({ view, openerRef, onCovered, push }: { view: SessionView | null; openerRef: RefObject<((origin: QueueOrigin) => void) | null>; onCovered: (covered: boolean) => void; push: (route: Route) => void }) {
  const [open, setOpen] = useState<{ id: number; origin: QueueOrigin } | null>(null);
  const nextId = useRef(0);
  useLayoutEffect(() => {
    // The footer can be tapped while the old sheet is still falling.
    openerRef.current = origin => setOpen({ id: ++nextId.current, origin });
    return () => { openerRef.current = null; };
  }, [openerRef]);
  useEffect(() => {
    if (!open) { onCovered(false); return; }
    const timer = setTimeout(() => onCovered(true), 600);
    return () => clearTimeout(timer);
  }, [open, onCovered]);
  // A close callback already queued by the old sheet can arrive after a reopen.
  const close = useCallback(() => setOpen(current => current === open ? null : current), [open]);
  // A page opened from a song's menu takes the queue down with it.
  const openPage = useCallback((route: Route) => { close(); push(route); }, [close, push]);
  return open ? <QueueSheet key={open.id} view={view} onClose={close} push={openPage} origin={open.origin} /> : null;
}

/** Where on screen the queue ripples out from: the pull's pill, or the queue button. */
type QueueOrigin = { x: number; y: number };

/** One group of the open player's controls arriving: where it is between `from` and `to` of the way open, and how far below its place it still sits. */
function rising(open: number, pulled: number, trailing: number, from: number, to: number, rise: number) {
  "worklet";
  const opacity = interpolate(open, [from, to], [0, 1], "clamp");
  return { opacity, y: opacity > 0 ? 24 * rise * (1 - open) - pulled * 0.35 + trailing : 0 };
}

/** The small player sitting still: its cover is drawn at its real size there. */
const atRest = (f: { expansion: number }) => { "worklet"; return f.expansion < 0.0005; };

/** A first launch opens the player, as before; later ones open where the app was left. */
const startExpanded = restoredPlace.expanded ?? true;

/** Memoized: the app above it re-renders for downloads and reachability, which the player needn't. */
export const Player = memo(function Player({ connectionError = null, onChangeServer }: { connectionError?: string | null; onChangeServer: () => void }) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // Kept the same object between renders: the animated styles read it, and a new one each render
  // made every one of them set itself up again on each of the player's renders.
  const layout = useMemo(() => playerLayout(width, height, insets.top, insets.bottom), [width, height, insets.top, insets.bottom]);
  const [expanded, setExpanded] = useState(startExpanded);
  // The open player has no field to type in; the keyboard Search raised would cover its controls.
  useEffect(() => { if (expanded) Keyboard.dismiss(); }, [expanded]);
  /**
   * Open and come to rest. Heavy or abrupt changes (the swirl's animation, unmounting the mini
   * player's glass) wait for this rather than `expanded`, which flips as the motion starts.
   */
  const [lyricsOpen, setLyricsOpen] = useState(false);
  // The swipe's neighbouring covers (full-size images) are built a moment after the player has settled
  // open, not as it starts to open, where building them stalled its first frames; they're kept until it
  // has closed, so a drag down never unmounts them at its start.
  const [stripBuilt, setStripBuilt] = useState(startExpanded);
  const lyricsMode = useSharedValue(0);
  // Lyrics are built ahead, hidden, once the open player has settled (and while shown or fading
  // out), so opening them only moves: building them as they open held the move up half a second.
  // They're let go with the player, not built for every song while it's small.
  const [lyricsMounted, setLyricsMounted] = useState(false);
  const [lyricsReady, setLyricsReady] = useState(false);
  // Coming to rest open (or leaving it) starts their timers, without re-rendering the player itself.
  const restTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const restChanged = useCallback((resting: boolean) => {
    restTimers.current.forEach(clearTimeout);
    restTimers.current = resting ? [setTimeout(() => setStripBuilt(true), 250), setTimeout(() => setLyricsReady(true), 400)] : [];
  }, []);
  useEffect(() => () => restTimers.current.forEach(clearTimeout), []);
  const lyricsBuilt = lyricsMounted || lyricsReady;
  // A spring, so switching between art and lyrics mid-way turns around smoothly.
  useEffect(() => {
    if (lyricsOpen) {
      const timer = setTimeout(() => setLyricsMounted(true), 0);
      return () => clearTimeout(timer);
    }
    lyricsMode.set(withSpring(0, springs.player));
    const timer = setTimeout(() => setLyricsMounted(false), playerTiming.duration);
    return () => clearTimeout(timer);
  }, [lyricsOpen, lyricsMode]);
  /** The queue sheet covers the player: known a moment after it opens (see QueueHost). */
  const [queueOpen, setQueueOpen] = useState(false);
  const queueOpener = useRef<((origin: QueueOrigin) => void) | null>(null);
  const [outputOpen, setOutputOpen] = useState(false);
  const [routeName, setRouteName] = useState(systemOutputName);
  useEffect(() => {
    const refresh = () => setRouteName(systemOutputName());
    const stop = subscribeSystemOutput(refresh);
    refresh();
    return stop;
  }, []);
  const libraryBackdrop = useRef<ComponentRef<typeof View>>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(restoredPlace.tab ?? "Home");
  useEffect(() => { rememberPlace({ tab }); headTo(tab); }, [tab]);
  /** Tab choices arrive as the tab bar moves the pages; the tab itself is set once they settle (below). */
  const followPager = useCallback((slot: number) => { if (tabs[slot]) headTo(tabs[slot]); }, []);
  const page = useSharedValue(tabs.indexOf(restoredPlace.tab ?? "Home"));
  /** The tab the pages are heading to; the chosen tab only follows once they settle. */
  const heading = useSharedValue(tabs.indexOf(restoredPlace.tab ?? "Home"));
  /** Takes the pages and tab bar to a tab, as opening a page that is already open there does. */
  const showTab = useCallback((name: Tab) => {
    const slot = tabs.indexOf(name);
    heading.set(slot);
    page.set(withSpring(slot, springs.settle));
    headTo(name);
  }, [heading, page]);
  // The chosen tab follows the pager once it comes to rest, not when the slide starts: re-rendering
  // the app mid-slide is what made switching tabs stutter.
  useAnimatedReaction(() => {
    const at = page.get();
    const slot = Math.round(at);
    return Math.abs(at - slot) < 0.002 ? slot : -1;
  }, (slot, before) => { if (slot >= 0 && slot !== before && tabs[slot]) scheduleOnRN(setTab, tabs[slot]); });
  const [popToRoot, setPopToRoot] = useState(0);
  const reselectTab = useCallback(() => setPopToRoot(value => value + 1), []);
  const navigator = useRef<Navigator | null>(null);
  const takeNavigator = useCallback((next: Navigator) => { navigator.current = next; }, []);
  useEffect(() => { void loadServicePreferences().catch(failure => setError(String(failure))); }, []);
  // A normalized value preserves either endpoint when screen dimensions or safe areas change.
  const expansion = useSharedValue(startExpanded ? 1 : 0);
  // Fully open and still, however it got there (a tap, a drag, back from the queue); moving at all ends it.
  useAnimatedReaction(() => expansion.get() > 0.999, (resting, before) => { if (resting !== before) scheduleOnRN(restChanged, resting); });
  // The lyrics are let go once the player has come to rest closed: taking them down as it started to
  // close, or on a timer that a slow close outlasted, was a hitch while it still moved.
  const expandedNow = useRef(startExpanded);
  /** The same, for gestures running on the UI thread. */
  const expandedUI = useSharedValue(startExpanded);
  const commitExpanded = useCallback((open: boolean) => {
    expandedNow.current = open;
    rememberPlace({ expanded: open });
    // Closing, the player re-renders only once it has come to rest (`closedAtRest`): that render
    // landing mid-close froze the last stretch of the motion for several frames.
    if (open) setExpanded(true);
  }, []);
  const closedAtRest = useCallback(() => {
    setLyricsReady(false);
    if (expandedNow.current) return;
    setExpanded(false);
    // In the same render: the neighbouring covers are built again a moment after it next settles open.
    setStripBuilt(false);
  }, []);
  useAnimatedReaction(() => expansion.get() < 0.001, (closed, before) => { if (closed && before === false) scheduleOnRN(closedAtRest); });
  const settle = useCallback((open: boolean, velocity = 0) => {
    commitExpanded(open);
    expandedUI.set(open);
    expansion.set(withSpring(open ? 1 : 0, { ...sheetSpring, velocity }));
  }, [expansion, expandedUI, commitExpanded]);
  const openPlayer = useCallback(() => settle(true), [settle]);
  const closePlayer = useCallback(() => settle(false), [settle]);
  // Both sit on the footer's row (see `styles.footer`), centred on it.
  const footerMiddle = height - insets.bottom - FOOTER_BOTTOM - FOOTER_ROW / 2;
  const openQueue = useCallback(() => queueOpener.current?.({ x: width - 16 - FOOTER_ROW / 2, y: footerMiddle }), [width, footerMiddle]);
  const pullQueue = useCallback(() => queueOpener.current?.({ x: width / 2, y: footerMiddle }), [width, footerMiddle]);
  const closeOutput = useCallback(() => setOutputOpen(false), []);
  useEffect(() => () => cancelAnimation(expansion), [expansion]);
  useEffect(() => {
    if (!expanded) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { closePlayer(); return true; });
    return () => back.remove();
  }, [expanded, closePlayer]);
  /** Opens a page from the player: it closes, revealing the page as it goes. */
  const pushFromPlayer = useCallback((route: Route) => { closePlayer(); navigator.current?.push(route); }, [closePlayer]);
  /** The room the tab bar gives up for the download button beside it. */
  const downloadRoom = useSharedValue(0);
  const openDownloadProgress = useCallback(() => navigator.current?.push({ kind: "downloadProgress" }), []);

  // The drag runs on the UI thread, so it never waits behind React or the swirl on the JS
  // thread; only haptics and the resulting state go back to React.
  const pull = useSharedValue(0);
  /** Where the output button's right end is, and how wide the queue pill is: the pill shows on the output's row. */
  const outputRight = useSharedValue(0);
  const pullHintWidth = useSharedValue(0);
  const dragStart = useSharedValue(startExpanded ? 1 : 0);
  const dragPassed = useSharedValue(false);
  const dragPulling = useSharedValue(false);
  const travel = Math.max(1, layout.miniTop);
  const threshold = Math.min(120, travel * 0.18);
  const onExpandActivate = () => {
    "worklet";
    cancelAnimation(expansion);
    dragStart.set(expansion.get());
    dragPassed.set(false);
    dragPulling.set(false);
  };
  const onExpandUpdate = (event: { translationY: number }) => {
    "worklet";
    // Open already and pulled further up: the player stretches toward the queue.
    if (dragStart.get() > 0.99 && event.translationY < 0) {
      expansion.set(1);
      const pulled = rubberBand(-event.translationY, 220);
      pull.set(pulled);
      const ready = pulled > PULL_FOR_QUEUE;
      if (ready !== dragPulling.get()) { dragPulling.set(ready); scheduleOnRN(ready ? firm : tick); }
      return;
    }
    pull.set(0);
    expansion.set(Math.min(1, Math.max(0, dragStart.get() - event.translationY / travel)));
    const past = Math.abs(event.translationY) > threshold;
    if (past !== dragPassed.get()) { dragPassed.set(past); scheduleOnRN(tick); }
  };
  const onExpandDeactivate = (event: { translationY: number; velocityY: number; canceled: boolean }) => {
    "worklet";
    pull.set(withSpring(0, springs.release));
    const flicked = dragStart.get() > 0.99 && event.velocityY < -FLICK_FOR_QUEUE.velocity && pull.get() > FLICK_FOR_QUEUE.pulled;
    if ((dragPulling.get() || flicked) && !event.canceled) {
      // A flick opens it without ever arming, so it gets the arming's tap here: no queue opens unfelt.
      if (!dragPulling.get()) scheduleOnRN(firm);
      dragPulling.set(false); scheduleOnRN(pullQueue); return;
    }
    const wasOpen = expandedUI.get();
    const projected = expansion.get() - event.velocityY / travel * 0.18;
    const moved = Math.abs(event.translationY) > threshold;
    const open = event.canceled ? wasOpen
      : event.velocityY < -600 ? true
      : event.velocityY > 850 ? false
      : moved ? event.translationY < 0 : projected >= 0.5;
    if (open !== wasOpen) scheduleOnRN(tap);
    expandedUI.set(open);
    expansion.set(withSpring(open ? 1 : 0, { ...sheetSpring, velocity: event.canceled ? 0 : -event.velocityY / travel }));
    if (open !== wasOpen) scheduleOnRN(commitExpanded, open);
  };
  // A sheet over the player takes its own touches (its backdrop stops the rest), so the player's
  // gestures stay enabled and answer the moment a closing sheet lets go, not when it's unmounted.
  const covered = queueOpen || outputOpen;
  // The Worklets Babel plugin cannot transform spreads in gesture-hook objects.
  // Each gesture's settings are kept between renders: a new object made the gesture library send them to
  // the native side again, and set its handlers up again on the UI thread, on every render of the player
  // (several as a skip lands), which dropped frames from whatever was moving. Its callbacks read only
  // shared values, refs and what's listed.
  const panConfig = useMemo<PanGestureConfig>(() => ({
    enabled: !(lyricsOpen && expanded),
    activeOffsetY: [-10, 10],
    failOffsetX: [-24, 24],
    onActivate: onExpandActivate,
    onUpdate: onExpandUpdate,
    onDeactivate: onExpandDeactivate,
  }), [lyricsOpen, expanded, travel, threshold]); // eslint-disable-line react-hooks/exhaustive-deps
  const pan = usePanGesture(panConfig);
  const headerPanConfig = useMemo<PanGestureConfig>(() => ({
    enabled: lyricsOpen && expanded,
    activeOffsetY: [-10, 10],
    failOffsetX: [-24, 24],
    onActivate: onExpandActivate,
    onUpdate: onExpandUpdate,
    onDeactivate: onExpandDeactivate,
  }), [lyricsOpen, expanded, travel, threshold]); // eslint-disable-line react-hooks/exhaustive-deps
  const headerPan = usePanGesture(headerPanConfig);

  const skip = useRef({ direction: 1, at: 0 });
  const skipDirection = useCallback(
    () => (Date.now() - skip.current.at < 3000 ? skip.current.direction : 1),
    [],
  );
  // `released`: the player's own cover has been hidden to take the new song; `landed`: how far along the strip it landed.
  const [frozen, setFrozen] = useState<(SkipStrip & { released: boolean; landed?: number }) | null>(null);
  const frozenRef = useRef(frozen);
  // While a swipe holds the strip (from the touch until it lands), the session's changes wait for
  // it: the skip's own guess, the server's answer and the playing hold each re-rendered the whole
  // player under the moving covers, and on the phone each of those commits dropped frames.
  // They're taken in the landing's own render instead (see `holdStrip`).
  const [view, setView] = useState(sessionView);
  useEffect(() => {
    const changed = () => { if (!frozenRef.current || frozenRef.current.released) setView(sessionView()); };
    changed();
    return subscribe(changed);
  }, []);
  const track = currentTrack(view);
  // The last song there was, kept through a moment without one (a session refreshing as the app
  // comes back), so the lyrics aren't torn down and rebuilt for the same song.
  // Shown at once, and kept until the session says the same (or gives up on it): an answer that
  // still has the old state, or a position report on the way, would flick the button back.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const confirmed = wanted !== null && (view?.playing ?? false) === wanted;
  useEffect(() => {
    if (wanted === null) return;
    const timer = setTimeout(() => setWanted(null), confirmed ? 0 : 3000);
    return () => clearTimeout(timer);
  }, [wanted, confirmed]);
  // A skip while playing keeps showing "playing": the output pauses for a moment while the next
  // song loads, which isn't a pause the listener asked for. It ends once the new song plays,
  // the listener pauses, or after a few seconds.
  const [skipHold, setSkipHold] = useState<{ from: string | null } | null>(null);
  // A swipe's hold waits for the swipe to land, with the session's changes.
  const swipeHold = useRef<{ from: string | null } | null>(null);
  // Once the new song plays the hold is done, so a later pause shows at once. Ended in this render,
  // not one more after it.
  const holdDone = !!skipHold && track?.globalId !== skipHold.from && !!view?.playing && !view.buffering;
  if (holdDone) setSkipHold(null);
  const holding = !!skipHold && !holdDone;
  useEffect(() => {
    if (!skipHold) return;
    const timer = setTimeout(() => setSkipHold(null), 4000);
    return () => clearTimeout(timer);
  }, [skipHold]);
  const playing = holding ? true : wanted ?? (view?.playing ?? false);
  const duration = view?.duration || track?.durationSeconds || 0;
  const spotify = view?.spotifyConnect;
  const hasOutput = !!(view?.output || spotify?.deviceId);
  const disabled = !track || !hasOutput;
  const send = (action: string, details?: Record<string, unknown>) => {
    if (action === "previous" || action === "next") {
      skip.current = { direction: action === "previous" ? -1 : 1, at: Date.now() };
      if (playing) {
        const hold = { from: track?.globalId ?? null };
        if (frozenRef.current && !frozenRef.current.released) swipeHold.current = hold;
        else setSkipHold(hold);
      }
    }
    if (action === "pause" || action === "play") { swipeHold.current = null; setSkipHold(null); }
    setError(null);
    void command(action, details).catch(failure => {
      setWanted(null);
      swipeHold.current = null;
      setSkipHold(null);
      haptic.error();
      const serverReportedError = failure instanceof Error && "body" in failure && failure.body !== null;
      if (offlineActive() || serverAnswering() || serverReportedError) {
        const message = failure instanceof Error ? failure.message : "Couldn't update playback. Please try again.";
        setError(playbackNotice(message, view?.output, phoneEndpointInfo()?.id) ?? null);
      }
    });
  };
  const sendLatest = useRef(send);
  useLayoutEffect(() => { sendLatest.current = send; });
  const toggle = () => {
    // The cover steps back or forward with the press, not once the whole player has re-rendered.
    coverScale.set(withSpring(playing ? PAUSED_COVER_SCALE : 1, coverSpring));
    setWanted(!playing);
    send(playing ? "pause" : "play");
  };
  const queueTracks = view?.queue.tracks;
  const byId = useMemo(() => new Map(queueTracks?.map(item => [item.globalId, item])), [queueTracks]);
  const nextTrack = byId.get(view?.queue.upcoming[0]?.globalTrackId ?? "") ?? null;
  // A second skip can land before the first song finishes loading.
  const afterNext = lyricsOpen ? byId.get(view?.queue.upcoming[1]?.globalTrackId ?? "") : null;
  useEffect(() => { prefetchLyrics(track); prefetchLyrics(nextTrack); prefetchLyrics(afterNext); }, [track?.globalId, nextTrack?.globalId, afterNext?.globalId]); // eslint-disable-line react-hooks/exhaustive-deps
  const queueHistory = view?.queue.history;
  const queueUpcoming = view?.queue.upcoming;
  const liveStrip = useMemo<SkipStrip>(() => {
    const history = queueHistory ?? [];
    return {
      songs: [
        ...history.slice(-STRIP_REACH).map(item => byId.get(item.globalTrackId) ?? null),
        track,
        ...(queueUpcoming ?? []).slice(0, STRIP_REACH).map(item => byId.get(item.globalTrackId) ?? null),
      ],
      at: Math.min(STRIP_REACH, history.length),
    };
  }, [queueHistory, queueUpcoming, byId, track]);
  // The covers a few skips either way are fetched ahead, so a skip shows the new cover with the new song.
  const coversNear = liveStrip.songs.slice(Math.max(0, liveStrip.at - 3), liveStrip.at + 4)
    .map(near => near?.fullCover || near?.cover).filter((uri): uri is string => !!uri);
  useEffect(() => { if (coversNear.length) void Image.prefetch(coversNear, "memory-disk").catch(() => {}); }, [coversNear.join("\n")]); // eslint-disable-line react-hooks/exhaustive-deps
  // Their palettes too (the swirl's colours and the cover's glow), so a skip's new glow is ready as its cover shows.
  useEffect(() => {
    for (const near of liveStrip.songs.slice(Math.max(0, liveStrip.at - 1), liveStrip.at + 2)) if (near) void coverPalette(near.provider, near.nativeCover ?? null, near.cover);
  }, [liveStrip]);

  // Swiping the song sideways skips, in the mini-player and on the open player's cover alike.
  // The songs ride a strip with the finger, like a carousel. Each swipe past the threshold (or
  // flick) carries it one song further and skips at once, so swipes can follow each other as fast
  // as they come. The strip holds the queue as it was when the swiping began; once it rests on
  // the song the session now plays, the player's own cover and text take over in the same frame.
  // Positions are in songs: + is toward the next one.
  const skipPos = useSharedValue(0);
  const skipTarget = useSharedValue(0);
  const skipFrom = useSharedValue(0);
  const skipArmed = useSharedValue(0);
  const skipSteps = useSharedValue(0);
  // Bumped by every touch, so a reveal or landing from before it does nothing.
  const skipSeq = useSharedValue(0);
  // The touch (`skipSeq`) whose strip is still easing onto its song, or −1.
  const skipLanding = useSharedValue(-1);
  const skipMin = useSharedValue(0);
  const skipMax = useSharedValue(0);
  // The strip is shown from a touch until the player's own cover takes over.
  const skipActive = useSharedValue(0);
  // Hides the player's own cover and text while they change to the new song, off to the side.
  const skipVeil = useSharedValue(0);
  const skipGlow = useSharedValue(1);
  // When a previous would start the song over instead (3 seconds in, as the session decides).
  const restartAt = useSharedValue(Number.MAX_SAFE_INTEGER);
  useEffect(() => {
    const at = (view?.positionSeconds ?? 0) + (view?.playing ? sessionViewAge() : 0);
    restartAt.set(view?.playing ? Date.now() + (3 - at) * 1000 : at > 3 ? 0 : Number.MAX_SAFE_INTEGER);
  }, [view, restartAt]);
  const skipLimit = Math.min(110, width * 0.28);
  // Far enough that a neighbour's near edge starts past the screen's, so at rest none shows
  // (a short cover on a tall-enough phone left them peeking in, then cut out as the swipe ended).
  const carouselStep = Math.max(layout.coverSize + CAROUSEL_GAP, width - layout.coverLeft + 2);
  const landedRef = useRef<number | null>(null);
  const landedAt = useRef(0);
  const recoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const liveRef = useRef({ strip: liveStrip, track });
  useLayoutEffect(() => { liveRef.current = { strip: liveStrip, track }; });
  const strip = frozen ?? liveStrip;
  useLayoutEffect(() => {
    skipMin.set(-strip.at);
    skipMax.set(strip.songs.length - 1 - strip.at);
  }, [strip.at, strip.songs.length, skipMin, skipMax]);
  const shownTrack = frozen && !frozen.released ? frozen.songs[frozen.at] ?? null : track;
  // The song the lyrics show: the last there was, kept through a moment without one (a
  // session refreshing as the app comes back), so the lyrics aren't torn down and rebuilt for the
  // same song. While the lyrics are hidden it follows only a song that has stayed on a while:
  // rebuilding them (a view per letter, and their whole timing sent to the UI thread) for every
  // song passed through was most of the work of skipping song after song.
  const [lastTrack, setLastTrack] = useState(track);
  if (lyricsOpen && shownTrack && shownTrack.globalId !== lastTrack?.globalId) setLastTrack(shownTrack);
  useEffect(() => {
    if (lyricsOpen || frozen || !track || track.globalId === lastTrack?.globalId) return;
    return whenQuiet(() => setLastTrack(track), HIDDEN_LYRICS_SETTLE_MS);
  }, [frozen, track, lastTrack, lyricsOpen]);
  // Commit the controls and remove stale lyrics together. A further skip can interrupt
  // building the new song's letters without ever showing them under another title.
  const lyricId = useDeferredValue(lastTrack?.globalId);
  const lyricTrack = shownTrack ?? lastTrack;
  const lyricsCurrent = lyricTrack?.globalId === lyricId;
  // Built ahead for this song, they open at once; built just now (or still the last song's, as
  // they follow a new song only once it has stayed a while), the move waits until they're drawn,
  // as building them mid-move was a stutter.
  const lyricsAhead = useRef(false);
  useEffect(() => {
    if (!lyricsOpen) { lyricsAhead.current = lyricsReady && lyricsCurrent; return; }
    if (!lyricsCurrent) { lyricsAhead.current = false; return; }
    if (!lyricsBuilt) return;
    if (lyricsAhead.current) { lyricsMode.set(withSpring(1, springs.player)); return; }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => lyricsMode.set(withSpring(1, springs.player))); });
    return () => cancelAnimationFrame(frame);
  }, [lyricsOpen, lyricsBuilt, lyricsReady, lyricsCurrent, lyricsMode]);
  // The swirl's colours follow sooner: from the song a skip's strip landed on, rather than once the
  // session confirms it (about a second later). A session that has moved to another song wins.
  // Closed, they follow once the strip is let go, since the big cover that lets it go may not load until the player opens.
  const landedSong = frozen?.released && frozen.landed !== undefined ? frozen.songs[frozen.at + frozen.landed] ?? null : null;
  const swirlTrack = !frozen ? track ?? lyricTrack
    : landedSong ? (track && track.globalId !== frozen.songs[frozen.at]?.globalId ? track : landedSong) : !expanded && frozen.released ? track ?? lyricTrack : lyricTrack;
  // The song whose cover the player's own cover last swapped to while hidden.
  const coverReady = useRef<string | null>(null);
  const holdStrip = (next: (SkipStrip & { released: boolean; landed?: number }) | null) => {
    frozenRef.current = next;
    // Landed or let go: the session's changes held back for the swipe show in this same render.
    setView(sessionView());
    if (swipeHold.current) { setSkipHold(swipeHold.current); swipeHold.current = null; }
    setFrozen(next);
  };
  const releaseStrip = () => {
    clearTimeout(recoverTimer.current);
    landedRef.current = null;
    holdSwirl(false);
    holdPages(false);
    holdStrip(null);
  };
  const revealSkip = (seq: number) => {
    "worklet";
    // Two frames after the new cover's commit, so it is drawn before the strip goes.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (skipSeq.get() !== seq) return;
      skipPos.set(0);
      skipTarget.set(0);
      skipSteps.set(0);
      skipVeil.set(0);
      skipActive.set(0);
      skipGlow.set(withTiming(1, { duration: 420 }));
      scheduleOnRN(releaseStrip);
    }));
  };
  const tryReveal = () => {
    const held = frozenRef.current;
    const landed = landedRef.current;
    const live = liveRef.current.track?.globalId ?? null;
    if (!held?.released || landed === null || !live) return;
    if (held.songs[held.at + landed]?.globalId !== live || coverReady.current !== live) return;
    scheduleOnUI(revealSkip, skipSeq.get());
  };
  useEffect(tryReveal, [track?.globalId]); // eslint-disable-line react-hooks/exhaustive-deps
  const coverShown = (song: string | null) => {
    coverReady.current = song;
    tryReveal();
  };
  const coverInstant = useCallback(() => !!frozenRef.current?.released, []);
  useEffect(() => () => { clearTimeout(recoverTimer.current); holdSwirl(false); holdPages(false); }, []);
  const landSkip = (target: number, seq: number) => {
    "worklet";
    if (skipSeq.get() !== seq || skipLanding.get() !== seq) return;
    skipLanding.set(-1);
    if (target !== 0 || skipVeil.get()) {
      // Off to the side by now: nothing of it shows but its glow, which fades.
      skipVeil.set(1);
      skipGlow.set(withTiming(0, { duration: 160 }));
    }
    scheduleOnRN(skipLanded, target, seq);
  };
  const settleOn = (target: number) => {
    "worklet";
    const seq = skipSeq.get() + 1;
    skipSeq.set(seq);
    skipTarget.set(target);
    skipLanding.set(seq);
    skipPos.set(withSpring(target, springs.settle, finished => { if (finished) landSkip(target, seq); }));
  };
  // Nothing on the strip is playing (the queue was replaced): the player's cover simply returns.
  const abandonSkip = () => {
    "worklet";
    skipSeq.set(skipSeq.get() + 1);
    skipPos.set(0);
    skipTarget.set(0);
    skipSteps.set(0);
    skipActive.set(0);
    skipVeil.set(withTiming(0, { duration: 220 }));
    skipGlow.set(withTiming(1, { duration: 420 }));
    scheduleOnRN(releaseStrip);
  };
  // The session didn't land where the strip did: move the strip to the song it plays.
  const recoverSkip = () => {
    const held = frozenRef.current;
    const live = liveRef.current.track?.globalId;
    if (!held) return;
    const index = live ? held.songs.findIndex(song => song?.globalId === live) : -1;
    const target = index - held.at;
    // Where the strip landed, only the player's own cover is still loading: the strip keeps
    // showing the song until it's in. Giving up here showed the last song's cover, then this one's.
    if (index >= 0 && target === landedRef.current && clock() - landedAt.current < 8000) {
      recoverTimer.current = setTimeout(recoverSkip, 1000);
      return;
    }
    landedRef.current = null;
    if (index < 0) scheduleOnUI(abandonSkip);
    else scheduleOnUI(settleOn, target);
  };
  function skipLanded(target: number, seq: number) {
    const held = frozenRef.current;
    if (skipSeq.get() !== seq || !held) return;
    clearTimeout(recoverTimer.current);
    if (!held.released && target === 0) {
      skipActive.set(0);
      releaseStrip();
      return;
    }
    landedRef.current = target;
    landedAt.current = clock();
    // The cover may take a while to load; the page needn't wait for it.
    holdPages(false);
    if (!held.released || held.landed !== target) holdStrip({ ...held, released: true, landed: target });
    recoverTimer.current = setTimeout(recoverSkip, 2500);
    tryReveal();
  }
  // Landed once the strip looks still: under half a point from its song and moving less than that a
  // frame. The spring itself rests about a third of a second later, and the swirl waited for it.
  useAnimatedReaction(() => skipPos.get(), (pos, before) => {
    const seq = skipLanding.get();
    if (seq < 0 || before === null) return;
    const reach = expandedUI.get() ? carouselStep : width - 16;
    if (Math.abs(pos - skipTarget.get()) * reach < 0.5 && Math.abs(pos - before) * reach < 0.5) landSkip(skipTarget.get(), seq);
  });
  const skipGrabbed = () => {
    clearTimeout(recoverTimer.current);
    landedRef.current = null;
    holdSwirl(true);
    holdPages(true);
    // Held aside, not shown yet: it's the same strip as the live one until a skip is sent, and setting it
    // now re-rendered the whole player as the swipe began.
    if (!frozenRef.current) frozenRef.current = { ...liveRef.current.strip, released: false };
  };
  const skipSend = (step: number, armed: boolean) => {
    // From here the session moves on; the player keeps the strip as it was without a render, as
    // it holds the session's changes until the swipe lands.
    if (!armed) haptic.firm();
    // The latest `send`: the swipe's settings, and this with them, are kept from an earlier render.
    sendLatest.current(step > 0 ? "next" : "previous");
  };
  const onSkipActivate = () => {
    "worklet";
    skipSeq.set(skipSeq.get() + 1);
    cancelAnimation(skipPos);
    skipFrom.set(skipPos.get());
    skipArmed.set(0);
    skipActive.set(1);
    scheduleOnRN(skipGrabbed);
  };
  const onSkipUpdate = (event: { translationX: number }) => {
    "worklet";
    const x = event.translationX;
    const reach = expandedUI.get() ? carouselStep : width - 16;
    const give = width * 0.4;
    // Free within one song's width, then a growing resistance; the same past either end.
    const moved = -x / reach;
    const free = Math.abs(moved) < 1 ? moved : Math.sign(moved) * (1 + rubberBand((Math.abs(moved) - 1) * reach, give) / reach);
    let pos = skipFrom.get() + free;
    if (pos > skipMax.get()) pos = skipMax.get() + rubberBand((pos - skipMax.get()) * reach, give) / reach;
    if (pos < skipMin.get()) pos = skipMin.get() - rubberBand((skipMin.get() - pos) * reach, give) / reach;
    skipPos.set(pos);
    const armed = Math.abs(x) > skipLimit ? Math.sign(x) : 0;
    if (armed !== skipArmed.get()) { skipArmed.set(armed); scheduleOnRN(armed ? firm : tick); }
  };
  const onSkipDeactivate = (event: { translationX: number; velocityX: number; canceled: boolean }) => {
    "worklet";
    const armed = skipArmed.get();
    skipArmed.set(0);
    const flicked = Math.abs(event.velocityX) > 650 && Math.abs(event.translationX) > 24 ? Math.sign(event.velocityX) : 0;
    const step = event.canceled ? 0 : -(armed || flicked);
    let target = skipTarget.get();
    if (step) {
      const to = target + step;
      // A previous that starts the song over, or a skip past either end, moves nothing.
      const restarts = step < 0 && target === 0 && skipSteps.get() === 0 && Date.now() >= restartAt.get();
      if (!restarts && to >= skipMin.get() && to <= skipMax.get()) {
        target = to;
        skipTarget.set(to);
        skipSteps.set(skipSteps.get() + 1);
      }
      scheduleOnRN(skipSend, step, armed !== 0);
    }
    const seq = skipSeq.get();
    skipLanding.set(seq);
    const reach = expandedUI.get() ? carouselStep : width - 16;
    skipPos.set(withSpring(target, { ...(step ? springs.settle : springs.release), velocity: -event.velocityX / reach }, finished => {
      if (finished) landSkip(target, seq);
    }));
  };
  const skipEnabled = !disabled;
  // One gesture per place it's attached: the mini-player, and the open player's cover.
  // Kept between renders, as the expand gestures are (see `panConfig`).
  const miniSkipConfig = useMemo<PanGestureConfig>(() => ({
    enabled: skipEnabled && !expanded,
    activeOffsetX: [-8, 8],
    failOffsetY: [-12, 12],
    onActivate: onSkipActivate,
    onUpdate: onSkipUpdate,
    onDeactivate: onSkipDeactivate,
  }), [skipEnabled, expanded, width, carouselStep, skipLimit]); // eslint-disable-line react-hooks/exhaustive-deps
  const miniSkip = usePanGesture(miniSkipConfig);
  const coverSkipConfig = useMemo<PanGestureConfig>(() => ({
    enabled: skipEnabled && expanded && stripBuilt && !lyricsOpen,
    activeOffsetX: [-8, 8],
    failOffsetY: [-12, 12],
    onActivate: onSkipActivate,
    onUpdate: onSkipUpdate,
    onDeactivate: onSkipDeactivate,
  }), [skipEnabled, expanded, stripBuilt, lyricsOpen, width, carouselStep, skipLimit]); // eslint-disable-line react-hooks/exhaustive-deps
  const coverSkip = usePanGesture(coverSkipConfig);
  // Hold on the cover is a gesture too, so a drag that starts on it (to close the player, or to
  // skip) can never end as a hold that opens the menu. A tap does nothing: play and pause are the buttons'.
  const coverMenuRef = useRef<(anchor?: { x: number; y: number }) => void>(() => {});
  const hasTrack = !!track;
  const coverHoldConfig = useMemo(() => ({
    runOnJS: true,
    enabled: hasTrack && expanded && !lyricsOpen,
    minDuration: HOLD_MS,
    maxDistance: 8,
    // Through a ref: the callback's closure is captured here, before `coverMenu` is declared below.
    onActivate: (event: { absoluteX: number; absoluteY: number }) => { haptic.hold(); coverMenuRef.current({ x: event.absoluteX, y: event.absoluteY }); },
  }), [hasTrack, expanded, lyricsOpen]);
  const coverHold = useLongPressGesture(coverHoldConfig);
  // The song's title opens its album at it, and the artist line the artist, as desktop's song info does.
  const textTapRef = useRef<(y: number) => void>(() => {});
  const coverTapConfig = useMemo(() => ({
    runOnJS: true,
    enabled: hasTrack && expanded && !lyricsOpen,
    onActivate: (event: { y: number }) => textTapRef.current(event.y),
  }), [hasTrack, expanded, lyricsOpen]);
  const coverTap = useTapGesture(coverTapConfig);
  const coverGestures = useExclusiveGestures(coverSkip, coverHold, coverTap);

  // Like Apple Music, the cover steps back while paused, but remains 44 points in the mini-player.
  const coverScale = useSharedValue(playing ? 1 : PAUSED_COVER_SCALE);
  useEffect(() => {
    coverScale.set(withSpring(playing ? 1 : PAUSED_COVER_SCALE, coverSpring));
  }, [playing, coverScale]);
  const toggleLatest = useRef(toggle);
  useLayoutEffect(() => { toggleLatest.current = toggle; });
  // Kept for the player's life, so the controls, lyrics and bar don't re-render with every session update.
  const actions = useMemo(() => ({
    previous: () => sendLatest.current("previous"),
    next: () => sendLatest.current("next"),
    toggle: () => toggleLatest.current(),
    seek: (seconds: number) => sendLatest.current("seek", { positionSeconds: seconds }),
  }), []);
  const frame = useDerivedValue(() => {
    const f = playerFrame(layout, expansion.get(), coverScale.get(), lyricsMode.get());
    // Pulled up toward the queue, the cover and the song's text rise with the controls (see `rising`).
    const up = pull.get() * 0.35;
    return up ? { ...f, artTop: f.artTop - up, textTop: f.textTop.map(top => top - up) } : f;
  });
  // Safe-area geometry gives a device-scaled estimate; RN exposes no physical screen radius.
  const screenCornerRadius = screenCorner(insets.top);
  // Square at rest open, filling the screen as its own corners do, so screenshots show none; round
  // whenever an edge can show: moving, or stepped back under a sheet.
  const squared = useDerivedValue(() => frame.get().expansion > 0.999 && sheetDepth.get() < 0.001);
  // Opening or closing, the player is soft: its top edge leads, rounder as it rises, and what's on
  // it follows a beat behind, the furthest from the edge the most, then jiggles into place.
  const surfaceTop = useDerivedValue(() => frame.get().top);
  const lift = useFluid(surfaceTop);
  const lag = useLag(surfaceTop);
  // None near the mini-player, so the cover always lands in its slot there however fast it's flung.
  const trail = (amount: number) => {
    "worklet";
    const open = Math.min(1, Math.max(0, (frame.get().expansion - 0.15) / 0.5));
    return Math.max(-40, Math.min(40, lag.get() * 0.3 * amount)) * open;
  };
  // Pure transforms and uniform radii: animating left/top/width/height ran Yoga every frame, and
  // uneven top/bottom radii made iOS Fabric build CAShapeLayer masks (offscreen passes growing with
  // surface height) plus CPU border bitmaps every frame. Two fixed-size views clip top and bottom
  // with uniform hardware cornerRadius; the content uses two rectangular clips (hardware scissor).
  const bgBottomClipStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return {
      // The bottom corners as round as the top ones (bgCardStyle) all the way, never squaring off as it grows.
      borderRadius: squared.get() ? 0 : (18 + (screenCornerRadius - 18) * f.expansion) * morphSheet(lift.get(), 1).corner,
      transform: [
        { translateY: f.top + f.height - height },
        { scaleX: (f.width / Math.max(1, width)) * morphSheet(lift.get(), 1).scaleX },
      ],
    };
  });
  const bgCardStyle = useAnimatedStyle(() => {
    const f = frame.get();
    const p = f.expansion;
    const corner = squared.get() ? 0 : (18 + (screenCornerRadius - 18) * p) * morphSheet(lift.get(), 1).corner;
    // A frosted lift off the page in the mini-player, its hairline giving it an edge; opaque
    // black soon after it starts to open, under the swirl.
    // Rounded: a spring creeping toward 1 makes numbers like 1.2e-8, which aren't valid in a
    // color string and crashed the native side.
    const level = Math.round(40 * (1 - p));
    // Opaque by 6% open, while the mini-player's frost (faded out by 16%) still covers it: the app never shows through.
    const alpha = Math.round(1000 * Math.min(1, MINI_ALPHA + (1 - MINI_ALPHA) * p / 0.06)) / 1000;
    const miniFade = Math.max(0, 1 - p / 0.16);
    const borderAlpha = Math.round(140 * (1 - p) * (1 - miniFade)) / 1000;
    return {
      borderRadius: corner,
      backgroundColor: `rgba(${level}, ${level}, ${level}, ${alpha})`,
      borderColor: `rgba(235, 235, 235, ${borderAlpha})`,
      transform: [{ translateY: height - f.height }],
    };
  });
  // Kept at mini-player size and scaled only while visible (p < 0.16), so BlurView never resizes
  // to full screen during open/close.
  // Swiped to skip, the mini-player gives with the swipe: it leans and stretches the way it's
  // thrown, its trailing corners drawn in, and jiggles back into shape as the songs settle.
  const skipSpeed = useFluid(skipPos, width - 16);
  const miniGlassStyle = useAnimatedStyle(() => {
    const f = frame.get();
    if (f.expansion >= 0.16) return { opacity: 0 };
    const opacity = 1 - f.expansion / 0.16;
    const baseWidth = Math.max(1, width - 16);
    // Opposite the strip's motion: + on the strip is toward the next song, which comes in from the right.
    // Sized for the mini-player's 18pt corners: morph rounds to size / 2, and a pill here no longer
    // matched the card behind it.
    const give = morph(-skipSpeed.get(), 36, 0.35);
    const [stretchX, stretchY, skew] = give.transform as [{ scaleX: number }, { scaleY: number }, { skewX: string }];
    const sx = (f.width / baseWidth) * morphSheet(lift.get(), 1).scaleX * stretchX.scaleX;
    const sy = (f.height / MINI_HEIGHT) * stretchY.scaleY;
    // Leaning about its middle, not its top-left corner (where it's scaled from).
    const lean = Math.tan((parseFloat(skew.skewX) * Math.PI) / 180) * MINI_HEIGHT / 2 * sx;
    return {
      opacity,
      borderTopLeftRadius: give.borderTopLeftRadius,
      borderBottomLeftRadius: give.borderBottomLeftRadius,
      borderTopRightRadius: give.borderTopRightRadius,
      borderBottomRightRadius: give.borderBottomRightRadius,
      transform: [
        { translateX: (width - baseWidth * sx) / 2 - lean },
        { translateY: f.top + (f.height - MINI_HEIGHT * sy) / 2 },
        { scaleX: sx },
        { scaleY: sy },
        { skewX: skew.skewX },
      ],
    };
  });
  // Two fixed-size rectangular clips intersect to [f.left, f.left + f.width] x [f.top, f.top + f.height]
  // for both rendering and hit-testing, with zero layout passes and zero rounded-mask offscreen passes.
  const surfaceTopClipStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return { transform: [{ translateX: f.left }, { translateY: f.top }] };
  });
  const surfaceBottomClipStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return { transform: [{ translateX: -2 * f.left }, { translateY: f.height - height }] };
  });
  const surfaceContentStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return { transform: [{ translateX: 2 * f.left }, { translateY: height - f.height }] };
  });
  // Transforms only: moving or resizing with left/top would lay the player out again every frame.
  // At rest small, a second cover drawn at its real size takes over: a scaled-down cover went
  // coarse on iOS whenever the app behind a sheet was transformed at all. They swap by opacity
  // alone: resizing the one cover there landed a few frames after its transform, drawing it huge.
  const artRest = useSharedValue(!startExpanded);
  useAnimatedReaction(() => atRest(frame.get()), (rest, before) => { if (rest !== before) artRest.set(rest); });
  const artStyle = useAnimatedStyle(() => {
    const f = frame.get();
    const reach = f.expansion < 0.5 ? width - 16 : carouselStep;
    // Album art stays rigid and fixed to the player: no trailing or squash.
    return {
      opacity: artRest.get() ? 0 : 1 - skipVeil.get(),
      transform: [{ translateX: f.artLeft - skipPos.get() * reach }, { translateY: f.artTop }, { scale: f.artScale }],
    };
  });
  const miniArtStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return {
      opacity: artRest.get() ? 1 - skipVeil.get() : 0,
      transform: [{ translateX: f.artLeft - skipPos.get() * (width - 16) }, { translateY: f.artTop }],
    };
  });
  // The corner follows the cover's size changes but not the pause shrink, so play/pause only moves a transform.
  const artCornerStyle = useAnimatedStyle(() => {
    const f = playerFrame(layout, expansion.get(), 1, lyricsMode.get());
    return { borderRadius: f.artRadius / f.artScale };
  });
  // The strip's covers, either side of the open player's cover.
  const carouselStyle = useAnimatedStyle(() => ({ opacity: frame.get().expansion > 0.98 && skipActive.get() ? 1 : 0 }));
  // Only at rest open: the glow's wide soft shadows are drawn again every frame the cover changes
  // size, and that cost grows with the cover; past about half open it dropped frames. Its corner
  // follows only lyricsMode so changing expansion never rebuilds its native boxShadow layers.
  const glowRest = useSharedValue(startExpanded ? 1 : 0);
  useAnimatedReaction(() => frame.get().expansion > 0.999, (rest, before) => {
    if (rest !== before) glowRest.set(rest ? withTiming(1, { duration: 220 }) : 0);
  });
  const glowStyle = useAnimatedStyle(() => ({ opacity: skipGlow.get() * glowRest.get() }));
  const glowCornerStyle = useAnimatedStyle(() => {
    const l = lyricsMode.get();
    const scale = 1 + (56 / layout.coverSize - 1) * l;
    return { borderRadius: (15 + (8 - 15) * l) / scale };
  });
  // Each placement has its own copy of the text, laid out once at its width; the motion shows
  // whichever it is in. Switching one copy's layout mid-motion re-rendered the whole player (a
  // stutter) and hid the text until that render landed.
  const stripMode: TextMode = expanded ? "expanded" : "mini";
  const textWidth = (mode: TextMode) => (mode === "mini" ? width - 16 - 66 - 96 : mode === "header" ? width - 130 : width - 60) / TEXT_SCALE[mode];
  // Applied per non-overlapping control group instead of the full-screen details wrapper: fading a
  // full-screen container triggers an iOS group-opacity offscreen pass over the entire window while
  // 0 < opacity < 1 (from expansion 0.25 to 0.75).
  // The groups arrive one after another, the furthest from the edge last and from further below,
  // so they pour into place behind the surface rather than all appearing in step with it.
  // Each reads the shared values in its own body: a derived value only follows those it names itself.
  const detailMotion = useDerivedValue(() => rising(frame.get().expansion, pull.get(), trail(1), 0.25, 0.75, 1));
  const controlsMotion = useDerivedValue(() => rising(frame.get().expansion, pull.get(), trail(1.5), 0.32, 0.82, 1.5));
  const footerMotion = useDerivedValue(() => rising(frame.get().expansion, pull.get(), trail(2), 0.4, 0.9, 2));
  // The handle follows the card edge, with just enough inset to clear the status bar.
  const handleStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return { opacity: interpolate(f.expansion, [0.25, 0.75], [0, 1], "clamp"), transform: [{ translateY: f.handleInset }] };
  });
  const footerStyle = useAnimatedStyle(() => {
    const { opacity, y } = footerMotion.get();
    return opacity > 0 ? { opacity, transform: [{ translateY: y }] } : { opacity: 0 };
  });
  // On the footer's row, rising with it, so it reads level with the output.
  const pullHintStyle = useAnimatedStyle(() => ({
    opacity: interpolate(pull.get(), [12, PULL_FOR_QUEUE], [0, 1], "clamp"),
    transform: [{ translateY: footerMotion.get().y }, { scale: interpolate(pull.get(), [PULL_FOR_QUEUE - 8, PULL_FOR_QUEUE + 8], [1, 1.08], "clamp") }],
  }));
  // The output it lines up with makes room for it where a long name would run under it.
  const outputStyle = useAnimatedStyle(() => {
    const crowded = outputRight.get() > (width - pullHintWidth.get()) / 2 - space.sm;
    return { opacity: crowded ? 1 - interpolate(pull.get(), [12, PULL_FOR_QUEUE], [0, 1], "clamp") : 1 };
  });
  const lyricsStyle = useAnimatedStyle(() => ({
    opacity: interpolate(expansion.get(), [0.7, 1], [0, 1], "clamp") * interpolate(lyricsMode.get(), [0.35, 1], [0, 1], "clamp"),
    transform: [{ translateY: -pull.get() * 0.35 }],
  }));
  const progressStyle = useAnimatedStyle(() => {
    const { opacity, y } = detailMotion.get();
    if (opacity <= 0) return { opacity: 0 };
    return { opacity, transform: [{ translateY: y + (layout.lyricsProgressTop - layout.progressTop) * lyricsMode.get() }] };
  });
  const controlsStyle = useAnimatedStyle(() => {
    const { opacity, y } = controlsMotion.get();
    if (opacity <= 0) return { opacity: 0 };
    return { opacity, transform: [{ translateY: y + (layout.lyricsControlsTop - layout.controlsTop) * lyricsMode.get() }] };
  });
  const volumeStyle = useAnimatedStyle(() => {
    const { opacity, y } = controlsMotion.get();
    if (opacity <= 0) return { opacity: 0 };
    return { opacity, transform: [{ translateY: y + (layout.lyricsVolumeTop - layout.volumeTop) * lyricsMode.get() }] };
  });
  // Gone before its line of text, riding out beside the growing cover, reaches it.
  const miniStyle = useAnimatedStyle(() => ({ opacity: 1 - Math.min(1, frame.get().expansion / 0.12) }));
  // Bring the masked blur back after the first frames of a close.
  const dockStyle = useAnimatedStyle(() => ({ opacity: interpolate(frame.get().expansion, [0.55, 0.85], [1, 0], "clamp") }));
  // The tabs themselves drift down a little and fade over the first part of the open; the frost behind them stays.
  const tabsStyle = useAnimatedStyle(() => {
    const t = interpolate(frame.get().expansion, [0, 0.35], [0, 1], "clamp");
    return { opacity: 1 - t, transform: [{ translateY: 16 * t }] };
  });
  // The library steps back and darkens as the player covers it, and returns as it contracts.
  const libraryStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 - frame.get().expansion * 0.06 }] }));
  const shadeStyle = useAnimatedStyle(() => ({ opacity: frame.get().expansion * 0.7 }));
  // Keep the GL viewport fixed. Move its composited image with the card, so a fast
  // close doesn't lose the entire album colour in the first few frames.
  const swirlStyle = useAnimatedStyle(() => {
    const f = frame.get();
    const layer = playerBackdrop(layout, f);
    if (!layer.opacity) return { opacity: 0 };
    const { scaleX, corner } = morphSheet(lift.get(), 1);
    return {
      opacity: layer.opacity,
      borderRadius: squared.get() ? 0 : (18 + (screenCornerRadius - 18) * f.expansion) * corner / layer.scaleY,
      transform: [
        { translateY: layer.translateY },
        { scaleX: layer.scaleX * scaleX },
        { scaleY: layer.scaleY },
      ],
    };
  });
  // Sheets push everything back a step, as a card behind them.
  const recedeStyle = useAnimatedStyle(() => {
    const d = Math.min(1, sheetDepth.get());
    return { transform: [{ translateY: d * 10 }, { scale: 1 - d * 0.05 }] };
  });
  // Darkened by a black layer over it rather than its own opacity: a whole app at part opacity is
  // drawn offscreen first on iOS, which left the player coarse until the depth settled back to 0.
  const recedeDimStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, sheetDepth.get()) * 0.25 }));

  const phoneId = useSyncExternalStore(subscribePhoneEndpoint, () => phoneEndpointInfo()?.id);
  const shownError = usePlaybackNotice(playbackNotice(error, view?.output, phoneId) ?? playbackNotice(view?.error, view?.output, phoneId));
  const outputs = playingOutputs(view);
  const lead = outputs[0] ?? view?.output;
  const leadName = lead?.deviceId === PHONE_DEVICE_ID && (offlineActive() || lead.endpointId === phoneId)
    ? routeName ?? lead.deviceName
    : lead?.deviceName;
  const outputName = spotify?.deviceName ?? (outputs.length > 1 ? `${leadName} + ${outputs.length - 1}` : leadName);
  const shownArtist = (!expanded && shownError) || (shownTrack?.artist ?? (expanded
    ? (view && !hasOutput ? "Choose an output below" : " ")
    : outputName ?? "Choose an output"));
  const dockHeight = layout.miniBottom + MINI_HEIGHT + 8;
  // Typing (Search, a filter), the field, slim player and tab bar ride just above the keyboard, sitting 8 over it
  // instead of their usual corner margin; opening the player brings it back down to fill the screen.
  const keyboardHeight = useKeyboardHeight();
  const keyboardLiftStyle = useAnimatedStyle(() => {
    return { transform: [{ translateY: -Math.max(0, keyboardHeight.get() - layout.navigationMargin + 8) * (1 - frame.get().expansion) }] };
  });
  // The page's field keeps to the slim player's top edge, and is gone soon after that starts to rise.
  const dockBarStyle = useAnimatedStyle(() => {
    const f = frame.get();
    return { opacity: interpolate(f.expansion, [0, 0.25], [1, 0], "clamp"), transform: [{ translateY: f.top - layout.miniTop }] };
  });
  const miniBlur = <BlurView style={StyleSheet.absoluteFill} tint="dark" intensity={55} blurTarget={libraryBackdrop} blurMethod="dimezisBlurViewSdk31Plus" />;
  const coverMenu = (anchor?: { x: number; y: number }) => {
    if (!track) return;
    const run = (work: () => Promise<unknown>, done?: string) => work().then(() => { if (done) { haptic.success(); showToast(done); } return true; },
      failure => { haptic.error(); showToast(reason(failure, "Something went wrong. Please try again."), true); return false; });
    openMenu({ anchor, track, actions: [
      // The queue carries desktop's whole song records.
      ...editActions(track as unknown as Parameters<typeof editActions>[0], pushFromPlayer, run),
      { label: lyricsOpen ? "Show Artwork" : "Show Lyrics", icon: "lyrics", run: () => setLyricsOpen(value => !value) },
    ] });
  };
  useLayoutEffect(() => { coverMenuRef.current = coverMenu; });
  useLayoutEffect(() => {
    textTapRef.current = y => {
      // The touch area runs from the cover's top down through the title and artist lines.
      const below = y - layout.coverSize - TITLE_GAP;
      if (!track || below < 0) return;
      const song = track as unknown as Parameters<typeof editActions>[0];
      const route = below < TITLE_LINE ? albumRoute(song) : artistRoute(song);
      if (!route) return;
      haptic.tap();
      pushFromPlayer(route);
    };
  });
  // Ready by the time the title is tapped; after a moment, so skipping through songs doesn't ask for each one.
  useEffect(() => {
    if (!expanded || !track) return;
    const timer = setTimeout(() => prefetchTrackPages(track as unknown as Parameters<typeof editActions>[0]), 1500);
    return () => clearTimeout(timer);
  }, [expanded, track?.globalId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Stable, so the memoized pages don't re-render with every session update the player gets.
  const changeServer = useRef(onChangeServer);
  useLayoutEffect(() => { changeServer.current = onChangeServer; });
  const render = useCallback((route: Route) => {
    switch (route.kind) {
      case "home": return <HomeScreen />;
      case "library": return <LibraryScreen />;
      case "search": return <SearchScreen />;
      case "settings": return <SettingsScreen onChangeServer={() => changeServer.current()} />;
      case "section": return <SectionScreen section={route.section} />;
      case "playlist": return <PlaylistScreen id={route.id} provider={route.provider} name={route.name} />;
      case "mix": return <MixScreen provider={route.provider} mix={route.mix} />;
      case "album": return <AlbumScreen album={route.album} reveal={route.revealTrack} />;
      case "artist": return <ArtistScreen artist={route.artist} />;
      case "downloads": return <DownloadsScreen collection={route.collection} />;
      case "downloadProgress": return <DownloadProgressScreen />;
      case "audio": return <AudioScreen />;
      case "stats": return <StatsScreen />;
      case "servicePlayback": return <SpotifyScreen />;
      case "serverAdmin": return <ServerAdminScreen />;
      // A page remembered under a name an older version gave it (place.ts); all of those were settings pages.
      default: return <SettingsScreen onChangeServer={() => changeServer.current()} />;
    }
  }, []);
  return (
    <View style={styles.screen} onTouchStart={noteTouch} onTouchEnd={noteTouch} onTouchCancel={noteTouch}>
      <ConnectionStatus message={expanded ? null : connectionError}>
      <Animated.View style={[styles.recede, recedeStyle]}>
        <OpenGate open={expandedUI} side={false} pointerEvents="auto" style={[styles.library, libraryStyle]}>
          <BlurTargetView ref={libraryBackdrop} collapsable={false} style={StyleSheet.absoluteFill}>
            <TabPager tab={tab} page={page} bottomInset={layout.miniBottom + MINI_HEIGHT} popToRoot={popToRoot} onNavigator={takeNavigator} onShow={showTab} render={render} />
          </BlurTargetView>
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.shade, shadeStyle]} />
        </OpenGate>
        <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, keyboardLiftStyle]}>
        {/* Outside the app as it steps back, so it doesn't shrink into a box with it. */}
        <OpenGate open={expandedUI} side={false} pointerEvents="box-none" style={[styles.dock, { height: dockHeight }, dockStyle]}>
          <DockMask pointerEvents="none" style={StyleSheet.absoluteFill} maskElement={
            <LinearGradient colors={DOCK_FADE_COLORS} locations={dockFadeLocations(dockHeight)} style={StyleSheet.absoluteFill} />
          }>
            <BlurView style={StyleSheet.absoluteFill} tint="dark" intensity={65} blurTarget={libraryBackdrop} blurMethod="dimezisBlurViewSdk31Plus" />
            <View style={[StyleSheet.absoluteFill, styles.dockTint]} />
          </DockMask>
          <Animated.View style={[styles.navigation, { height: layout.navigationHeight, paddingBottom: layout.navigationMargin, paddingHorizontal: layout.navigationMargin }, tabsStyle]}>
            <TabBar labels={tabs} index={tabs.indexOf(tab)} page={page} heading={heading} reserve={downloadRoom} onSelect={followPager} onReselect={reselectTab} />
            <DownloadButton reserve={downloadRoom} edge={layout.navigationMargin} onOpen={openDownloadProgress} />
          </Animated.View>
          {/* Darkened with the app, buttons and all (solid, never see-through), inside the dock's own fade so its edge isn't darkened twice. */}
          <DockMask pointerEvents="none" style={StyleSheet.absoluteFill} maskElement={
            <LinearGradient colors={DOCK_FADE_COLORS} locations={dockFadeLocations(dockHeight)} style={StyleSheet.absoluteFill} />
          }>
            <Animated.View style={[StyleSheet.absoluteFill, styles.shade, shadeStyle]} />
          </DockMask>
        </OpenGate>
        <OpenGate open={expandedUI} side={false} pointerEvents="box-none" style={[styles.dockBar, { bottom: layout.miniBottom + MINI_HEIGHT + DOCK_FIELD_GAP }, dockBarStyle]}>
          <DockBarHost />
        </OpenGate>
        <Animated.View pointerEvents="none" style={[styles.surface, { width, height }, bgBottomClipStyle]}>
          <Animated.View style={[styles.surface, styles.surfaceBackground, { width, height }, bgCardStyle]} />
        </Animated.View>
        {/* Frosted like the dock under it while small; fixed at mini height and faded out by 0.16. */}
        <Animated.View pointerEvents="none" style={[styles.miniGlass, { width: width - 16 }, miniGlassStyle]}>
          {/* Kept on iOS, where its faded-out glass isn't drawn at all: mounted again as the player
              closed, it waited on React and came up blank until a busy JS thread got to it. Android's
              blur works from its target whether shown or not, so there it's let go while open. */}
          {Platform.OS === "ios" ? miniBlur : <WhileNotRestingOpen expansion={expansion}>{miniBlur}</WhileNotRestingOpen>}
          <MiniProgress view={view} duration={duration} shown={!expanded} width={width - 16} pos={skipPos} />
        </Animated.View>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.swirlClip, swirlStyle]}>
          {/* Darkened like the desktop lyrics view, and more behind the white controls. */}
          <PlayerSwirl track={swirlTrack} playing={playing && !covered} expansion={expansion} />
        </Animated.View>
        <Animated.View pointerEvents="box-none" style={[styles.surfaceClip, { width, height }, surfaceTopClipStyle]}>
          <Animated.View pointerEvents="box-none" style={[styles.surfaceClip, { width, height }, surfaceBottomClipStyle]}>
            <GestureDetector gesture={pan}>
              <Animated.View collapsable={false} style={[styles.surfaceContent, { width, height }, surfaceContentStyle]} onAccessibilityEscape={expanded ? closePlayer : undefined}>
            {/* Mini-player swipes reveal the neighbouring songs beside it. */}
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, miniStyle]}>
              <GhostStrip strip={strip} pos={skipPos} width={width - 16} veil={skipVeil} />
            </Animated.View>
            {expanded && stripBuilt && !lyricsOpen && <Animated.View pointerEvents="none" style={[styles.carousel, { top: layout.coverTop }, carouselStyle]}>
              <CoverStrip strip={strip} pos={skipPos} step={carouselStep} left={layout.coverLeft} size={layout.coverSize} scale={coverScale} veil={skipVeil} />
            </Animated.View>}
            <Animated.View pointerEvents="none" accessibilityElementsHidden={!expanded} importantForAccessibility={expanded ? "auto" : "no-hide-descendants"} style={[styles.cover, { width: layout.coverSize, height: layout.coverSize }, artStyle, !track && styles.coverEmpty]}>
              <AlbumCover track={shownTrack} size={layout.coverSize} direction={skipDirection} cornerStyle={artCornerStyle} glowCornerStyle={glowCornerStyle} instant={coverInstant} onShown={expanded ? coverShown : undefined} glowStyle={glowStyle} />
            </Animated.View>
            <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.cover, styles.miniCover, miniArtStyle]}>
              <AlbumCover track={shownTrack} size={MINI_ART_SIZE} direction={skipDirection} cornerStyle={styles.miniCoverCorner} instant={coverInstant} onShown={expanded ? undefined : coverShown} glow={false} />
            </Animated.View>
            {TEXT_MODES.map((mode, laid) => {
              // The small player's copy is set at its real size, so at rest it isn't scaled at all:
              // scaled-down text went coarse whenever the app behind a sheet was transformed.
              const small = mode === "mini";
              const unit = small ? TEXT_SCALE.mini : 1;
              return <ModeText key={mode} laid={laid} unit={unit} frame={frame} lyrics={lyricsMode} pos={skipPos} veil={skipVeil} lag={lag} place={textFrame} mini={width - 16} step={carouselStep} width={textWidth(mode) * unit}
                accessible={mode === "expanded" && expanded} small={small} title={shownTrack?.name ?? "Nothing playing"} artist={shownArtist} alert={!!shownError && !expanded} direction={skipDirection} instant={coverInstant} />;
            })}
            {/* Only the placement a swipe can happen in: each copy is restyled every frame of an open or close. */}
            <TextStrip key={stripMode} strip={strip} pos={skipPos} active={skipActive} frame={frame} lyrics={lyricsMode} laid={TEXT_MODES.indexOf(stripMode)} place={textFrame} mini={width - 16} step={carouselStep} veil={skipVeil} width={textWidth(stripMode)} />
            <Animated.View pointerEvents={expanded && lyricsOpen ? "auto" : "none"} accessibilityElementsHidden={!expanded || !lyricsOpen} importantForAccessibility={expanded && lyricsOpen ? "auto" : "no-hide-descendants"} style={[styles.lyrics, { top: layout.lyricsTop, width, height: layout.lyricsHeight }, lyricsStyle]}>
              {lyricsBuilt && lyricsCurrent && <LyricsView key={lyricId ?? "empty"} track={lyricTrack} view={view} active={expanded && lyricsOpen && !covered} height={layout.lyricsHeight} disabled={disabled || !!spotify?.disallowed.includes("seeking")} onSeek={actions.seek} />}
            </Animated.View>
            {/* In lyrics, everything but the lyrics themselves drags the player: down to close, up for the queue. */}
            <GestureDetector gesture={headerPan}>
            <OpenGate open={expandedUI} side collapsable={false} pointerEvents="box-none" style={[styles.details, { width, height }]}>
              {lyricsOpen && <View style={[styles.underLyrics, { top: layout.lyricsTop + layout.lyricsHeight }]} />}
              {/* The cover itself: swipe to skip, hold for the song's menu. */}
              {!lyricsOpen && <GestureDetector gesture={coverGestures}>
                <View collapsable={false} accessible accessibilityLabel="Album cover" accessibilityHint="Swipe left or right to skip. Hold for options. Tap the title for its album, or the artist for theirs." style={[styles.coverTouch, { left: layout.coverLeft, top: layout.coverTop, width: layout.coverSize, height: layout.coverSize + TITLE_GAP + TEXT_HEIGHT }]} />
              </GestureDetector>}
              {/* In lyrics, the whole band above them closes the player; the lyrics themselves scroll. */}
              <View pointerEvents={lyricsOpen ? "auto" : "box-none"} style={[styles.closeBand, { height: lyricsOpen ? layout.lyricsTop : layout.topInset + PLAYER_HANDLE_HEIGHT }]}>
                <Animated.View style={handleStyle}>
                  <Touchable accessibilityRole="button" accessibilityLabel="Close player" accessibilityHint="You can also swipe down" haptic="tap" scale={0.85} onPress={closePlayer} style={styles.collapse}><View style={styles.grabHandle} /></Touchable>
                </Animated.View>
              </View>
              <Animated.View style={[styles.progress, { top: layout.progressTop, width: width - 60 }, progressStyle]}>
                <LiveProgress view={view} duration={duration} active={expanded} disabled={disabled} onSeek={actions.seek} />
              </Animated.View>
              <Animated.View style={[styles.controls, { top: layout.controlsTop, width }, controlsStyle]}>
                <Controls playing={playing} disabled={disabled} canGoBack={spotify ? !spotify.disallowed.includes("skipping_prev") : (queueHistory?.length ?? 0) > 0} canSkip={spotify ? !spotify.disallowed.includes("skipping_next") : (queueUpcoming?.length ?? 0) > 0} onPrevious={actions.previous} onToggle={actions.toggle} onNext={actions.next} />
              </Animated.View>
              <Animated.View style={[styles.volume, { top: layout.volumeTop, left: 50, width: width - 100 }, volumeStyle]}>
                <PlayerVolume view={view} active={expanded && !covered} />
              </Animated.View>
              <Animated.View style={[styles.footer, { bottom: insets.bottom + FOOTER_BOTTOM }, footerStyle]}>
                <Animated.View style={[styles.footerText, outputStyle]}>
                  <Touchable accessibilityRole="button" accessibilityLabel={`Change audio output, currently ${outputName ?? "none selected"}`} scale={0.92} onPress={() => setOutputOpen(true)} style={styles.outputButton}
                    onLayout={event => outputRight.set(20 + event.nativeEvent.layout.x + event.nativeEvent.layout.width)}>
                    <Icon name="output" size={14} color={hasOutput ? colors.text : colors.muted} />
                    <Text style={[styles.output, !hasOutput && { color: colors.muted }]} numberOfLines={1}>{outputName ?? "Choose an output"}</Text>
                  </Touchable>
                  {shownError && <Text accessibilityRole="alert" numberOfLines={2} style={styles.error}>{shownError}</Text>}
                </Animated.View>
                <Touchable accessibilityRole="button" accessibilityLabel={lyricsOpen ? "Show artwork" : "Show lyrics"} accessibilityState={{ selected: lyricsOpen }} disabled={!track} scale={0.85} onPress={() => setLyricsOpen(value => !value)} style={[styles.footerButton, lyricsOpen && styles.lyricsSelected]}><Icon name="lyricsFill" size={22} /></Touchable>
                <Touchable accessibilityRole="button" accessibilityLabel="Open queue" accessibilityHint="Or pull the player up" scale={0.85} onPress={openQueue} style={styles.footerButton}><Icon name="queue" size={22} /></Touchable>
              </Animated.View>
            </OpenGate>
            </GestureDetector>
            <Animated.View pointerEvents="none" onLayout={event => pullHintWidth.set(event.nativeEvent.layout.width)} style={[styles.pullHint, { bottom: insets.bottom + FOOTER_BOTTOM + (FOOTER_ROW - PULL_HINT_HEIGHT) / 2 }, pullHintStyle]}>
              {Platform.OS === "ios" && <BlurView style={StyleSheet.absoluteFill} tint="dark" intensity={45} />}
              <Icon name="queue" size={14} />
              <Text style={styles.pullHintText}>Queue</Text>
            </Animated.View>
            <OpenGate open={expandedUI} side={false} pointerEvents="box-none" style={[styles.mini, { width: width - 16 }, miniStyle]}>
              <GestureDetector gesture={miniSkip}>
                <View collapsable={false} style={styles.miniTrack}>
                  <Touchable accessibilityRole="button" accessibilityLabel={`Open player${track ? `: ${track.name}, ${track.artist}` : ""}`} accessibilityHint="Swipe up to open, sideways to skip" scale={0.98} haptic="soft" onPress={openPlayer} style={StyleSheet.absoluteFill}><View /></Touchable>
                </View>
              </GestureDetector>
              <Touchable accessibilityRole="button" accessibilityLabel={`Change audio output, currently ${outputName ?? "none selected"}`} haptic="select" scale={0.8} onPress={() => setOutputOpen(true)} style={styles.miniButton}><Icon name="output" size={16} color={hasOutput ? colors.secondary : colors.muted} /></Touchable>
              <PlayPauseButton playing={playing} disabled={disabled} size={17} onToggle={actions.toggle} />
            </OpenGate>
              </Animated.View>
            </GestureDetector>
          </Animated.View>
        </Animated.View>
        </Animated.View>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.recedeDim, recedeDimStyle]} />
      </Animated.View>
      <QueueHost view={view} openerRef={queueOpener} onCovered={setQueueOpen} push={pushFromPlayer} />
      {outputOpen && <OutputPicker view={view} routeName={routeName} onClose={closeOutput} />}
      {/* Under the sheets a menu opens, so its row settling back goes beneath them. */}
      <ContextMenuHost under={expanded ? 0 : layout.miniBottom + MINI_HEIGHT} />
      <HoldWarmup />
      <SheetHosts />
      <ToastHost bottom={dockHeight + 8} openBottom={insets.bottom + 72} expansion={expansion} />
      </ConnectionStatus>
    </View>
  );
});

const styles = StyleSheet.create({
  screen: { flex: 1, overflow: "hidden", backgroundColor: colors.base },
  recede: { flex: 1, overflow: "hidden", borderCurve: "continuous", backgroundColor: colors.base },
  recedeDim: { backgroundColor: colors.base },
  library: { flex: 1, overflow: "hidden", borderCurve: "continuous" },
  dock: { position: "absolute", left: 0, right: 0, bottom: 0, overflow: "hidden" },
  // As wide as the slim player under it.
  dockBar: { position: "absolute", left: 8, right: 8, top: 0 },
  dockTint: { backgroundColor: NO_BLUR ? "rgba(10, 10, 10, 0.92)" : "rgba(10, 10, 10, 0.45)" },
  navigation: { position: "absolute", left: 0, right: 0, bottom: 0, justifyContent: "flex-end" },
  shade: { backgroundColor: colors.base },
  swirlClip: { overflow: "hidden", borderCurve: "continuous" },
  surface: { position: "absolute", left: 0, top: 0, overflow: "hidden", borderCurve: "continuous" },
  surfaceBackground: { borderWidth: StyleSheet.hairlineWidth },
  surfaceClip: { position: "absolute", left: 0, top: 0, overflow: "hidden" },
  surfaceContent: { position: "absolute", left: 0, top: 0 },
  miniGlass: { position: "absolute", left: 0, top: 0, height: MINI_HEIGHT, borderRadius: 18, borderCurve: "continuous", overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge, transformOrigin: "top left" },
  closeBand: { position: "absolute", left: 0, right: 0, top: 0, alignItems: "center", zIndex: 2 },
  // Lyrics open: the room under them, so a drag there (not only on the controls) moves the player.
  underLyrics: { position: "absolute", left: 0, right: 0, bottom: 0 },
  collapse: { height: PLAYER_HANDLE_HEIGHT, width: 72, alignItems: "center", justifyContent: "center" },
  coverTouch: { position: "absolute" },
  lyrics: { position: "absolute", left: 0 },
  lyricsSelected: { backgroundColor: fill.pressed, borderRadius: radius.md },
  grabHandle: { width: 36, height: 5, borderRadius: 3, backgroundColor: "rgba(235, 235, 235, 0.4)" },
  footer: { position: "absolute", left: 20, right: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md },
  footerText: { flex: 1, alignItems: "flex-start" },
  outputButton: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36, maxWidth: "100%", paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: fill.card },
  footerButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  output: { flexShrink: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600" },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 18, marginTop: 4, paddingHorizontal: 4 },
  pullHint: { position: "absolute", alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "80%", height: PULL_HINT_HEIGHT, paddingHorizontal: 14, borderRadius: radius.pill, backgroundColor: glass.panel, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge, overflow: "hidden" },
  pullHintText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "600", flexShrink: 1 },
  mini: { position: "absolute", left: 0, top: 0, height: MINI_HEIGHT, flexDirection: "row", alignItems: "center", paddingRight: 4 },
  miniTrack: { flex: 1, height: MINI_HEIGHT },
  miniButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  wash: { position: "absolute", left: 0, top: 0, bottom: 0, flexDirection: "row" },
  // The played part starts at the song's left edge: clipped there, so the lead fade shows outside it.
  washClip: { position: "absolute", left: 0, top: 0, bottom: 0, overflow: "hidden" },
  washLead: { position: "absolute", left: -WASH_EDGE, top: 0, bottom: 0, width: WASH_EDGE },
  washBand: { position: "absolute", left: 0, top: 0, bottom: 0 },
  washSpan: { position: "absolute", left: 0, top: 0, bottom: 0, backgroundColor: WASH, transformOrigin: "left" },
  washTail: { position: "absolute", left: 0, top: 0, bottom: 0, width: WASH_EDGE },
  washBody: { flex: 1, backgroundColor: WASH },
  washEdge: { width: WASH_EDGE },
  ghost: { position: "absolute", left: 10, right: 96, top: 10, height: 44, flexDirection: "row", alignItems: "center", gap: 12 },
  cover: { position: "absolute", left: 0, top: 0, transformOrigin: "top left", zIndex: 1 },
  miniCover: { width: MINI_ART_SIZE, height: MINI_ART_SIZE },
  // playerFrame's artRadius at rest small.
  miniCoverCorner: { borderRadius: 6 },
  carousel: { position: "absolute", left: 0, right: 0, height: 1, overflow: "visible" },
  neighbour: { position: "absolute", top: 0, borderRadius: 15, overflow: "hidden", backgroundColor: fill.faint },
  coverEmpty: { shadowColor: colors.text, shadowOpacity: 0.18, shadowRadius: 30, shadowOffset: { width: 0, height: 0 } },
  info: { position: "absolute", left: 0, top: 0, transformOrigin: "top left" },
  title: { color: colors.text, fontFamily: fonts.sans, fontWeight: "700", letterSpacing: -0.3, fontSize: 19, lineHeight: 24 },
  artist: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.body, lineHeight: 20, marginTop: 6 },
  // The same type at the small player's scale (TEXT_SCALE.mini), drawn there at its real size.
  miniTitle: { letterSpacing: -0.3 * TEXT_SCALE.mini, fontSize: 19 * TEXT_SCALE.mini, lineHeight: 24 * TEXT_SCALE.mini },
  miniArtist: { fontSize: textSize.body * TEXT_SCALE.mini, lineHeight: 20 * TEXT_SCALE.mini, marginTop: 6 * TEXT_SCALE.mini },
  alert: { color: colors.error },
  details: { position: "absolute", left: 0, top: 0 },
  progress: { position: "absolute", left: 30 },
  controls: { position: "absolute", left: 0 },
  volume: { position: "absolute" },
});
