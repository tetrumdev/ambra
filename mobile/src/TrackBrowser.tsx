import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { Animated, type FlatList, Platform, StyleSheet, Text, View, useAnimatedValue, type ViewProps } from "react-native";
import { ListScrollbar } from "./ListScrollbar";
import { WhenSettled } from "./shell/chrome";
import { changeQueue, command, currentTrack, type PlaylistContents, type QueueItem, type SessionView, type Track } from "./client";
import { editUpcoming, removeHistory, replayHistory } from "./queueModel";
import { openMenu } from "./shell/ContextMenu";
import { Sheet, SheetFlatList } from "./Sheet";
import { colors, fonts, glass, haptic, radius, space, textSize } from "./theme";
import { Touchable, type Frame, type RowLeave } from "./Touchable";
import { LeavingRows, TrackRow, ROW_HEIGHT, type Bound } from "./TrackRow";
import { ReorderRow, moved, rowKeys, useReorder, type RowReorder } from "./reorder";
import type { Swipes } from "./shell/SwipeRow";

/** For the lifted copies of rows: they look like the rows, ⋯ included, but do nothing. */
const noop = () => {};

export { TrackRow };
const message = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

/** Where each song sits in the songs bound with it; a package with one playable song isn't shown. */
export function boundRows(contents: Pick<PlaylistContents, "playlist" | "tracks"> | null) {
  const rows = new Map<string, Bound>();
  const playable = new Set(contents?.tracks.map(track => track.globalId));
  for (const pack of contents?.playlist.packages ?? []) {
    const shown = pack.filter(id => playable.has(id));
    if (shown.length < 2) continue;
    shown.forEach((id, at) => rows.set(id, at === 0 ? "first" : at === shown.length - 1 ? "last" : "middle"));
  }
  return rows;
}

/**
 * The shared queue, laid out like desktop's: what's playing, then what's next. Swipe a song
 * right to play it next, left to remove it; hold and drag to move it.
 */
