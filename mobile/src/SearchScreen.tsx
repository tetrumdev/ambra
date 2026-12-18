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
import { FrontPageScroll, useKeyboardWanted, useNavigation, useNowPlaying, useRun } from "./navigation";
import { useTrackMenus } from "./TrackMenus";
import { CardRow } from "./screens/Cards";
import { albumCard, artistCard } from "./screens/Pages";
import { servicePreferences, services, subscribeServicePreferences, type Service } from "./servicePreferences";
import { Segmented } from "./shell/Segmented";
import { Icon } from "./Icons";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { Touchable, type Frame } from "./Touchable";
import { ROW_HEIGHT, useReorder } from "./reorder";
import { colors, fonts, haptic, radius, space, textSize } from "./theme";
import { LinearGradient } from "expo-linear-gradient";
import { GestureDetector } from "react-native-gesture-handler";
import { whenQuiet } from "./shell/scrolling";

/** Songs shown before the sections that follow them, when the query is after songs. */
const LEADING_SONGS = 5;
const AnimatedFlatList = Animated.createAnimatedComponent(FlatList<Track>);
const empty: SearchSnapshot = { results: [], artists: [], albums: [], candidates: [], order: ["tracks", "artists", "albums"], isSearching: false, hasMore: false, error: null, canRetry: false };

/**
 * One search across every service. The field sits at the top and stays there; the title above
 * it slides away as results scroll. Songs swipe and hold like everywhere else.
 */
const noop = () => {};

/**
 * Arriving at Search is arriving to type; leaving it puts the keyboard away. Its own component, so
 * the tab being chosen or settling doesn't re-render the whole results list mid-slide.
 */
