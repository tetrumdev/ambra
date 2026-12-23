import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { Animated, type FlatList, Platform, StyleSheet, Text, View, useAnimatedValue, useWindowDimensions, type ViewProps } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { ListScrollbar } from "./ListScrollbar";
import { WhenSettled } from "./shell/chrome";
import { changeQueue, command, currentTrack, type PlaylistContents, type QueueItem, type SessionView, type Track } from "./client";
import { editUpcoming, playEntries, removeHistory, removeUpcoming, replayHistory } from "./queueModel";
import { useLibrary } from "./library";
import Reanimated, { useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";
import { openMenu } from "./shell/ContextMenu";
import { useRun, type Route } from "./navigation";
import { editActions, playbackActions } from "./TrackMenus";
import { Sheet, SheetFlatList } from "./Sheet";
import { colors, fonts, glass, haptic, radius, space, springs, textSize } from "./theme";
import { Touchable, type Frame, type RowLeave } from "./Touchable";
import { SLIM_TAB_BAR_HEIGHT, TabBar } from "./shell/TabBar";
import { LeavingRows, TrackRow, ROW_HEIGHT, rowAt, type Bound, type LivePlace, type RowIndex } from "./TrackRow";
import { ReorderRow, arrivedNow, followKeys, movedMany, rowKeys, useLivePlaces, useReorder, type RowReorder } from "./reorder";
import type { Swipes } from "./shell/SwipeRow";
import { DOCK_FIELD_GAP, DOCK_FIELD_ROOM, DockField } from "./shell/DockField";
import { useKeyboardHeight, useKeyboardShown } from "./shell/keyboard";
import { filterTerms, trackMatches } from "../../desktop/src/utils/trackFilter";

/** For the lifted copies of rows: they look like the rows, ⋯ included, but do nothing. */
const noop = () => {};

export { TrackRow };
const message = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

/**
 * Where each song sits in the songs bound with it, and which binding (named by its first song);
 * a package with one playable song isn't shown.
 */
export function boundRows(contents: Pick<PlaylistContents, "playlist" | "tracks"> | null) {
  const rows = new Map<string, { place: Bound; bind: string }>();
  const playable = new Set(contents?.tracks.map(track => track.globalId));
  for (const pack of contents?.playlist.packages ?? []) {
    const shown = pack.filter(id => playable.has(id));
    if (shown.length < 2) continue;
    shown.forEach((id, at) => rows.set(id, { place: at === 0 ? "first" : at === shown.length - 1 ? "last" : "middle", bind: shown[0] }));
  }
  return rows;
}

/**
 * The shared queue, laid out like desktop's: what's playing, then what's next. Swipe a song
 * right to play it next, left to remove it; hold and drag to move it.
 */
type PlayedEntry = { key: string; track: Track; historyId?: string };

export function QueueSheet({ view, onClose, push, origin }: { view: SessionView | null; onClose: () => void; /** Opens a page from a song's menu (Go to Album…). */ push: (route: Route) => void; /** Where it ripples out from (see Sheet). */ origin?: { x: number; y: number } }) {
  const run = useRun();
  const [error, setError] = useState<string | null>(null);
  const now = currentTrack(view);
  const playing = !!view?.playing;
  // A changed queue arrives as new copies of every song: the unchanged ones keep the copies their
  // rows already have, so a reorder or a skip redraws only the rows that changed, not the whole list.
  const tracks = view?.queue.tracks;
  const [interned, setInterned] = useState(() => ({ tracks, byId: new Map(tracks?.map(track => [track.globalId, track])) }));
  let byId = interned.byId;
  if (interned.tracks !== tracks) {
    byId = new Map(tracks?.map(track => {
      const known = interned.byId.get(track.globalId);
      return [track.globalId, known && JSON.stringify(known) === JSON.stringify(track) ? known : track];
    }));
    setInterned({ tracks, byId });
  }
  const upcoming = useMemo(() => view?.queue.upcoming ?? [], [view?.queue.upcoming]);
  /**
   * Rows taken out of the queue, so no other copy of the song inherits their row. Filled before
   * the queue changes (not as state), so the render that drops the song already knows.
   */
  const [gone] = useState(() => new Set<string>());
  // Each song keeps its row as others come and go, so rows move rather than swap what they show.
  const [keyed, setKeyed] = useState(() => ({ upcoming, keys: rowKeys(upcoming.map(item => item.globalTrackId)) }));
  let keys = keyed.keys;
  if (keyed.upcoming !== upcoming) {
    keys = followKeys(keyed.upcoming.map(item => item.globalTrackId), keyed.keys, upcoming.map(item => item.globalTrackId), gone);
    setKeyed({ upcoming, keys });
  }
  // Each row's place, by key, kept current rather than as a prop: a skip moves every row up one,
  // which would otherwise redraw them all.
  const placeOf = useLivePlaces(keys);
  // The song that just started was up next: it rises from its row into Now Playing, and the rest move up after it.
  const nowId = now?.globalId ?? null;
  const [playingNow, setPlayingNow] = useState({ id: nowId, upcoming, steps: 0 });
  if (playingNow.id !== nowId || playingNow.upcoming !== upcoming) {
    const steps = playingNow.id !== nowId ? playingNow.upcoming.findIndex(entry => entry.globalTrackId === nowId) + 1 : playingNow.steps;
    setPlayingNow({ id: nowId, upcoming, steps });
  }
  const settle = useSharedValue(0);
  const moving = useRef<{ key: string; from: number } | null>(null);
  const movedRow = useSharedValue({ from: -1, to: -1 });
  const moveLeft = useSharedValue(0);
  const shift = useMemo(() => ({ moved: movedRow, left: moveLeft }), [movedRow, moveLeft]);
  useLayoutEffect(() => {
    const move = moving.current;
    if (!move) return;
    const to = keys.indexOf(move.key);
    if (to === move.from) return;
    moving.current = null;
    if (to < 0) return;
    movedRow.set({ from: move.from, to });
    moveLeft.set(withSequence(withTiming(1, { duration: 0 }), withSpring(0, springs.settle)));
  }, [keys, movedRow, moveLeft]);
  const advancedTo = playingNow.steps > 0 ? nowId : null;
  const steps = playingNow.steps;
  // Now Playing's new song rises from where it sat in Up Next. A shared value rather than a layout
  // animation: entering and exiting views inside the list's header left the old song showing.
  const rise = useSharedValue(0);
  const riseFrom = useRef(40);
  useLayoutEffect(() => {
    if (!advancedTo) return;
    settle.set(withSequence(withTiming(ROW_HEIGHT * steps, { duration: 0 }), withSpring(0, springs.settle)));
    rise.set(withSequence(withTiming(ROW_HEIGHT * steps + riseFrom.current, { duration: 0 }), withSpring(0, springs.settle)));
  }, [advancedTo, steps, settle, rise]);
  const risen = useAnimatedStyle(() => ({ transform: [{ translateY: rise.get() }] }));
  const latest = useRef(view);
  const latestRows = useRef({ upcoming, keys, byId, frame: { header: 0, viewport: 0 } });

  /** Where the list is scrolled. */
  const offset = useRef(0);
  /** Songs skipped over by playing one further down, fading from where their rows were. */
  const [ghosts, setGhosts] = useState<{ key: string; track: Track; top: number }[]>([]);
  useEffect(() => {
    if (!ghosts.length) return;
    const timer = setTimeout(() => setGhosts([]), 400);
    return () => clearTimeout(timer);
  }, [ghosts]);
  /** Resolves to whether it worked, so a row taken away at once can come back if not. */
  const perform = useCallback((work: () => Promise<void>) => {
    setError(null);
    return work().then(() => true, reason => {
      haptic.error();
      setError(message(reason, "Couldn't update the queue."));
      return false;
    });
  }, []);
  /**
   * Acts on the row with `key`, wherever it has moved by now: a swipe or menu runs once its row has
   * animated away, and earlier removals or the queue moving on can have shifted it meanwhile.
   */
  const edit = useCallback((key: string, action: "play" | "next" | "remove") => {
    const { upcoming, keys } = latestRows.current;
    const index = keys.indexOf(key);
    // Already gone: nothing left to remove.
    if (index < 0) return Promise.resolve(action === "remove");
    if (action === "remove") {
      const id = upcoming[index].globalTrackId;
      const occurrence = upcoming.slice(0, index).filter(entry => entry.globalTrackId === id).length;
      gone.add(key);
      return perform(() => changeQueue(queue => removeUpcoming(queue, id, occurrence))).then(ok => {
        if (!ok) gone.delete(key);
        return ok;
      });
    }
    if (action === "play" && index > 0) {
      // The songs skipped over fade up and away where they were, rather than vanish.
      const { frame, byId } = latestRows.current;
      const top = frame.header - offset.current;
      setGhosts(upcoming.slice(0, index).flatMap((entry, at) => {
        const track = byId.get(entry.globalTrackId);
        const y = top + at * ROW_HEIGHT;
        return track && y > -ROW_HEIGHT && y < frame.viewport ? [{ key: keys[at], track, top: y }] : [];
      }));
    }
    // Moved to the top, it glides there as the songs above make way (see the effect below).
    if (action === "next" && index > 0) moving.current = { key, from: index };
    const expected = latest.current?.queueRevision ?? 0;
    return perform(() => changeQueue((queue, revision) => editUpcoming(queue, revision, expected, index, action), action === "play"));
  }, [perform, gone]);
  const onPress = useCallback((index: number) => edit(latestRows.current.keys[index], "play"), [edit]);
  // The song's own menu, as anywhere else (playback, then editing), with Remove taking it out of the queue.
  const onMore = useCallback((index: number, frame: Frame) => {
    const { upcoming, keys, byId } = latestRows.current;
    const track = byId.get(upcoming[index]?.globalTrackId ?? "");
    const key = keys[index];
    if (!track) return;
    const tracks = upcoming.map(item => byId.get(item.globalTrackId)) as unknown as Parameters<typeof playbackActions>[2];
    // A song already in the queue moves up rather than being queued again.
    const playback = playbackActions(index, upcoming, tracks, run, false).map(action => action.icon === "playNext" ? { ...action, run: () => edit(key, "next") } : action);
    const edits = editActions(track as unknown as Parameters<typeof editActions>[0], push, run, { label: "Remove from Queue", run: () => edit(key, "remove") });
    openMenu({ track, lifted: { frame, node: <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> }, actions: [
      ...playback,
      ...edits.map((action, at) => at === 0 ? { ...action, section: true } : action),
    ] });
  }, [edit, run, push]);
  const swipes = useCallback((index: number): Swipes => {
    const key = latestRows.current.keys[index];
    return {
      start: [{ icon: "playNext", label: "Play Next", tone: "primary", run: () => edit(key, "next") }],
      end: [{ icon: "remove", label: "Remove", tone: "remove", run: () => edit(key, "remove") }],
    };
  }, [edit]);
  // Played songs have a list of their own beside Up Next, built once the sheet is up, so switching only slides.
  const [tab, setTab] = useState<"next" | "played">("next");
  const { width } = useWindowDimensions();
  const pane = useSharedValue(0);
  const nextPane = useAnimatedStyle(() => ({ transform: [{ translateX: -pane.get() * width }] }));
  const playedPane = useAnimatedStyle(() => ({ transform: [{ translateX: (1 - pane.get()) * width }] }));
  const heading = useSharedValue(0);
  // The switch slides the panes itself, on the UI thread.
  const show = useCallback((slot: number) => setTab(slot === 1 ? "played" : "next"), []);
  const library = useLibrary();
  // The latest first: this queue's own plays, then older listening history. A song the queue played, or is playing, shows only there.
  const played = useMemo((): PlayedEntry[] => {
    const queued = (view?.queue.history ?? []).slice(-50);
    const inQueue = new Set([...queued.map(entry => entry.globalTrackId), now?.globalId]);
    const older = library.history.filter(entry => !inQueue.has(entry.track.globalId))
      .sort((a, b) => a.lastPlayedAt - b.lastPlayedAt).slice(-50)
      .map(entry => ({ key: `recent:${entry.track.globalId}`, track: entry.track }));
    return [...older, ...queued.flatMap(entry => {
      const track = byId.get(entry.globalTrackId);
      return track ? [{ key: entry.historyId, track, historyId: entry.historyId }] : [];
    })].reverse();
  }, [view?.queue.history, library.history, now?.globalId, byId]);
  const [query, setQuery] = useState("");
  const terms = useMemo(() => filterTerms(query), [query]);
  const filtering = terms.length > 0;
  const matching = useMemo((): SongEntry[] => !terms.length ? [] : upcoming.flatMap((item, index) => {
    const track = byId.get(item.globalTrackId);
    return track && trackMatches(track as never, terms) ? [{ key: keys[index], track }] : [];
  }), [terms, upcoming, keys, byId]);
  const playedShown = useMemo(() => terms.length ? played.filter(entry => trackMatches(entry.track as never, terms)) : played, [played, terms]);
  // By key: the queue can have moved on since the matches were drawn.
  const matchPress = useCallback((entry: SongEntry) => { void edit(entry.key, "play"); }, [edit]);
  const matchMenu = useCallback((entry: SongEntry, _index: number, frame: Frame) => onMore(latestRows.current.keys.indexOf(entry.key), frame), [onMore]);
  const matchSwipes = useCallback((entry: SongEntry) => swipes(latestRows.current.keys.indexOf(entry.key)), [swipes]);
  const toggle = useCallback(() => perform(() => command(latest.current?.playing ? "pause" : "play")), [perform]);
  /** The upcoming rows mounted now, so Clear can send off the ones in view. */
  const rows = useRef(new Map<RowIndex, RowLeave>()).current;
  const [clearing, setClearing] = useState(false);
  /**
   * The songs in view fly off one after another, top to bottom, the list held still meanwhile;
   * then the queue is cleared. If that fails, they come back.
   */
  const clear = () => {
    const first = Math.max(0, Math.floor((offset.current - header) / ROW_HEIGHT));
    const last = Math.ceil((offset.current + viewport - header) / ROW_HEIGHT);
    let done = (_ok: boolean) => {};
    const outcome = new Promise<boolean>(resolve => { done = resolve; });
    let longest = 0;
    for (const [at, leave] of rows) {
      const index = rowAt(at);
      // The last index is exclusive. Only visible rows need a flight or a haptic.
      if (index < first || index >= last) continue;
      const delay = (index - first) * 45;
      longest = Math.max(longest, delay);
      setTimeout(() => haptic.tick(), delay);
      leave(() => outcome, { fold: false, delay });
    }
    setClearing(true);
    setTimeout(() => {
      // Clears whatever is up next by then, even if the queue moved on during the animation.
      void perform(() => changeQueue(queue => ({ ...queue, upcoming: [] }))).then(ok => { done(ok); setClearing(false); });
    }, longest + 260);
  };
  const list = useRef<FlatList<unknown>>(null);
  const reorder = useReorder({
    data: upcoming,
    list,
    count: upcoming.length,
    // A second finger's tap picks up more songs, which land after the carried one.
    pickable: (_, index) => [index],
    onMove: (from, to, picked) => {
      const expected = latest.current?.queueRevision ?? 0;
      perform(() => changeQueue((queue, revision) => {
        if (revision !== expected) throw new Error("The queue changed on another device. Please try again.");
        return { ...queue, upcoming: movedMany(queue.upcoming, from, picked, to) };
      }));
    },
    renderLifted: index => {
      const track = byId.get(upcoming[index]?.globalTrackId ?? "");
      return track ? <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> : null;
    },
  });

  // What a row needs of the reorder never changes, so rows can skip redrawing.
  const { from, to, controller, ripple, carry, scrollsWith } = reorder;
  const rowReorder = useMemo(() => ({ from, to, controller, ripple, carry, settle, shift, scrollsWith }), [from, to, controller, ripple, carry, settle, shift, scrollsWith]);
  // Stable, so a session update (a position report, many a second) redraws no rows at all.
  const renderItem = useCallback(({ item, index }: { item: QueueItem; index: number }) => {
    const place = placeOf(keys[index], index);
    return <LeavingRows.Provider value={rows}><QueueRow track={byId.get(item.globalTrackId)} index={place.index} held={place.held} reorder={rowReorder} onPress={onPress} onMenu={onMore} swipes={swipes} enter={arrivedNow(keys[index] ?? "")} /></LeavingRows.Provider>;
  }, [rows, byId, rowReorder, onPress, onMore, swipes, keys, placeOf]);

  const scroll = useAnimatedValue(0);
  const [viewport, setViewport] = useState(0);
  const [header, setHeader] = useState(0);
  useLayoutEffect(() => { latest.current = view; latestRows.current = { upcoming, keys, byId, frame: { header, viewport } }; });
  // The rows start below the list's header.
  useLayoutEffect(() => { reorder.onRowsLayout(header); });
  const insets = useSafeAreaInsets();
  /** The sheet's foot under the list, which the list runs on into. */
  const foot = insets.bottom + space.md;
  /** The room the switch and filter float in over the lists' ends, so the last song scrolls clear of them. */
  /** While typing, the lists end above the keyboard, where the switch and filter have gone. */
  const typingRoom = Math.max(0, useKeyboardShown() - foot + 8);
  const clearance = foot + typingRoom + SLIM_TAB_BAR_HEIGHT + DOCK_FIELD_ROOM + space.md;
  // The switch and the filter over it ride up on the keyboard, sitting 8 over it, as the slim player does.
  const keyboardHeight = useKeyboardHeight();
  const rest = Math.max(insets.bottom, space.md);
  const riding = useAnimatedStyle(() => ({ transform: [{ translateY: -Math.max(0, keyboardHeight.get() - rest + 8) }] }));
  const content = header + upcoming.length * ROW_HEIGHT + clearance;
  return (
    <Sheet
      label="Queue"
      tall
      still
      origin={origin}
      onClose={onClose}
      grip={<View style={styles.heading}>
        <View style={styles.headingText}>
          <Text style={styles.title}>Queue</Text>
          <Text style={styles.subtitle} numberOfLines={1}>{view?.output?.deviceName ?? "No output selected"}</Text>
        </View>
        {/* Clear takes the whole list, not the matches showing. */}
        {filtering ? null : tab === "next"
          ? upcoming.length > 0 && <Touchable key="next" accessibilityRole="button" accessibilityLabel="Clear upcoming songs" haptic="warning" scale={0.9} disabled={clearing} onPress={clear} style={styles.clear}><Text style={styles.clearLabel}>Clear</Text></Touchable>
          : played.some(entry => entry.historyId) && <Touchable key="played" accessibilityRole="button" accessibilityLabel="Clear played songs" haptic="warning" scale={0.9}
            onPress={() => perform(() => changeQueue(queue => ({ ...queue, history: [] })))} style={styles.clear}><Text style={styles.clearLabel}>Clear</Text></Touchable>}
      </View>}
    >
      {() => <WhenSettled>{settled => <>
        {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
        <View style={[styles.list, styles.bleed, { marginBottom: -foot }]}>
        <Reanimated.View pointerEvents={tab === "next" ? "auto" : "none"} accessibilityElementsHidden={tab !== "next"} importantForAccessibility={tab === "next" ? "auto" : "no-hide-descendants"} style={[StyleSheet.absoluteFill, nextPane]}>
        <GestureDetector gesture={reorder.scroller}><View pointerEvents={filtering ? "none" : "auto"} accessibilityElementsHidden={filtering} importantForAccessibility={filtering ? "no-hide-descendants" : "auto"} style={[styles.list, filtering && styles.hidden]} {...reorder.containerProps}>
        <EdgeFade scroll={scroll} range={content - viewport} foot={fadeFoot(clearance)}>
        <SheetFlatList
          ref={list as never}
          front={tab === "next" && !filtering}
          scrollsToTop={false}
          {...reorder.listProps}
          onScroll={event => { reorder.listProps.onScroll(event); offset.current = event.nativeEvent.contentOffset.y; scroll.setValue(offset.current); }}
          scrollEnabled={reorder.listProps.scrollEnabled && !clearing}
          onLayout={event => setViewport(event.nativeEvent.layout.height)}
          showsVerticalScrollIndicator={false}
          // Runs on under the home indicator, so the last song can scroll clear of the fade.
          contentContainerStyle={{ paddingBottom: clearance, paddingHorizontal: space.lg }}
          style={styles.list}
          data={upcoming}
          initialNumToRender={3}
          maxToRenderPerBatch={settled ? 6 : 2}
          updateCellsBatchingPeriod={settled ? 50 : 24}
          // A screenful while the sheet rises, then a few ahead: building many rows at once stalls touches.
          windowSize={settled ? 9 : 1}
          // Every row is the same height, so the list knows its whole length before drawing it.
          getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: header + ROW_HEIGHT * index, index })}
          keyExtractor={(_, index) => keys[index]}
          extraData={byId}
          // Keeps each drawn row's cell from re-rendering with the sheet (as a drag moves).
          strictMode
          ListHeaderComponent={<View style={styles.listTop} onLayout={event => setHeader(event.nativeEvent.layout.height)}>
            <Text style={styles.section}>Now Playing</Text>
            {/* The new song rises from first in Up Next into place as the old one lifts away. */}
            <View>
              {now
                ? <Reanimated.View style={risen}>
                    <TrackRow track={now} index={-1} active playing={playing} onPress={toggle} />
                  </Reanimated.View>
                : <Text style={styles.empty}>Nothing playing</Text>}
            </View>
            <Text onLayout={event => { riseFrom.current = event.nativeEvent.layout.height; }} style={styles.section}>Up Next{upcoming.length ? `  ·  ${upcoming.length}` : ""}</Text>
          </View>}
          ListEmptyComponent={<Text style={styles.empty}>Nothing up next</Text>}
          renderItem={renderItem}
        />
        {ghosts.map(ghost => <GhostRow key={ghost.key} track={ghost.track} top={ghost.top} />)}
        </EdgeFade>
        <ListScrollbar scroll={scroll} list={list as never} content={content} viewport={viewport} top={TOP_FADE} bottom={clearance} />
        {reorder.overlay}
      </View></GestureDetector>
          {filtering && <View style={StyleSheet.absoluteFill}>
            <SongList entries={matching} front={tab === "next"} clearance={clearance} empty={`Nothing up next matches “${query.trim()}”.`} onPress={matchPress} onMenu={matchMenu} swipes={matchSwipes} />
          </View>}
        </Reanimated.View>
        <Reanimated.View pointerEvents={tab === "played" ? "auto" : "none"} accessibilityElementsHidden={tab !== "played"} importantForAccessibility={tab === "played" ? "auto" : "no-hide-descendants"} style={[StyleSheet.absoluteFill, playedPane]}>
          {(settled || tab === "played") && <PlayedList played={playedShown} empty={filtering ? `No played songs match “${query.trim()}”.` : "Songs you play show up here"} front={tab === "played"} clearance={clearance} perform={perform} push={push} idle={!view?.queue.current} />}
        </Reanimated.View>
        <Reanimated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, riding]}>
          {upcoming.length + played.length > 0 && <View pointerEvents="box-none" style={[styles.filter, { bottom: foot + SLIM_TAB_BAR_HEIGHT + DOCK_FIELD_GAP }]}>
            <DockField pill="Filter" value={query} onChangeText={setQuery} placeholder={tab === "next" ? "Filter up next" : "Filter played songs"} accessibilityLabel="Filter the queue" />
          </View>}
          <View style={[styles.switch, { bottom: foot }]}>
            <TabBar slim labels={QUEUE_TABS} index={tab === "played" ? 1 : 0} page={pane} heading={heading} onSelect={show} />
          </View>
        </Reanimated.View>
      </View>
      </>}</WhenSettled>}
    </Sheet>
  );
}

