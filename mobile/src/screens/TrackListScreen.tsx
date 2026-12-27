import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Animated, FlatList, Platform, RefreshControl, StyleSheet, Text, View, useAnimatedValue, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import type { Track } from "../../../desktop/src/types/music";
import { changeQueue, command, currentTrack, offlineActive, sessionView, thumbnailArtwork, type QueueItem } from "../client";
import { isStreaming } from "../downloads";
import { addToLibrary, inLibrary } from "../library";
import { openPlaylistPicker } from "../Sheets";
import { Icon } from "../Icons";
import { CompactBar, DockBar, PageHeader, FrontPageScroll, useNavigation, useNowPlaying, useRun } from "../navigation";
import { enqueueEntries, playEntries, playlistEntries, shuffledEntries } from "../queueModel";
import { serviceAllowed, servicePreferences, subscribeServicePreferences } from "../servicePreferences";
import { openMenu, type MenuAction } from "../shell/ContextMenu";
import { colors, fonts, haptic, radius, space, textSize } from "../theme";
import { Touchable, type Frame } from "../Touchable";
import { ROW_HEIGHT, TrackRow } from "../TrackRow";
import { ListScrollbar } from "../ListScrollbar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { boundRows } from "../TrackBrowser";
import { useTrackMenus, type RemoveAction } from "../TrackMenus";
import { movedMany, rowKeys, useLivePlaces, useOptimisticOrder, useReorder } from "../reorder";
import { useSettled } from "../shell/chrome";
import { CardArt } from "./Cards";
import { SongRow } from "./SongRow";
import { DOCK_FIELD_ROOM, DockField, pillTucks } from "../shell/DockField";
import { filterTerms, trackMatches } from "../../../desktop/src/utils/trackFilter";
import { packageIndex } from "../../../desktop/src/utils/playlistPackages";

const AnimatedFlatList = Animated.createAnimatedComponent(FlatList<Track>);

function duration(tracks: Track[]) {
  const minutes = Math.round(tracks.reduce((sum, track) => sum + track.durationSeconds, 0) / 60);
  if (minutes <= 0) return "";
  return `  ·  ${minutes >= 60 ? `${Math.floor(minutes / 60)} hr ` : ""}${minutes % 60} min`;
}

/** A cover, or desktop's four-cover mosaic for playlists. */
export function CollectionArt({ tracks, image, round = false, size = 200 }: { tracks?: Track[]; image?: string | null; round?: boolean; size?: number }) {
  const covers = useMemo(() => image !== undefined ? [] : [...new Set((tracks ?? []).map(track => thumbnailArtwork(track)).filter(Boolean))].slice(0, 4) as string[], [tracks, image]);
  return <CardArt image={image ?? (covers.length < 4 ? covers[0] ?? null : null)} images={covers} size={size} round={round} />;
}

/**
 * Desktop's track collection page (TrackCollectionView) for a phone: the cover above the
 * title, Play, Shuffle and the collection's ⋯ menu, then its songs. Pull down and the cover
 * swells; scroll and the title settles into the bar at the top.
 */
const noop = () => {};
/** The songs that show under a cover and its buttons as the page slides in. */
const FIRST_ROWS = 5;
const trackId = (track: Track) => track.globalId;