export function QueueSheet({ view, onClose }: { view: SessionView | null; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const now = currentTrack(view);
  const playing = !!view?.playing;
  const byId = useMemo(() => new Map(view?.queue.tracks?.map(track => [track.globalId, track])), [view?.queue.tracks]);
  const upcoming = useMemo(() => view?.queue.upcoming ?? [], [view?.queue.upcoming]);
  const keys = useMemo(() => rowKeys(upcoming.map(item => item.globalTrackId)), [upcoming]);
  const latest = useRef(view);
  useLayoutEffect(() => { latest.current = view; });

  /** Resolves to whether it worked, so a row taken away at once can come back if not. */
  const perform = useCallback((work: () => Promise<void>) => {
    setError(null);
    return work().then(() => true, reason => {
      haptic.error();
      setError(message(reason, "Couldn't update the queue."));
      return false;
    });
  }, []);
  const edit = useCallback((index: number, action: "play" | "next" | "remove") => {
    const expected = latest.current?.queueRevision ?? 0;
    return perform(() => changeQueue((queue, revision) => editUpcoming(queue, revision, expected, index, action), action === "play"));
  }, [perform]);
  const onPress = useCallback((index: number) => edit(index, "play"), [edit]);
  const onMore = useCallback((index: number, frame: Frame) => {
    const track = byId.get(latest.current?.queue.upcoming[index]?.globalTrackId ?? "");
    if (!track) return;
    openMenu({ track, lifted: { frame, node: <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> }, actions: [
      { label: "Play Next", icon: "playNext", run: () => edit(index, "next") },
      { label: "Remove from Queue", icon: "remove", destructive: true, removes: true, run: () => edit(index, "remove") },
    ] });
  }, [byId, edit]);
  const swipes = useCallback((index: number): Swipes => ({
    start: [{ icon: "playNext", label: "Play Next", tone: "primary", run: () => edit(index, "next") }],
    end: [{ icon: "remove", label: "Remove", tone: "remove", run: () => edit(index, "remove") }],
  }), [edit]);
  // Desktop's "Played songs": collapsed until asked for, the latest just above Now Playing.
  const [playedOpen, setPlayedOpen] = useState(false);
  const played = useMemo(() => (view?.queue.history ?? []).slice(-50), [view?.queue.history]);
  const replay = (historyId: string) => perform(() => changeQueue(queue => replayHistory(queue, historyId), true));
  const forget = (historyId: string) => perform(() => changeQueue(queue => removeHistory(queue, historyId)));
  const toggle = useCallback(() => perform(() => command(latest.current?.playing ? "pause" : "play")), [perform]);
  /** The upcoming rows mounted now, and where the list is scrolled, so Clear can send off the ones in view. */
  const rows = useRef(new Map<number, RowLeave>()).current;
  const offset = useRef(0);
  const [clearing, setClearing] = useState(false);
  /**
   * The songs in view fly off one after another, top to bottom, the list held still meanwhile;
   * then the queue is cleared. If that fails, they come back.
   */
  const clear = () => {
    const expected = view?.queueRevision;
    const first = Math.floor((offset.current - header) / ROW_HEIGHT);
    const last = Math.ceil((offset.current + viewport - header) / ROW_HEIGHT);
    let done = (_ok: boolean) => {};
    const outcome = new Promise<boolean>(resolve => { done = resolve; });
    let longest = 0;
    for (const [index, leave] of rows) {
      const step = index - Math.max(0, first);
      const delay = index > last || step < 0 ? 0 : step * 45;
      longest = Math.max(longest, delay);
      if (delay || step === 0) setTimeout(() => haptic.tick(), delay);
      leave(() => outcome, { fold: false, delay });
    }
    setClearing(true);
    setTimeout(() => {
      void perform(() => changeQueue((queue, revision) => {
        if (revision !== expected) throw new Error("The queue changed. Please try again.");
        return { ...queue, upcoming: [] };
      })).then(ok => { done(ok); setClearing(false); });
    }, longest + 260);
  };
  const list = useRef<FlatList<unknown>>(null);
  const reorder = useReorder({
    data: upcoming,
    list,
    count: upcoming.length,
    onMove: (from, to) => {
      const expected = latest.current?.queueRevision ?? 0;
      perform(() => changeQueue((queue, revision) => {
        if (revision !== expected) throw new Error("The queue changed on another device. Please try again.");
        return { ...queue, upcoming: moved(queue.upcoming, from, to) };
      }));
    },
    renderLifted: index => {
      const track = byId.get(upcoming[index]?.globalTrackId ?? "");
      return track ? <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> : null;
    },
  });

  // What a row needs of the reorder never changes, so rows can skip redrawing.
  const { from, to, controller, ripple } = reorder;
  const rowReorder = useMemo(() => ({ from, to, controller, ripple }), [from, to, controller, ripple]);
  // Stable, so a session update (a position report, many a second) redraws no rows at all.
  const renderItem = useCallback(({ item, index }: { item: QueueItem; index: number }) =>
    <LeavingRows.Provider value={rows}><QueueRow track={byId.get(item.globalTrackId)} index={index} reorder={rowReorder} onPress={onPress} onMenu={onMore} swipes={swipes} /></LeavingRows.Provider>,
  [byId, rowReorder, onPress, onMore, swipes]);

  const scroll = useAnimatedValue(0);
  const [viewport, setViewport] = useState(0);
  const [header, setHeader] = useState(0);
  const [errorHeight, setErrorHeight] = useState(0);
  // The rows start below the list's header, and below the error while one shows above the list.
  useLayoutEffect(() => { reorder.onRowsLayout(header + (error ? errorHeight : 0)); });
  const insets = useSafeAreaInsets();
  /** The sheet's foot under the list, which the list runs on into. */
  const foot = insets.bottom + space.md;
  const content = header + upcoming.length * ROW_HEIGHT + foot;
  return (
    <Sheet
      label="Queue"
      tall
      onClose={onClose}
      grip={<View style={styles.heading}>
        <View style={styles.headingText}>
          <Text style={styles.title}>Queue</Text>
          <Text style={styles.subtitle} numberOfLines={1}>{view?.output?.deviceName ?? "No output selected"}</Text>
        </View>
        {upcoming.length > 0 && <Touchable accessibilityRole="button" accessibilityLabel="Clear upcoming songs" haptic="warning" scale={0.9} disabled={clearing} onPress={clear} style={styles.clear}><Text style={styles.clearLabel}>Clear</Text></Touchable>}
      </View>}
    >
      {() => <WhenSettled>{settled => <View style={[styles.list, { marginBottom: -foot }]} {...reorder.containerProps}>
        {error && <Text accessibilityRole="alert" onLayout={event => setErrorHeight(event.nativeEvent.layout.height)} style={styles.error}>{error}</Text>}
        <EdgeFade scroll={scroll} range={content - viewport}>
        <SheetFlatList
          ref={list as never}
          scrollsToTop={false}
          {...reorder.listProps}
          onScroll={event => { reorder.listProps.onScroll(event); offset.current = event.nativeEvent.contentOffset.y; scroll.setValue(offset.current); }}
          scrollEnabled={reorder.listProps.scrollEnabled && !clearing}
          onLayout={event => setViewport(event.nativeEvent.layout.height)}
          showsVerticalScrollIndicator={false}
          // Runs on under the home indicator, so the last song can scroll clear of the fade.
          contentContainerStyle={{ paddingBottom: foot }}
          style={styles.list}
          data={upcoming}
          initialNumToRender={10}
          maxToRenderPerBatch={8}
          // A screenful while the sheet rises, then a few ahead: building many rows at once stalls touches.
          windowSize={settled ? 9 : 1}
          // Every row is the same height, so the list knows its whole length before drawing it.
          getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: header + ROW_HEIGHT * index, index })}
          keyExtractor={(_, index) => keys[index]}
          extraData={byId}
          ListHeaderComponent={<View onLayout={event => setHeader(event.nativeEvent.layout.height)}>
            {played.length > 0 && <Touchable accessibilityRole="button" accessibilityState={{ expanded: playedOpen }} haptic="tick" onPress={() => setPlayedOpen(open => !open)}>
              <Text style={styles.section}>Played  ·  {played.length}  {playedOpen ? "▾" : "▸"}</Text>
            </Touchable>}
            {playedOpen && played.map((entry, index) => {
              const track = byId.get(entry.globalTrackId);
              if (!track) return null;
              return <TrackRow key={entry.historyId} track={track} index={index} active={false} playing={false} onPress={() => replay(entry.historyId)}
                onMenu={(_, frame) => openMenu({ track, lifted: { frame, node: <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> }, actions: [
                  { label: "Play Again", icon: "skip", run: () => replay(entry.historyId) },
                  { label: "Remove from History", icon: "remove", destructive: true, removes: true, run: () => forget(entry.historyId) },
                ] })} />;
            })}
            <Text style={styles.section}>Now Playing</Text>
            {now
              ? <TrackRow track={now} index={-1} active playing={playing} onPress={toggle} menuSpace />
              : <Text style={styles.empty}>Nothing playing</Text>}
            <Text style={styles.section}>Up Next{upcoming.length ? `  ·  ${upcoming.length}` : ""}</Text>
          </View>}
          ListEmptyComponent={<Text style={styles.empty}>Nothing up next</Text>}
          renderItem={renderItem}
        />
        </EdgeFade>
        <ListScrollbar scroll={scroll} list={list as never} content={content} viewport={viewport} top={TOP_FADE} bottom={foot} />
        {reorder.overlay}
      </View>}</WhenSettled>}
    </Sheet>
  );
}