const QUEUE_TABS = ["Up Next", "Played"] as const;

/** A song from listening history, played on its own as anywhere else it's listed. */
const recentEntry = (track: Track): QueueItem => ({ globalTrackId: track.globalId, source: { kind: "search", id: "recent", entryId: 1 } });

/** What was played, the latest at the top. */
const PlayedList = memo(function PlayedList({ played, empty, front, clearance, perform, push, idle }: {
  played: PlayedEntry[]; empty: string; front: boolean; clearance: number;
  perform: (work: () => Promise<void>) => Promise<boolean>; push: (route: Route) => void;
  /** Nothing is playing. */
  idle: boolean;
}) {
  const run = useRun();
  const replay = useCallback((id: string) => perform(() => changeQueue(queue => replayHistory(queue, id), true)), [perform]);
  const press = useCallback(({ track, historyId }: PlayedEntry) => {
    void (historyId ? replay(historyId) : run(() => changeQueue(queue => playEntries(queue, [recentEntry(track)], [track]), true)));
  }, [replay, run]);
  const menu = useCallback(({ track, historyId }: PlayedEntry, index: number, frame: Frame) => openMenu({ track, lifted: { frame, node: <TrackRow track={track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> }, actions: historyId ? [
    { label: "Play Again", icon: "skip", run: () => replay(historyId) },
    { label: "Remove from History", icon: "remove", destructive: true, removes: true, run: () => perform(() => changeQueue(queue => removeHistory(queue, historyId))) },
  ] : [
    ...playbackActions(0, [recentEntry(track)], [track] as unknown as Parameters<typeof playbackActions>[2], run, idle),
    ...editActions(track as unknown as Parameters<typeof editActions>[0], push, run).map((action, at) => at === 0 ? { ...action, section: true } : action),
  ] }), [replay, perform, push, run, idle]);
  return <SongList entries={played} front={front} clearance={clearance} empty={empty} onPress={press} onMenu={menu} />;
});

type SongEntry = { key: string; track: Track };

/** The queue's songs in a fixed order: what was played, or what a filter matched. Only the rows near the screen are built. */
function SongList<Entry extends SongEntry>({ entries, front, clearance, empty, onPress, onMenu, swipes }: {
  entries: Entry[]; front: boolean; clearance: number; empty: string;
  onPress: (entry: Entry) => void; onMenu: (entry: Entry, index: number, frame: Frame) => void;
  swipes?: (entry: Entry) => Swipes;
}) {
  const list = useRef<FlatList<unknown>>(null);
  const scroll = useAnimatedValue(0);
  const [viewport, setViewport] = useState(0);
  // These can't be reordered, but a held one lifts and sets back down as one in Up Next does.
  const reorder = useReorder({
    list, data: entries, count: entries.length, onMove: () => false,
    renderLifted: index => entries[index] ? <TrackRow track={entries[index].track} index={index} active={false} playing={false} onPress={noop} onMenu={noop} /> : null,
  });
  const { from, to, controller, ripple } = reorder;
  const rows = useMemo(() => ({ from, to, controller, ripple }), [from, to, controller, ripple]);
  useLayoutEffect(() => { reorder.onRowsLayout(space.sm); });
  const renderItem = useCallback(({ item, index }: { item: Entry; index: number }) => {
    const menu = (_: number, frame: Frame) => onMenu(item, index, frame);
    return <ReorderRow index={index} reorder={rows} drag={false} onHold={menu}>
      <TrackRow track={item.track} index={index} active={false} playing={false} onPress={() => onPress(item)} onMenu={menu} swipes={swipes && (() => swipes(item))} />
    </ReorderRow>;
  }, [rows, onPress, onMenu, swipes]);
  const content = space.sm + entries.length * ROW_HEIGHT + clearance;
  return <View style={styles.list} {...reorder.containerProps}>
    <EdgeFade scroll={scroll} range={content - viewport} foot={fadeFoot(clearance)}>
      <SheetFlatList
        ref={list as never}
        front={front}
        scrollsToTop={false}
        {...reorder.listProps}
        onScroll={event => { reorder.listProps.onScroll(event); scroll.setValue(event.nativeEvent.contentOffset.y); }}
        onLayout={event => setViewport(event.nativeEvent.layout.height)}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingTop: space.sm, paddingBottom: clearance, paddingHorizontal: space.lg }}
        style={styles.list}
        data={entries}
        initialNumToRender={10}
        maxToRenderPerBatch={6}
        windowSize={5}
        getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: space.sm + ROW_HEIGHT * index, index })}
        keyExtractor={entry => entry.key}
        strictMode
        ListEmptyComponent={<Text style={styles.empty}>{empty}</Text>}
        renderItem={renderItem}
      />
    </EdgeFade>
    <ListScrollbar scroll={scroll} list={list as never} content={content} viewport={viewport} top={TOP_FADE} bottom={clearance} />
    {reorder.overlay}
  </View>;
}