export function TrackListScreen({ title, subtitle, art, tracks, albumLayout, deferRows = false, source, packages, loading = false, error, onRefresh, remove, collectionActions, empty, header, footer, onReorder, reveal }: {
  title: string;
  subtitle?: string;
  art: ReactNode;
  tracks: Track[];
  /** A tall header already fills the viewport during navigation. */
  deferRows?: boolean;
  albumLayout?: (track: Track) => string | null;
  source: { kind: "library" | "playlist" | "search"; id: string };
  /** Bound songs play and shuffle together. */
  packages?: string[][];
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  remove?: RemoveAction;
  collectionActions?: MenuAction[];
  empty?: string;
  /** Extra content under the buttons, like an artist's albums. */
  header?: ReactNode;
  /** Below the songs, such as an album's description. */
  footer?: ReactNode;
  /** Hold and drag songs to reorder them; gets the songs' new order. */
  onReorder?: (ids: string[]) => Promise<unknown>;
  /** A song to scroll to and highlight once the songs are in (desktop's revealTrack). */
  reveal?: string;
}) {
  const { bottomInset: dockInset } = useNavigation();
  const bottomInset = dockInset + DOCK_FIELD_ROOM;
  const { trackId: nowId, playing } = useNowPlaying();
  const run = useRun();
  const enabled = useSyncExternalStore(subscribeServicePreferences, servicePreferences);
  const [refreshing, setRefreshing] = useState(false);
  const scroll = useAnimatedValue(0);
  const visible = useMemo(() => tracks.filter(track => serviceAllowed(track.provider, enabled)), [tracks, enabled]);
  // A drop shows at once and holds until the saved order matches it, so a stale refresh in between never shows.
  const [kept, setDropped] = useOptimisticOrder(visible, trackId);
  // Desktop's page filter: every word must start a word of the song's details.
  const [query, setQuery] = useState("");
  const terms = useMemo(() => filterTerms(query), [query]);
  const shown = useMemo(() => terms.length ? kept.filter(track => trackMatches(track, terms)) : kept, [kept, terms]);
  const filtering = terms.length > 0;
  const keys = useMemo(() => rowKeys(shown.map(trackId)), [shown]);
  // Rows take their place from here, so a drop's rows never jump (see `useLivePlaces`).
  const placeOf = useLivePlaces(keys);
  const entries = useMemo<QueueItem[]>(() => packages
    ? playlistEntries({ id: source.id, name: title, trackIds: shown.map(track => track.globalId), packages }, shown)
    : shown.map((track, index) => ({ globalTrackId: track.globalId, source: { kind: source.kind, id: source.id, entryId: index + 1 } })),
  [shown, packages, source.kind, source.id, title]);
  const bound = useMemo(() => boundRows(packages ? { playlist: { id: source.id, name: title, trackIds: shown.map(track => track.globalId), packages }, tracks: shown } : null), [packages, shown, source.id, title]);
  // The bindings this list shows; a song missing from it can't hold one open.
  const packs = useMemo(() => {
    const ids = new Set(shown.map(trackId));
    return (packages ?? []).map(pack => pack.filter(id => ids.has(id))).filter(pack => pack.length >= 2);
  }, [packages, shown]);
  const packed = useMemo(() => packageIndex(packs), [packs]);
  /** The first and last row a bound song (not its binding's first) may move among. */
  const boundWithin = (index: number): [number, number] | undefined => {
    const pack = packed.get(shown[index]?.globalId ?? "");
    if (!pack || pack[0] === shown[index].globalId) return undefined;
    const first = index - pack.indexOf(shown[index].globalId);
    return [first, first + pack.length - 1];
  };
  const { openSong, swipes: songSwipes } = useTrackMenus(remove);
  /** Desktop's collection menu: the songs shown, all at once. Adding to an empty queue starts it. */
  const wholeActions = (): MenuAction[] => {
    if (!shown.length) return [];
    const queueEmpty = !sessionView()?.queue.current;
    const enqueue = (next: boolean, order: QueueItem[]) => run(() => changeQueue(queue => enqueueEntries(queue, order, shown, next), queueEmpty), next ? "Playing next" : "Added to queue");
    // Desktop's Shuffle and… submenu, as a second menu. Play and Shuffle above replace the queue;
    // these keep the song playing.
    const shuffleInto = () => {
      // Shuffled once, so a conflict retry keeps the same order.
      const order = shuffledEntries(entries);
      openMenu({ title: "Shuffle Into Queue", subtitle: title, actions: [
        { label: "Play Next", icon: "playNext", run: () => enqueue(true, order) },
        { label: "Add to Queue", icon: "addToQueue", run: () => enqueue(false, order) },
      ] });
    };
    const unsaved = offlineActive() || source.kind === "library" ? [] : shown.filter(track => isStreaming(track.globalId) && !inLibrary(track.globalId));
    return [
      { label: "Play Next", icon: "playNext", run: () => enqueue(true, entries) },
      { label: "Add to Queue", icon: "addToQueue", run: () => enqueue(false, entries) },
      ...(unsaved.length ? [{ label: "Add to Library", short: "Library", icon: "add" as const, run: () => run(() => addToLibrary(unsaved), "Added to library", false) }] : []),
      ...(!offlineActive() ? [{ label: "Add to Playlist", short: unsaved.length ? "Playlist" : undefined, icon: "playlistAdd" as const, run: () => openPlaylistPicker(shown) }] : []),
      { label: "Shuffle Into Queue", icon: "shuffle", section: true, run: shuffleInto },
    ];
  };
  const list = useRef<FlatList<Track>>(null);
  // Rows are one height, so the list's whole length is known before they're drawn.
  const [frame, setFrame] = useState({ header: 0, footer: 0, viewport: 0 });
  /** How far the list scrolls when it leaves the filter's pill no room at its end. */
  const end = frame.header + shown.length * ROW_HEIGHT + (footer && !filtering ? frame.footer : 0) + dockInset + space.sm - frame.viewport;
  const tucks = !filtering && frame.viewport > 0 && pillTucks(end);
  const foot = tucks ? dockInset + space.sm : bottomInset + 16;
  const insets = useSafeAreaInsets();
  const settled = useSettled();
  // The page slides in with the songs that show already on it, and the rest come once it has stopped:
  // rows added mid-slide stalled it. A page opened at a song needs them all, to scroll there unseen.
  const rowsIn = settled || !deferRows;
  const rows = useMemo(() => settled || (reveal && !deferRows) ? shown : deferRows ? [] : shown.slice(0, FIRST_ROWS), [settled, reveal, deferRows, shown]);
  // Desktop's reveal: scrolled to once, and shaded until the list is touched.
  const [revealed, setRevealed] = useState(reveal);
  const scrolledTo = useRef(false);
  useEffect(() => {
    if (!revealed || scrolledTo.current || !rowsIn || !frame.viewport || !frame.header) return;
    const index = shown.findIndex(track => track.globalId === revealed);
    if (index < 0) return;
    scrolledTo.current = true;
    // Rows are one height, so the offset is known before the row is drawn.
    list.current?.scrollToOffset({ offset: Math.max(0, frame.header + ROW_HEIGHT * index - (frame.viewport - ROW_HEIGHT) / 2), animated: false });
  }, [revealed, rowsIn, shown, frame]);
  // Filtering puts the matches at the top of the page, in place of the cover; so does going back to all of them.
  const wasFiltering = useRef(filtering);
  useLayoutEffect(() => {
    if (wasFiltering.current === filtering) return;
    wasFiltering.current = filtering;
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }, [filtering]);
  const reorder = useReorder({
    data: shown,
    list: list as never,
    count: shown.length,
    // Desktop's binding rules (TrackList's reorderRules): a binding's first song carries the binding,
    // which lands before or after another rather than inside it; any other bound song moves only
    // within its own, alone.
    span: index => {
      const pack = packed.get(shown[index]?.globalId ?? "");
      return pack?.[0] === shown[index].globalId && pack.every((id, at) => shown[index + at]?.globalId === id) ? pack.length : 1;
    },
    within: boundWithin,
    // A tapped song comes with its whole binding.
    pickable: (carried, index) => {
      if (boundWithin(carried)) return [];
      const pack = packed.get(shown[index]?.globalId ?? "");
      if (!pack) return [index];
      const first = index - pack.indexOf(shown[index].globalId);
      return pack.every((id, at) => shown[first + at]?.globalId === id) ? pack.map((_, at) => first + at) : [];
    },
    resolve: (from, to, picked) => {
      if (!packs.length || boundWithin(from)) return to;
      const taken = new Set([from, ...picked]);
      const id = shown.filter((_, index) => !taken.has(index))[to]?.globalId;
      const pack = id ? packed.get(id) : undefined;
      if (!pack || pack[0] === id) return to;
      // Inside another binding: its nearer end.
      const along = pack.indexOf(id);
      return along <= pack.length / 2 ? to - along : to - along + pack.length;
    },
    chrome: { top: insets.top + 48, bottom: bottomInset },
    onMove: (from, to, picked) => {
      const before = shown.map(trackId);
      const ids = movedMany(before, from, picked, to);
      if (ids.every((id, at) => id === before[at])) return false;
      setDropped(ids);
      run(() => onReorder!(ids).catch(error => { setDropped(current => current === ids ? null : current); throw error; }), undefined, false);
    },
    renderLifted: index => shown[index] ? <TrackRow track={shown[index]} index={index} active={nowId === shown[index].globalId} playing={playing} albumByline={albumLayout?.(shown[index])} onPress={noop} onMenu={noop} /> : null,
  });

  // What a row needs of the reorder never changes, so rows can skip redrawing.
  const { from, to, controller, ripple, carry, scrollsWith } = reorder;
  const rowReorder = useMemo(() => ({ from, to, controller, ripple, carry, scrollsWith }), [from, to, controller, ripple, carry, scrollsWith]);
  // Rows keep stable handlers, so a session update only redraws the rows whose state changed.
  // Every list lifts and sets rows down the same way; only a reorderable one lets them be dragged.
  const reorderable = !!onReorder && !filtering;
  const latest = useRef({ entries, shown });
  useLayoutEffect(() => { latest.current = { entries, shown }; });
  const onPress = useCallback((index: number) => {
    const { entries, shown } = latest.current;
    const view = sessionView();
    run(() => currentTrack(view)?.globalId === shown[index]?.globalId ? command(view?.playing ? "pause" : "play") : changeQueue(queue => playEntries(queue, entries.slice(index), shown), true));
  }, [run]);
  const onMenu = useCallback((index: number, frame: Frame) => {
    const { entries, shown } = latest.current;
    const view = sessionView();
    const track = shown[index];
    if (!track) return;
    // The lifted copy matches the row exactly, so it can stand in for it without a visible change.
    const row = <TrackRow track={track} index={index} active={currentTrack(view)?.globalId === track.globalId} playing={!!view?.playing} albumByline={albumLayout?.(track)} onPress={noop} onMenu={noop} />;
    openSong(index, entries, shown, { frame, node: row });
  }, [openSong, albumLayout]);
  const swipes = useCallback((index: number) => songSwipes(index, latest.current.entries, latest.current.shown), [songSwipes]);
  // Stable (with `strictMode` below), so the page re-rendering redraws no rows that didn't change.
  const renderItem = useCallback(({ item, index }: { item: Track; index: number }) => {
    const active = nowId === item.globalId;
    const place = placeOf(keys[index], index);
    return <SongRow albumByline={albumLayout?.(item)} track={item} index={place.index} held={place.held} active={active} playing={active && playing} revealed={item.globalId === revealed} bound={bound.get(item.globalId)?.place} bind={bound.get(item.globalId)?.bind}
      reorder={rowReorder} drag={reorderable} onPress={onPress} onMenu={onMenu} swipes={swipes} />;
  }, [nowId, playing, revealed, bound, albumLayout, rowReorder, reorderable, onPress, onMenu, swipes, keys, placeOf]);

  const play = (shuffle: boolean) => {
    // Shuffled once, so a conflict retry keeps the same order.
    const order = shuffle ? shuffledEntries(entries) : entries;
    run(() => changeQueue(queue => playEntries(queue, order, shown), true));
  };
  const listHeader = (
    <View onLayout={event => { const header = event.nativeEvent.layout.height; reorder.onRowsLayout(header); setFrame(current => ({ ...current, header })); }}>
      <PageHeader scroll={scroll} large={false} />
      {!filtering && <View style={styles.hero}>
        {/* Pulled past the top, the cover swells from its bottom edge. */}
        <Animated.View style={{ transformOrigin: "center bottom", transform: [{ scale: scroll.interpolate({ inputRange: [-240, 0], outputRange: [1.35, 1], extrapolateRight: "clamp" }) }] }}>{art}</Animated.View>
        <Text accessibilityRole="header" style={styles.title} numberOfLines={3} adjustsFontSizeToFit minimumFontScale={0.6}>{title}</Text>
        {subtitle && <Text style={styles.subtitle} numberOfLines={2}>{subtitle}</Text>}
        <Text style={styles.summary}>{loading && !shown.length ? " " : <>{shown.length} {shown.length === 1 ? "song" : "songs"}{duration(shown)}</>}</Text>
      </View>}
      <View style={styles.actions}>
        <Touchable accessibilityRole="button" accessibilityLabel={`Play ${title}`} disabled={!shown.length} haptic="firm" scale={0.93} onPress={() => play(false)} style={styles.play}>
          <Icon name="play" size={14} color={colors.base} /><Text style={styles.playLabel}>Play</Text>
        </Touchable>
        <Touchable accessibilityRole="button" accessibilityLabel={`Shuffle ${title}`} disabled={!shown.length} haptic="firm" scale={0.93} onPress={() => play(true)} style={styles.shuffle}>
          <Icon name="shuffle" size={18} /><Text style={styles.shuffleLabel}>Shuffle</Text>
        </Touchable>
        {!!(collectionActions?.length || shown.length) && <Touchable accessibilityRole="button" accessibilityLabel={`Options for ${title}`} haptic="select" scale={0.85}
          onPress={() => openMenu({ title, subtitle, actions: [...wholeActions(), ...(collectionActions ?? [])] })} style={styles.more}>
          {/* Drawn, not the menu.svg icon: iOS redraws that tiny and stretched once the button has been pressed. */}
          <View style={styles.dots}>{[0, 1, 2].map(dot => <View key={dot} style={styles.dot} />)}</View>
        </Touchable>}
      </View>
      {!filtering && header}
      {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {loading && !shown.length && <ActivityIndicator color={colors.muted} style={styles.loading} />}
    </View>
  );

  return (
    <GestureDetector gesture={reorder.scroller}>
    <View style={styles.screen} {...reorder.containerProps} onTouchStart={revealed ? () => { if (scrolledTo.current) setRevealed(undefined); } : undefined} onLayout={event => { reorder.containerProps.onLayout(event); const viewport = event.nativeEvent.layout.height; setFrame(current => ({ ...current, viewport })); }}>
      <FrontPageScroll
        as={AnimatedFlatList}
        list={list}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], {
          useNativeDriver: true,
          listener: (event: NativeSyntheticEvent<NativeScrollEvent>) => reorder.listProps.onScroll(event),
        })}
        data={rows}
        keyExtractor={(_, index) => keys[index]}
        contentContainerStyle={[styles.content, { paddingBottom: foot }]}
        showsVerticalScrollIndicator={false}
        getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: frame.header + ROW_HEIGHT * index, index })}
        extraData={`${nowId}:${playing}:${revealed}`}
        initialNumToRender={FIRST_ROWS}
        // Small batches every frame rather than a screenful at once: each row sets up its gestures
        // and animated styles on the UI thread as it mounts, and 16 at a time dropped a frame or two
        // every ~120 ms of a fling. Six a frame still outruns a scrub (8 every 50 ms didn't).
        maxToRenderPerBatch={6}
        updateCellsBatchingPeriod={16}
        // A screenful while the page slides in, then a few ahead: building many rows at once stalls touches.
        windowSize={settled ? 9 : 1}
        removeClippedSubviews={Platform.OS === "android"}
        refreshControl={onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={() => { haptic.tap(); setRefreshing(true); Promise.resolve(onRefresh()).finally(() => setRefreshing(false)); }} tintColor={colors.text} colors={[colors.text]} progressBackgroundColor={colors.raised} /> : undefined}
        ListHeaderComponent={listHeader}
        ListFooterComponent={footer && !filtering ? <View onLayout={event => { const height = event.nativeEvent.layout.height; setFrame(current => ({ ...current, footer: height })); }}>{footer}</View> : undefined}
        ListEmptyComponent={!rowsIn ? undefined : filtering && kept.length ? <Text style={styles.empty}>No songs match “{query.trim()}”.</Text> : !loading && !error && empty ? <Text style={styles.empty}>{empty}</Text> : undefined}
        renderItem={renderItem}
        strictMode
      />
      <ListScrollbar scroll={scroll} list={list} content={frame.header + shown.length * ROW_HEIGHT + (footer && !filtering ? frame.footer : 0) + foot} viewport={frame.viewport} top={insets.top + 48} bottom={bottomInset} />
      {reorder.overlay}
      <CompactBar title={title} scroll={scroll} threshold={filtering ? 20 : 300} titled={filtering} />
      {kept.length > 0 && <DockBar><DockField pill="Filter" value={query} onChangeText={setQuery} placeholder={`Filter ${kept.length} ${kept.length === 1 ? "song" : "songs"}`} accessibilityLabel="Filter songs on this page" rest={dockInset} tuck={tucks ? { scroll, end } : undefined} /></DockBar>}
    </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  content: { paddingHorizontal: 12 },
  hero: { alignItems: "center", gap: space.sm, paddingHorizontal: 12, paddingBottom: 20 },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: 34, lineHeight: 40, fontWeight: "500", textAlign: "center", marginTop: 14 },
  subtitle: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.small, textAlign: "center" },
  summary: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption },
  actions: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, marginBottom: 10 },
  play: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: colors.text, borderRadius: radius.pill, height: 48 },
  shuffle: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, borderColor: "rgba(255, 255, 255, 0.35)", borderWidth: 1, borderRadius: radius.pill, height: 48 },
  // Outlined as Shuffle beside it, so the two read as one set.
  dots: { flexDirection: "row", gap: 3 },
  dot: { width: 4, height: 4, borderRadius: 2, backgroundColor: colors.text },
  more: { width: 48, height: 48, borderRadius: 24, borderWidth: 1, borderColor: "rgba(255, 255, 255, 0.35)", alignItems: "center", justifyContent: "center" },
  playLabel: { color: colors.base, fontFamily: fonts.sans, fontWeight: "600", fontSize: textSize.row },
  shuffleLabel: { color: colors.text, fontFamily: fonts.sans, fontWeight: "600", fontSize: textSize.row },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, paddingHorizontal: 8, paddingVertical: 6 },
  loading: { paddingVertical: 32 },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingVertical: 24, paddingHorizontal: 8, textAlign: "center" },
});