/** One song in the queue, redrawn only when something about it changes. */
const QueueRow = memo(function QueueRow({ track, index, reorder, onPress, onMenu, swipes }: {
  track?: Track; index: number; reorder: RowReorder;
  onPress: (index: number) => void; onMenu: (index: number, frame: Frame) => void;
  swipes: (index: number) => Swipes;
}) {
  return <ReorderRow index={index} reorder={reorder} onHold={onMenu}>
    {track
      ? <TrackRow track={track} index={index} active={false} playing={false} onPress={onPress} onMenu={onMenu} swipes={() => swipes(index)} />
      : <Text style={[styles.empty, styles.unavailable]}>Unavailable song</Text>}
  </ReorderRow>;
});

const FADE = 72;
const TOP_FADE = 18;
// MaskedView 0.3.2's constructor intersection loses React component props with TypeScript 6.
const FadeMask = MaskedView as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;
/** Android's sheet is solid `glass.solid`, so there rows can fade into exactly that colour. */
const SOLID_CLEAR = "rgba(20, 20, 20, 0)";

/**
 * Rows melt away at the list's edges instead of being cut off: under the heading, and at the
 * sheet's foot. The foot's fade rides down with the content over the last stretch, so by the time
 * the last song arrives it has gone and nothing covers it. iOS fades the rows themselves (a mask),
 * so they dissolve into whatever the frosted sheet shows; Android's sheet is solid, so a gradient
 * of its exact colour over the rows looks the same and costs far less.
 */