/** A song skipped over, fading up and away from where its row was. */
function GhostRow({ track, top }: { track: Track; top: number }) {
  const gone = useSharedValue(0);
  useEffect(() => { gone.set(withTiming(1, { duration: 320 })); }, [gone]);
  const style = useAnimatedStyle(() => ({ opacity: 1 - gone.get(), transform: [{ translateY: -gone.get() * ROW_HEIGHT * 0.4 }, { scale: 1 - gone.get() * 0.04 }] }));
  return <Reanimated.View pointerEvents="none" style={[styles.ghost, { top }, style]}>
    <TrackRow track={track} index={-1} active={false} playing={false} onPress={noop} onMenu={noop} />
  </Reanimated.View>;
}

/** One song in the queue, redrawn only when something about it changes. */
const QueueRow = memo(function QueueRow({ track, index, held, reorder, onPress, onMenu, swipes, enter }: {
  track?: Track; index: LivePlace; held: number; reorder: RowReorder;
  onPress: (index: number) => void; onMenu: (index: number, frame: Frame) => void;
  swipes: (index: number) => Swipes;
  enter: boolean;
}) {
  return <ReorderRow index={index} held={held} reorder={reorder} onHold={onMenu}>
    {track
      ? <TrackRow track={track} index={index} active={false} playing={false} onPress={onPress} onMenu={onMenu} swipes={() => swipes(index.current)} enter={enter} />
      : <Text style={[styles.empty, styles.unavailable]}>Unavailable song</Text>}
  </ReorderRow>;
});

