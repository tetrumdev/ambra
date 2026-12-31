import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Artwork } from "./Artwork";
import type { Track } from "./client";
import { useDownloadMark } from "./downloads";
import { Icon } from "./Icons";
import Animated, { interpolate, makeMutable, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, type SharedValue } from "react-native-reanimated";
import { LAND_MS, SettleWash, WASH_RETURN_MS } from "./ripple";
import { SwipeOffset, SwipeRow, type Swipes } from "./shell/SwipeRow";
import { LiftMark, RowRemoval } from "./shell/ContextMenu";
import { colors, fill, fonts, space, textSize } from "./theme";
import { Touchable, type Frame, type RowLeave } from "./Touchable";
import { rowCarried } from "./shell/touches";

export const ROW_HEIGHT = 64;
/** The binding connector's colour. */
const BINDING = colors.accent;
/** A row's place that its list keeps current (`current` for touches, `shared` for its style), so the row isn't redrawn when only that changes. */
export type LivePlace = {
  current: number;
  shared: SharedValue<number>;
  /**
   * How many rows a reorder has moved the row so far: its style moves it by `lead`, and its list
   * moves it back by the same (`held`, a prop drawn with the list's order). A drop's write to
   * `lead` and the list's reordered commit each leave the row where it shows, whichever lands first.
   * `ahead` is `lead`'s last value, for the list.
   */
  lead: SharedValue<number>;
  ahead: number;
};
export type RowIndex = number | LivePlace;
export const rowAt = (index: RowIndex) => typeof index === "number" ? index : index.current;
/** The rows of a list mounted now, by index, for taking many of them away at once. */
export const LeavingRows = createContext<Map<RowIndex, RowLeave> | null>(null);
/** On a lifted copy of a row, how far it is picked up (0 to 1): its length fades out to leave the title the room. */
export const RowLift = createContext<SharedValue<number> | null>(null);
/** Tells a held row's list that the touch has shown as a press (see ReorderRow): the hold's highlight starts then, not at touch-down. */
export const PressShown = createContext<(() => void) | null>(null);


/**
 * Which binding is stepping back, and how far (0 to 1): while one of its songs is swiped or held,
 * the line leaves every song in it. Only the original row drives the fade.
 */
const bindFade = makeMutable({ bind: "", level: 0, owner: 0 });
let lines = 0;

/** How far a full-bleed layer's sides are from the phone's, so it runs edge to edge past the list's margins. */
function useBleed() {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const window = useWindowDimensions().width;
  const [sides, setSides] = useState({ left: 0, right: 0 });
  const measure = () => ref.current?.measureInWindow((x, _y, width) => {
    const next = { left: Math.max(0, x + sides.left), right: Math.max(0, window - x - width + sides.right) };
    // Under a point is the page's own scale behind the player, which never comes out even: following it redrew the row on every frame.
    if (Math.abs(next.left - sides.left) >= 1 || Math.abs(next.right - sides.right) >= 1) setSides(next);
  });
  return { ref, sides, measure };
}

/** The loaded song's steady shade, edge to edge like the press light rather than a box inside the list's margins. */
function NowPlayingShade() {
  const { ref, sides, measure } = useBleed();
  return <View ref={ref} collapsable={false} pointerEvents="none" onLayout={measure} style={[styles.wash, styles.nowPlaying, { left: -sides.left, right: -sides.right }]} />;
}

/**
 * Desktop's binding connector (.trackBinding): a warm line down the bound songs at the row's end,
 * ringed at the first and the last. It steps back with the binding while one of its songs is swiped or held.
 */
