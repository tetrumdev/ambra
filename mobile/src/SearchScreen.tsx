import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { AccessibilityInfo, ActivityIndicator, Animated, FlatList, Platform, StyleSheet, Text, TextInput, View, useAnimatedValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SearchSession, SearchSnapshot } from "../../desktop/src/utils/searchSession";
import { musicProviderName } from "../../desktop/src/utils/musicProviderName";
import { startSearch } from "./catalog";
import type { Track } from "../../desktop/src/types/music";
import { changeQueue, command, currentTrack, sessionView, type QueueItem } from "./client";
import { TrackRow } from "./TrackRow";
import { SongRow } from "./screens/SongRow";
import { playEntries } from "./queueModel";
import { CompactBar, DockBar, FrontPageScroll, PageHeader, useKeyboardWanted, useNavigation, useNowPlaying, useRun } from "./navigation";
import { useTrackMenus } from "./TrackMenus";
import { CardRow } from "./screens/Cards";
import { albumCard, artistCard } from "./screens/Pages";
import { providerCan } from "../../desktop/src/utils/providers";
import { useLibrary } from "./library";
import { useProviders } from "./providers";
import { serviceAllowed, servicePreferences, subscribeServicePreferences, type Service } from "./servicePreferences";
import { DOCK_FIELD_ROOM, DockField, DockPicker } from "./shell/DockField";
import { forgetSearch, loadSearchHistory, rememberSearch, useSearchHistory } from "./searchHistory";
import { Icon } from "./Icons";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { Touchable, type Frame } from "./Touchable";
import { ROW_HEIGHT, useReorder } from "./reorder";
import { colors, fonts, space, textSize } from "./theme";
import { GestureDetector } from "react-native-gesture-handler";
import { whenQuiet } from "./shell/scrolling";

/** Songs shown before the sections that follow them, when the query is after songs. */
const LEADING_SONGS = 5;
const AnimatedFlatList = Animated.createAnimatedComponent(FlatList<Track>);
const empty: SearchSnapshot = { results: [], artists: [], albums: [], candidates: [], order: ["tracks", "artists", "albums"], isSearching: false, hasMore: false, error: null, canRetry: false };

/**
 * One search across every service. The field floats over the slim player, with the service picker at
 * its end as on desktop; before anything is typed, the page lists recent searches. Songs swipe and
 * hold like everywhere else.
 */
const noop = () => {};

/**
 * Arriving at Search is arriving to type; leaving it puts the keyboard away. Its own component, so
 * the tab being chosen or settling doesn't re-render the whole results list mid-slide.
 */
function KeyboardFollower({ input, onLeave }: { input: { current: ComponentRef<typeof TextInput> | null }; onLeave(): void }) {
  const keyboard = useKeyboardWanted();
  const leave = useRef(onLeave);
  useLayoutEffect(() => { leave.current = onLeave; });
  useEffect(() => {
    if (!keyboard) return;
    void loadSearchHistory();
    input.current?.focus();
    // The field goes with its page, without a blur of its own.
    return () => { input.current?.blur(); leave.current(); };
  }, [keyboard, input]);
  return null;
}

/** Recent searches, from every device: tap one to search it again. */
function SearchHistory({ onPick }: { onPick(query: string): void }) {
  const history = useSearchHistory();
  if (!history.length) return null;
  return <View>
    <Text accessibilityRole="header" style={styles.songsHeading}>Recent</Text>
    {history.map(entry => <View key={entry} style={styles.recent}>
      <Touchable accessibilityRole="button" accessibilityLabel={`Search ${entry}`} haptic="select" scale={0.98} onPress={() => onPick(entry)} style={styles.recentQuery}>
        <Text numberOfLines={1} style={styles.recentText}>{entry}</Text>
      </Touchable>
      <Touchable accessibilityRole="button" accessibilityLabel={`Remove ${entry} from recent searches`} haptic="tick" scale={0.8} onPress={() => forgetSearch(entry)} style={styles.forget}>
        <Icon name="close" size={12} color={colors.faint} />
      </Touchable>
    </View>)}
  </View>;
}

/** How long after launch the text input warm-up waits (and then for a quiet moment). */
const WARMUP_MS = 4000;
/**
 * iOS sets up text input the first time any field takes focus, which held up the first arrival at
 * Search for a few hundred milliseconds. Once the app is quiet after launch, a hidden field takes
 * focus and lets it go, with no keyboard, so that arrival is quick.
 */