const FADE = 72;
/** Where rows end above the switch: they pass under the filter, but not under the switch. */
const fadeFoot = (clearance: number) => clearance - DOCK_FIELD_ROOM - space.md;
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
function EdgeFade({ scroll, range, foot, children }: { scroll: Animated.Value; range: number; /** The switch's room at the bottom, which the rows never show in. */ foot: number; children: ReactNode }) {
  // From covering the last FADE points to sliding off below them as the end comes into view.
  const translateY = scroll.interpolate({ inputRange: [Math.max(0, range) - FADE, Math.max(0, range)], outputRange: [-FADE, 0], extrapolate: "clamp" });
  if (Platform.OS === "ios") {
    return (
      <FadeMask style={styles.list} maskElement={<View style={[styles.faded, { bottom: foot }]}>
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
      <View pointerEvents="none" style={[styles.faded, { bottom: foot }]}>
        <Animated.View style={[styles.footFade, { transform: [{ translateY }] }]}>
          <View style={styles.maskSolid} />
          <LinearGradient colors={[SOLID_CLEAR, glass.solid]} style={styles.maskSolid} />
        </Animated.View>
      </View>
      <View pointerEvents="none" style={[styles.footSolid, { height: foot }]} />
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
  // Out past the sheet's side padding to the phone's edges, so a lifted row and its shadow have the
  // whole width; the rows keep the padding inside.
  bleed: { marginHorizontal: -space.lg },
  faded: { position: "absolute", left: 0, right: 0, top: 0, overflow: "hidden" },
  footSolid: { position: "absolute", left: 0, right: 0, bottom: 0, backgroundColor: glass.solid },
  topFade: { position: "absolute", left: 0, right: 0, top: 0, height: TOP_FADE },
  // The mask's opaque middle, from under the top fade to where the foot's fade can reach.
  maskBody: { position: "absolute", left: 0, right: 0, top: TOP_FADE, bottom: FADE, backgroundColor: "black" },
  // Solid then fading, twice the fade tall, hanging below the bottom edge; it slides up to fade.
  footFade: { position: "absolute", left: 0, right: 0, bottom: -FADE, height: FADE * 2 },
  maskSolid: { height: FADE },
  maskOpaque: { backgroundColor: "black" },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, paddingHorizontal: 8, paddingVertical: 6 },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingVertical: 24, paddingHorizontal: 8 },
  ghost: { position: "absolute", left: 0, right: 0 },
  unavailable: { height: ROW_HEIGHT, paddingVertical: 0, lineHeight: ROW_HEIGHT },
  // .queueSectionTitle in desktop/src/components/Queue.css.
  // Floats at the foot, in reach of a thumb.
  switch: { position: "absolute", alignSelf: "center", width: 248 },
  // Lined up with the slim player's field.
  filter: { position: "absolute", left: 8, right: 8, top: 0 },
  hidden: { opacity: 0 },
  // Clear of the top fade, so the first heading isn't dimmed at rest.
  listTop: { paddingTop: space.sm },
  section: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600", letterSpacing: 0.7, textTransform: "uppercase", paddingHorizontal: 8, paddingTop: 18, paddingBottom: 6 },
});