function BoundLine({ bound, bind }: { bound: Bound; bind: string }) {
  const [me] = useState(() => ++lines);
  const offset = useContext(SwipeOffset);
  const settle = useContext(SettleWash);
  // This song's own stepping back, which the rest of its binding follows.
  const own = useDerivedValue(() => {
    const swipe = offset ? interpolate(Math.abs(offset.get()), [0, 32], [1, 0], "clamp") : 1;
    if (!settle) return swipe;
    const index = settle.place.get();
    if (settle.hidden.get() || index === settle.from?.get() || index === settle.landing?.get()) return 0;
    return index === settle.rippleAt?.get()
      ? swipe * interpolate(settle.rowClock.get(), [LAND_MS, LAND_MS + WASH_RETURN_MS], [0, 1], "clamp")
      : swipe;
  });
  useAnimatedReaction(() => own.get(), now => {
    if (now < 1) bindFade.set({ bind, level: 1 - now, owner: me });
    else if (bindFade.get().owner === me) bindFade.set({ bind: "", level: 0, owner: 0 });
  });
  useEffect(() => () => { if (bindFade.get().owner === me) bindFade.set({ bind: "", level: 0, owner: 0 }); }, [me]);
  const fade = useAnimatedStyle(() => {
    const group = bindFade.get();
    return { opacity: Math.min(own.get(), group.bind === bind ? 1 - group.level : 1) };
  });
  return <Animated.View pointerEvents="none" style={[styles.binding, fade]}>
    <View style={[styles.bindingLine, bound === "first" && styles.bindingFrom, bound === "last" && styles.bindingTo]} />
    {bound !== "middle" && <View style={styles.bindingRing} />}
  </Animated.View>;
}
export type Bound = "first" | "middle" | "last";
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** A lifted row's words and length: the length fades as the row rises, and the words widen into its place. */
function LiftedWords({ lift, time, children }: { lift: SharedValue<number>; time: string; children: ReactNode }) {
  // A guess until it is drawn, near enough for the frame or two that takes.
  const width = useSharedValue(time.length * 7);
  const words = useAnimatedStyle(() => ({ marginRight: (width.get() + space.md) * (1 - Math.min(1, Math.max(0, lift.get()))) }));
  // Gone by halfway, so the words never run over it.
  const fade = useAnimatedStyle(() => ({ opacity: Math.max(0, 1 - 2 * lift.get()) }));
  return <>
    <Animated.View style={[styles.text, words]}>{children}</Animated.View>
    <Animated.Text onLayout={event => width.set(event.nativeEvent.layout.width)} style={[styles.duration, styles.durationLifted, fade]}>{time}</Animated.Text>
  </>;
}

/** Qobuz's mark before the artist: a check, gold for Hi-Res and white otherwise, or a spinner while it downloads. */
function DownloadMark({ id }: { id: string }) {
  const mark = useDownloadMark(id);
  if (!mark) return null;
  if (mark === "downloading") return <ActivityIndicator size="small" color={colors.muted} style={styles.downloading} accessibilityLabel="Downloading" />;
  return <View accessibilityLabel={mark === "hiRes" ? "Downloaded in Hi-Res" : "Downloaded"} style={[styles.mark, mark === "hiRes" && styles.hiRes]}>
    <Icon name="check" size={8} color={colors.base} />
  </View>;
}

/**
 * A song in a list. Tap plays it; swipe it aside for quick actions (see `SwipeRow`). Holding
 * it (see `ReorderRow`) lifts it and opens its menu beside it.
 */