export function TextInputWarmup() {
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const [done, setDone] = useState(Platform.OS !== "ios");
  useEffect(() => {
    if (done) return;
    let live = true;
    const cancel = whenQuiet(() => {
      void AccessibilityInfo.isScreenReaderEnabled().then(reading => {
        if (!live) return;
        // Never while VoiceOver would announce it, or while a real field is in use (it would lose focus).
        if (!reading && !TextInput.State.currentlyFocusedInput()) { field.current?.focus(); field.current?.blur(); }
        setDone(true);
      });
    }, WARMUP_MS);
    return () => { live = false; cancel(); };
  }, [done]);
  return done ? null : <TextInput ref={field} showSoftInputOnFocus={false} caretHidden autoCorrect={false} spellCheck={false}
    accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={styles.warmup} />;
}

export function SearchScreen() {
  const { bottomInset: dockInset, push } = useNavigation();
  const bottomInset = dockInset + DOCK_FIELD_ROOM;
  const { trackId: nowId, playing } = useNowPlaying();
  const insets = useSafeAreaInsets();
  const run = useRun();
  const selected = useSyncExternalStore(subscribeServicePreferences, servicePreferences);
  const [query, setQuery] = useState("");
  const [filter, setProvider] = useState<"all" | Service>("all");
  const connected = useLibrary().connected;
  const searchable = useProviders().filter(({ id }) => connected?.[id] !== false && serviceAllowed(id, selected) && providerCan(id, "search"));
  const provider = searchable.some(({ id }) => id === filter) ? filter : "all";
  const [response, setResponse] = useState({ key: "", snapshot: empty });
  const [attempt, setAttempt] = useState(0);
  const { openSong, swipes } = useTrackMenus();
  const session = useRef<SearchSession | null>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const scroll = useAnimatedValue(0);
  const list = useRef<FlatList<Track>>(null);
  /** How tall the sections after the first few songs stand. */
  const belowHeight = useRef(0);
  const bar = useScrollFrame();
  const searchKey = JSON.stringify([query.trim(), selected, provider, attempt]);
  const snapshot = response.key === searchKey ? response.snapshot : query.trim() ? { ...empty, isSearching: true } : empty;
  useEffect(() => {
    const abort = new AbortController();
    session.current = null;
    const trimmed = query.trim();
    const stop = startSearch(trimmed, selected, provider, abort.signal, {
      tracks: next => setResponse({ key: searchKey, snapshot: next }),
      session: next => { session.current = next; },
      error: reason => setResponse({ key: searchKey, snapshot: { ...empty, error: reason instanceof Error ? reason.message : "Search failed. Try again.", canRetry: true } }),
    });
    return () => { stop(); abort.abort(); };
  }, [query, selected, provider, searchKey]);
  const results = snapshot.results;
  const entries = useMemo<QueueItem[]>(() => results.map((track, index) => ({ globalTrackId: track.globalId, source: { kind: "search", id: query.trim(), entryId: index + 1 } })), [results, query]);
  const latest = useRef({ entries, results });
  useLayoutEffect(() => { latest.current = { entries, results }; });
  const swipesAt = useCallback((index: number) => swipes(index, latest.current.entries, latest.current.results), [swipes]);
  const play = useCallback((index: number) => {
    const { entries, results } = latest.current;
    const view = sessionView();
    // Just this song, ahead of whatever was already up next: the results after it aren't a playlist.
    run(() => currentTrack(view)?.globalId === results[index]?.globalId ? command(view?.playing ? "pause" : "play")
      : changeQueue(queue => ({ ...playEntries(queue, entries.slice(index, index + 1), results), upcoming: queue.upcoming }), true));
  }, [run]);
  const menu = useCallback((index: number, frame: Frame) => {
    const { entries, results } = latest.current;
    const view = sessionView();
    const track = results[index];
    if (!track) return;
    openSong(index, entries, results, { frame, node: <TrackRow track={track} index={index} active={currentTrack(view)?.globalId === track.globalId} playing={!!view?.playing} detail={musicProviderName(track.provider)} onPress={noop} onMenu={noop} /> });
  }, [openSong]);
  // Results can't be reordered, but a held song lifts and sets back down as one in an album does.
  const reorder = useReorder({
    list: list as never, data: results, count: results.length, onMove: () => false,
    // The sections after the first few songs push the songs below them down.
    rowOffset: index => index * ROW_HEIGHT + (below.length && index > belowAt ? belowHeight.current : 0),
    renderLifted: index => results[index] ? <TrackRow track={results[index]} index={index} active={nowId === results[index].globalId} playing={playing} detail={musicProviderName(results[index].provider)} onPress={noop} onMenu={noop} /> : null,
  });
  const { from, to, controller, ripple, scrollsWith } = reorder;
  const rowReorder = useMemo(() => ({ from, to, controller, ripple, scrollsWith }), [from, to, controller, ripple, scrollsWith]);
  // The sections in the order the query asks for them: those before the songs sit above the
  // list, those after follow its first few songs (or the header, when there are no songs).
  const sections = query.trim() ? snapshot.order : [];
  const row = (section: string) => section === "artists" ? !!snapshot.artists.length && <View key="artists" style={styles.bleed}><CardRow title="Artists" size={112} cards={snapshot.artists.slice(0, 12).map(artist => artistCard(artist, push, run))} /></View>
    : section === "albums" ? !!snapshot.albums.length && <View key="albums" style={styles.bleed}><CardRow title="Albums" cards={snapshot.albums.slice(0, 16).map(album => albumCard(album, push, run))} /></View> : null;
  const songsAt = results.length ? sections.indexOf("tracks") : sections.length;
  const above = sections.slice(0, songsAt).map(row);
  const below = sections.slice(songsAt + 1).map(row).filter(Boolean);
  const belowAt = Math.min(results.length, LEADING_SONGS) - 1;
  const pick = (entry: string) => { setQuery(entry); rememberSearch(entry); input.current?.blur(); };
  const withSections = (index: number, song: React.ReactElement) => index !== belowAt || !below.length ? song
    : <View>{song}<View onLayout={event => { belowHeight.current = event.nativeEvent.layout.height; }}>{below}{results.length > LEADING_SONGS && <Text style={styles.songsHeading}>More songs</Text>}</View></View>;
  return <GestureDetector gesture={reorder.scroller}><View style={styles.screen} {...reorder.containerProps}>
    <FrontPageScroll as={AnimatedFlatList} list={list} scrollEnabled={reorder.listProps.scrollEnabled} data={results} keyExtractor={track => track.globalId} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true, listener: reorder.listProps.onScroll })}
      contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: bottomInset + 24 }}
      extraData={`${nowId}:${playing}`} initialNumToRender={12} maxToRenderPerBatch={8} windowSize={9}
      renderItem={({ item, index }) => withSections(index, <SongRow track={item} index={index} active={nowId === item.globalId} playing={nowId === item.globalId && playing} detail={musicProviderName(item.provider)}
        reorder={rowReorder} drag={false} onPress={play} onMenu={menu} swipes={swipesAt} />)}
      onEndReached={() => { if (snapshot.hasMore && !snapshot.isSearching) void session.current?.loadMore(); }} onEndReachedThreshold={0.5}
      ListHeaderComponent={<View onLayout={event => reorder.onRowsLayout(event.nativeEvent.layout.height)}>
        <View style={styles.bleed}><PageHeader title="Search" scroll={scroll} /></View>
        {snapshot.error ? <View style={styles.notice}><Text accessibilityRole="alert" style={styles.error}>{snapshot.error}</Text>{snapshot.canRetry && <Touchable accessibilityRole="button" onPress={() => setAttempt(value => value + 1)} style={styles.retry}><Text style={styles.retryText}>Retry search</Text></Touchable>}</View> : null}
        {above}
        {results.length > 0 && <Text style={styles.songsHeading}>Songs</Text>}
      </View>}
      ListEmptyComponent={!query.trim() ? <SearchHistory onPick={pick} /> : !snapshot.isSearching && !snapshot.error ? <Text style={styles.empty}>No results</Text> : undefined}
      ListFooterComponent={snapshot.isSearching ? <ActivityIndicator accessibilityLabel="Searching music services" color={colors.muted} style={styles.loading} /> : undefined} />
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    {reorder.overlay}
    <CompactBar title="Search" scroll={scroll} />
    <KeyboardFollower input={input} onLeave={() => rememberSearch(query)} />
    <DockBar>
      <DockField input={input} value={query} onChangeText={setQuery} onBlur={() => rememberSearch(query)} placeholder="Songs, artists, albums" accessibilityLabel="Search Ambra">
        <DockPicker<"all" | Service> label="Search service" value={provider} onChange={setProvider}
          options={[{ value: "all" as const, label: "All services", icon: "routedSearch" as const }, ...searchable.map(({ id, name }) => ({ value: id, label: name, icon: `service:${id}` as const }))]} />
      </DockField>
    </DockBar>
  </View></GestureDetector>;
}

const styles = StyleSheet.create({
  warmup: { position: "absolute", left: -10, top: -10, width: 1, height: 1, opacity: 0 },
  screen: { flex: 1, backgroundColor: colors.base },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.row, lineHeight: 23, padding: 24, textAlign: "center" },
  loading: { margin: 24 },
  notice: { padding: 12 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 21 },
  retry: { minHeight: 44, justifyContent: "center" },
  retryText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small },
  recent: { flexDirection: "row", alignItems: "center" },
  recentQuery: { flex: 1, minHeight: 48, justifyContent: "center", paddingHorizontal: 8 },
  recentText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  forget: { width: 44, height: 48, alignItems: "center", justifyContent: "center" },
  bleed: { marginHorizontal: -12 },
  songsHeading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 8, paddingTop: 20, paddingBottom: 8 },
});