function EdgeFade({ scroll, range, children }: { scroll: Animated.Value; range: number; children: ReactNode }) {
  // From covering the last FADE points to sliding off below them as the end comes into view.
  const translateY = scroll.interpolate({ inputRange: [Math.max(0, range) - FADE, Math.max(0, range)], outputRange: [-FADE, 0], extrapolate: "clamp" });
  if (Platform.OS === "ios") {
    return (
      <FadeMask style={styles.list} maskElement={<View style={StyleSheet.absoluteFill}>
        <LinearGradient colors={["transparent", "black"]} style={styles.topFade} />
        <View style={styles.maskBody} />
        <Animated.View style={[styles.footFade, { transform: [{ translateY }] }]}>
          <View style={[styles.maskSolid, styles.maskOpaque]} />
          <LinearGradient colors={["black", "transparent"]} style={styles.maskSolid} />
        </Animated.View>
      </View>}>
        {children}
      </FadeMask>
    );
  }
  return (
    <View style={styles.list}>
      {children}
      <LinearGradient pointerEvents="none" colors={[glass.solid, SOLID_CLEAR]} style={styles.topFade} />
      <Animated.View pointerEvents="none" style={[styles.footFade, { transform: [{ translateY }] }]}>
        <View style={styles.maskSolid} />
        <LinearGradient colors={[SOLID_CLEAR, glass.solid]} style={styles.maskSolid} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: 8, paddingTop: 2, paddingBottom: 8 },
  headingText: { flex: 1, gap: 2 },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: 32, fontWeight: "500" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption },
  clear: { minHeight: 36, justifyContent: "center", paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  clearLabel: { color: colors.secondary, fontFamily: fonts.sans, fontWeight: "600", fontSize: textSize.detail },
  list: { flex: 1, overflow: "hidden" },
  topFade: { position: "absolute", left: 0, right: 0, top: 0, height: TOP_FADE },
  // The mask's opaque middle, from under the top fade to where the foot's fade can reach.
  maskBody: { position: "absolute", left: 0, right: 0, top: TOP_FADE, bottom: FADE, backgroundColor: "black" },
  // Solid then fading, twice the fade tall, hanging below the bottom edge; it slides up to fade.
  footFade: { position: "absolute", left: 0, right: 0, bottom: -FADE, height: FADE * 2 },
  maskSolid: { height: FADE },
  maskOpaque: { backgroundColor: "black" },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, paddingHorizontal: 8, paddingVertical: 6 },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingVertical: 24, paddingHorizontal: 8 },
  unavailable: { height: ROW_HEIGHT, paddingVertical: 0, lineHeight: ROW_HEIGHT },
  // .queueSectionTitle in desktop/src/components/Queue.css.
  section: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600", letterSpacing: 0.7, textTransform: "uppercase", paddingHorizontal: 8, paddingTop: 18, paddingBottom: 6 },
});