export const TrackRow = memo(function TrackRow({ track, index, active, playing, bound, bind = "", albumByline, detail, revealed = false, swipes, onPress, onMenu, enter, shade = true }: {
  track: Track;
  index: RowIndex;
  active: boolean;
  playing: boolean;
  /** Bound songs read as one block, joined by desktop's connector (.trackBinding). */
  bound?: Bound;
  /** Which binding the song is in, so the whole binding steps back together. */
  bind?: string;
  /** Album rows omit artwork. A null byline also omits the repeated artist. */
  albumByline?: string | null;
  /** A small note under the artist, like the song's service in search. */
  detail?: string;
  /** The song a page was opened at (Go to Album): shaded until the list is touched, as desktop's revealed row. */
  revealed?: boolean;
  /** Quick actions behind the row, read when a swipe starts. */
  swipes?: () => Swipes;
  onPress: (index: number) => void;
  /** Opens the song's menu beside the row, at `frame` on screen: for VoiceOver's Options action (a hold does it by touch). */
  onMenu?: (index: number, frame: Frame) => void;
  /** Just joined its list: it opens its place rather than appearing in it. */
  enter?: boolean;
  /** false: the playing song's shade is left to what it's drawn on (a card turning into this row wears it whole). */
  shade?: boolean;
}) {
  const row = useRef<ComponentRef<typeof View>>(null);
  const mark = useContext(LiftMark);
  // How to take the row away, for removals from its menu (held, via the ReorderRow around it, or ⋯).
  const leaveRef = useRef<RowLeave | null>(null);
  const removalRef = useContext(RowRemoval);
  useLayoutEffect(() => { if (removalRef) removalRef.current = (run, options) => leaveRef.current?.(run, options); }, [removalRef]);
  // Lists that take many rows away at once (clearing the queue) reach each row through this.
  const rowsRef = useContext(LeavingRows);
  const pressShown = useContext(PressShown);
  const lift = useContext(RowLift);
  const words = <>
    <Text numberOfLines={1} style={[styles.name, active && styles.activeName]}>{track.name.replace(/\s+/g, " ")}</Text>
    {albumByline !== null && <View style={styles.byline}>
      {albumByline === undefined && <DownloadMark id={track.globalId} />}
      <Text numberOfLines={1} style={styles.artist}>{albumByline ?? (detail ? `${track.artist}  ·  ${detail}` : track.artist)}</Text>
    </View>}
  </>;
  useLayoutEffect(() => {
    if (!rowsRef) return;
    const rows = rowsRef;
    const mine = (run: () => unknown, options?: Parameters<RowLeave>[1]) => leaveRef.current?.(run, options);
    rows.set(index, mine);
    return () => { if (rows.get(index) === mine) rows.delete(index); };
  }, [rowsRef, index]);
  return (
    <SwipeRow swipes={swipes} leaveRef={leaveRef} enter={enter} restHeight={ROW_HEIGHT}>
      <View ref={row} collapsable={false}>
      <Touchable
        accessibilityRole="button"
        accessibilityLabel={`${active ? (playing ? "Pause" : "Resume") : "Play"} ${track.name}, ${track.artist}`}
        accessibilityHint={[swipes && "Swipe sideways for quick actions.", onMenu && "Hold for more options."].filter(Boolean).join(" ") || undefined}
        accessibilityActions={onMenu ? [{ name: "options", label: "Options" }] : undefined}
        onAccessibilityAction={onMenu && (event => {
          if (event.nativeEvent.actionName !== "options") return;
          row.current?.measureInWindow((x, y, width, height) => {
            const frame = { x, y, width, height };
            onMenu(rowAt(index), { ...(mark ? mark(frame) : frame), leave: run => leaveRef.current?.(run) });
          });
        })}
        accessibilityState={{ selected: active }}
        // A row that can be held lights up with its hold's glow (ReorderRow) instead: the flat shade would cover it.
        highlight={!pressShown}
        bleed={!pressShown}
        // A scaled row's text is a stretched bitmap on iOS and turns soft; the row only lights up.
        scale={1}
        haptic="select"
        onPressIn={() => pressShown?.()}
        // Tapped while another song is carried, it's picked up with it (useReorder), not played.
        onPress={() => { if (!rowCarried()) onPress(rowAt(index)); }}
        style={styles.row}
      >
        {revealed && <View pointerEvents="none" style={styles.revealed} />}
        {active && shade && <NowPlayingShade />}
        {bound && <BoundLine bound={bound} bind={bind} />}
        {albumByline === undefined && <Artwork track={track} />}
        {lift ? <LiftedWords lift={lift} time={clock(track.durationSeconds)}>{words}</LiftedWords> : <>
          <View style={styles.text}>{words}</View>
          <Text style={styles.duration}>{clock(track.durationSeconds)}</Text>
        </>}
      </Touchable>
      </View>
    </SwipeRow>
  );
});

const styles = StyleSheet.create({
  // Desktop's revealed row (#2c2c2c on its black).
  revealed: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: "#2c2c2c", borderRadius: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, height: ROW_HEIGHT, paddingLeft: 8, paddingRight: 16 },
  wash: { position: "absolute", top: 0, bottom: 0 },
  // The loaded song: a steady shade, as desktop's [data-now-playing], findable while scrolling.
  nowPlaying: { backgroundColor: fill.faint },
  text: { flex: 1, gap: space.xs },
  name: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row },
  activeName: { color: colors.accent, fontWeight: "600" },
  byline: { flexDirection: "row", alignItems: "center", gap: 6 },
  artist: { flexShrink: 1, color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  mark: { width: 13, height: 13, borderRadius: 6.5, backgroundColor: colors.text, alignItems: "center", justifyContent: "center" },
  hiRes: { backgroundColor: "#dcc07f" },
  downloading: { width: 13, height: 13, transform: [{ scale: 0.6 }] },
  // In the row's end margin, past the duration, as desktop draws it before the menu column.
  // Flush with the row's end, clear of the duration.
  binding: { position: "absolute", top: 0, bottom: 0, right: 0, width: 8, alignItems: "center", justifyContent: "center" },
  // Reaches a little into the next row, so the rows' ripple can't open a gap in the line.
  bindingLine: { position: "absolute", top: -2, bottom: -2, width: 2, backgroundColor: BINDING },
  bindingFrom: { top: ROW_HEIGHT / 2 + 3 },
  bindingTo: { bottom: ROW_HEIGHT / 2 + 3 },
  bindingRing: { width: 8, height: 8, borderRadius: 4, borderWidth: 2, borderColor: BINDING },
  durationLifted: { position: "absolute", right: 16, alignSelf: "center" },
  duration: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, fontVariant: ["tabular-nums"] },
});