function KeyboardFollower({ input }: { input: { current: ComponentRef<typeof TextInput> | null } }) {
  const keyboard = useKeyboardWanted();
  useEffect(() => { if (keyboard) input.current?.focus(); else input.current?.blur(); }, [keyboard, input]);
  return null;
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
  const { bottomInset, push } = useNavigation();
  const { trackId: nowId, playing } = useNowPlaying();
  const insets = useSafeAreaInsets();
  const run = useRun();
  const selected = useSyncExternalStore(subscribeServicePreferences, servicePreferences);
  const [focused, setFocused] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setProvider] = useState<"all" | Service>("all");
  const provider = filter !== "all" && !selected[filter] ? "all" : filter;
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
  const focus = useAnimatedValue(0);
  useEffect(() => { Animated.spring(focus, { toValue: focused ? 1 : 0, damping: 22, stiffness: 260, mass: 0.7, useNativeDriver: true }).start(); }, [focused, focus]);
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
    openSong(index, entries, results, { frame, node: <TrackRow track={track} index={index} active={currentTrack(view)?.globalId === track.globalId} playing={!!view?.playing} detail={musicProviderName(track.provider)} lifted onPress={noop} onMenu={noop} /> });
  }, [openSong]);
  // Results can't be reordered, but a held song lifts and sets back down as one in an album does.
  const reorder = useReorder({
    list: list as never, data: results, count: results.length, onMove: () => false,
    // The sections after the first few songs push the songs below them down.
    rowOffset: index => index * ROW_HEIGHT + (below.length && index > belowAt ? belowHeight.current : 0),
    renderLifted: index => results[index] ? <TrackRow track={results[index]} index={index} active={nowId === results[index].globalId} playing={playing} detail={musicProviderName(results[index].provider)} lifted onPress={noop} onMenu={noop} /> : null,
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
  const titleHeight = 58;
  const listTop = insets.top + titleHeight + 136;
  const withSections = (index: number, song: React.ReactElement) => index !== belowAt || !below.length ? song
    : <View>{song}<View onLayout={event => { belowHeight.current = event.nativeEvent.layout.height; }}>{below}{results.length > LEADING_SONGS && <Text style={styles.songsHeading}>More songs</Text>}</View></View>;
  return <GestureDetector gesture={reorder.scroller}><View style={styles.screen} {...reorder.containerProps}>
    <FrontPageScroll as={AnimatedFlatList} list={list} scrollEnabled={reorder.listProps.scrollEnabled} data={results} keyExtractor={track => track.globalId} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true, listener: reorder.listProps.onScroll })}
      contentContainerStyle={{ paddingTop: listTop, paddingHorizontal: 12, paddingBottom: bottomInset + 24 }}
      extraData={`${nowId}:${playing}`} initialNumToRender={12} maxToRenderPerBatch={8} windowSize={9}
      renderItem={({ item, index }) => withSections(index, <SongRow track={item} index={index} active={nowId === item.globalId} playing={nowId === item.globalId && playing} detail={musicProviderName(item.provider)}
        reorder={rowReorder} drag={false} onPress={play} onMenu={menu} swipes={swipesAt} />)}
      onEndReached={() => { if (snapshot.hasMore && !snapshot.isSearching) void session.current?.loadMore(); }} onEndReachedThreshold={0.5}
      ListHeaderComponent={<View onLayout={event => reorder.onRowsLayout(listTop + event.nativeEvent.layout.height)}>
        {snapshot.error ? <View style={styles.notice}><Text accessibilityRole="alert" style={styles.error}>{snapshot.error}</Text>{snapshot.canRetry && <Touchable accessibilityRole="button" onPress={() => setAttempt(value => value + 1)} style={styles.retry}><Text style={styles.retryText}>Retry search</Text></Touchable>}</View> : null}
        {above}
        {results.length > 0 && <Text style={styles.songsHeading}>Songs</Text>}
      </View>}
      ListEmptyComponent={!snapshot.isSearching && !snapshot.error ? <Text style={styles.empty}>{query.trim() ? "No results" : "Find songs, artists and albums across your library and services."}</Text> : undefined}
      ListFooterComponent={snapshot.isSearching ? <ActivityIndicator accessibilityLabel="Searching music services" color={colors.muted} style={styles.loading} /> : undefined} />
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + titleHeight + 124} bottom={bottomInset} />
    {reorder.overlay}
    {/* The header floats over the results; scrolling slides the title up behind the field. */}
    <Animated.View style={[styles.header, { paddingTop: insets.top + 28, transform: [{ translateY: scroll.interpolate({ inputRange: [0, titleHeight], outputRange: [0, -titleHeight], extrapolate: "clamp" }) }] }]}>
      <Animated.Text accessibilityRole="header" style={[styles.title, { opacity: scroll.interpolate({ inputRange: [0, titleHeight * 0.7], outputRange: [1, 0], extrapolate: "clamp" }) }]}>Search</Animated.Text>
      <View style={styles.searchBox}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.searchRing, { opacity: focus }]} />
        <Icon name="search" size={18} color={focused ? colors.text : colors.muted} />
        <KeyboardFollower input={input} />
        <TextInput ref={input} onFocus={() => { haptic.tick(); setFocused(true); }} onBlur={() => setFocused(false)} accessibilityLabel="Search Ambra" value={query} onChangeText={setQuery}
          placeholder="Songs, artists, albums" placeholderTextColor={colors.secondary} selectionColor={colors.accent} keyboardAppearance="dark"
          autoCorrect={false} autoCapitalize="none" returnKeyType="search" style={styles.input} />
        {query.length > 0 && <Touchable accessibilityRole="button" accessibilityLabel="Clear search" haptic="tick" scale={0.8} onPress={() => { setQuery(""); input.current?.focus(); }} style={styles.clear}>
          <Icon name="close" size={12} color={colors.base} />
        </Touchable>}
      </View>
      <View style={styles.filters}>
        <Segmented<"all" | Service> label="Search in" value={provider} onChange={setProvider}
          items={[{ value: "all" as const, label: "AMBRA" }, ...services.filter(service => selected[service]).map(service => ({ value: service, label: musicProviderName(service) }))]} />
      </View>
      {/* Results slide under the header; a short fade softens the edge they meet. */}
      <LinearGradient pointerEvents="none" colors={[colors.base, "transparent"]} style={styles.headerFade} />
    </Animated.View>
  </View></GestureDetector>;
}

const styles = StyleSheet.create({
  warmup: { position: "absolute", left: -10, top: -10, width: 1, height: 1, opacity: 0 },
  screen: { flex: 1, backgroundColor: colors.base },
  header: { position: "absolute", left: 0, right: 0, top: 0, backgroundColor: colors.base, paddingBottom: 8 },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: textSize.page, fontWeight: "500", height: 58, paddingHorizontal: 20 },
  searchBox: { flexDirection: "row", alignItems: "center", gap: space.md, marginHorizontal: 20, paddingHorizontal: 14, minHeight: 48, borderRadius: radius.pill, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.input },
  // As desktop's search: a lighter edge and a soft white glow while typing.
  searchRing: { margin: -1, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.inputFocus, boxShadow: "0 0 7px rgba(255, 255, 255, 0.3)" },
  input: { flex: 1, paddingVertical: 10, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  clear: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: colors.muted },
  headerFade: { position: "absolute", left: 0, right: 0, bottom: -16, height: 16 },
  filters: { marginTop: 12, marginHorizontal: 0 },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.row, lineHeight: 23, padding: 24, textAlign: "center" },
  loading: { margin: 24 },
  notice: { padding: 12 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 21 },
  retry: { minHeight: 44, justifyContent: "center" },
  retryText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small },
  bleed: { marginHorizontal: -12 },
  songsHeading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 8, paddingTop: 20, paddingBottom: 8 },
});
