import { LinearGradient } from "expo-linear-gradient";
import MaskedView from "@react-native-masked-view/masked-view";
import { createContext, memo, useContext, useLayoutEffect, useRef, type ComponentRef, type ComponentType, type ReactElement } from "react";
import { ActivityIndicator, StyleSheet, Text, View, type ViewProps } from "react-native";
import { Artwork } from "./Artwork";
import type { Track } from "./client";
import { useDownloadMark } from "./downloads";
import { Icon } from "./Icons";
import { SwipeRow, type Swipes } from "./shell/SwipeRow";
import { LiftMark, RowRemoval } from "./shell/ContextMenu";
import { colors, fill, fonts, space, textSize } from "./theme";
import { Touchable, type Frame, type RowLeave } from "./Touchable";

export const ROW_HEIGHT = 64;
/** The rows of a list mounted now, by index, for taking many of them away at once. */
export const LeavingRows = createContext<Map<number, RowLeave> | null>(null);

// MaskedView 0.3.2's constructor intersection loses React component props with TypeScript 6.
const FadeMask = MaskedView as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** The amber wash across bound songs, fading in down the first and out down the last (desktop's .libraryItem[data-package]). */
function BoundWash({ bound }: { bound: Bound }) {
  const wash = <LinearGradient pointerEvents="none" colors={["rgba(92, 56, 0, 0.6)", "transparent"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />;
  if (bound === "middle") return wash;
  return <FadeMask pointerEvents="none" style={StyleSheet.absoluteFill}
    maskElement={<LinearGradient colors={bound === "first" ? ["transparent", "#000"] : ["#000", "transparent"]} style={StyleSheet.absoluteFill} />}>
    {wash}
  </FadeMask>;
}
export type Bound = "first" | "middle" | "last";
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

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
 * it (see `ReorderRow`) or tapping ⋯ lifts it and opens its menu beside it.
 */
export const TrackRow = memo(function TrackRow({ track, index, active, playing, bound, detail, swipes, onPress, onMenu, menuSpace, enter }: {
  track: Track;
  index: number;
  active: boolean;
  playing: boolean;
  /** Bound songs read as one block, in a faint wash of desktop's amber (.libraryItem[data-package]). */
  bound?: Bound;
  /** A small note under the artist, like the song's service in search. */
  detail?: string;
  /** Quick actions behind the row, read when a swipe starts. */
  swipes?: () => Swipes;
  onPress: (index: number) => void;
  /** Opens the song's menu beside the row, at `frame` on screen. */
  onMenu?: (index: number, frame: Frame) => void;
  /** Leaves the menu button's room without one, so a lone row lines up with rows that have it. */
  menuSpace?: boolean;
  /** Just joined its list: it opens its place rather than appearing in it. */
  enter?: boolean;
}) {
  const row = useRef<ComponentRef<typeof View>>(null);
  const mark = useContext(LiftMark);
  // How to take the row away, for removals from its menu (held, via the ReorderRow around it, or ⋯).
  const leaveRef = useRef<RowLeave | null>(null);
  const removalRef = useContext(RowRemoval);
  useLayoutEffect(() => { if (removalRef) removalRef.current = (run, options) => leaveRef.current?.(run, options); }, [removalRef]);
  // Lists that take many rows away at once (clearing the queue) reach each row through this.
  const rowsRef = useContext(LeavingRows);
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
        accessibilityState={{ selected: active }}
        highlight
        // A scaled row's text is a stretched bitmap on iOS and turns soft; the row only lights up.
        scale={1}
        haptic="select"
        onPress={() => onPress(index)}
        style={[styles.row, active && styles.nowPlaying]}
      >
        {bound && <BoundWash bound={bound} />}
        <Artwork track={track} />
        <View style={styles.text}>
          <Text numberOfLines={1} style={[styles.name, active && styles.activeName]}>{track.name.replace(/\s+/g, " ")}</Text>
          <View style={styles.byline}>
            <DownloadMark id={track.globalId} />
            <Text numberOfLines={1} style={styles.artist}>{detail ? `${track.artist}  ·  ${detail}` : track.artist}</Text>
          </View>
        </View>
        <Text style={styles.duration}>{clock(track.durationSeconds)}</Text>
        {onMenu ? <Touchable accessibilityRole="button" accessibilityLabel={`Options for ${track.name}`} haptic="hold" hitSlop={6} scale={0.8}
          onPress={() => row.current?.measureInWindow((x, y, width, height) => {
            const frame = { x, y, width, height };
            onMenu(index, { ...(mark ? mark(frame) : frame), leave: run => leaveRef.current?.(run) });
          })} style={styles.more}>
          {/* Desktop's mark: three dots stacked, 15 points tall, in ink. */}
          <Icon name="more" size={15} color={colors.text} exact />
        </Touchable> : <View style={menuSpace ? styles.more : styles.moreSpacer} />}
      </Touchable>
      </View>
    </SwipeRow>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: space.md, height: ROW_HEIGHT, paddingLeft: 8, overflow: "hidden" },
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
  duration: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, fontVariant: ["tabular-nums"] },
  more: { width: 40, height: 48, alignItems: "center", justifyContent: "center" },
  moreSpacer: { width: 16 },
});
