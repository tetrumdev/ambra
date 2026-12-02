import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { BlurView } from "expo-blur";
import { Animated as RNAnimated, BackHandler, Platform, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { FadeIn, FadeOut, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import type { CatalogAlbum, CatalogArtist, RecommendationMix } from "../../desktop/src/api/server";
import { currentTrack, sessionView, subscribe as subscribeSession } from "./client";
import { Icon } from "./Icons";
import type { Service } from "./servicePreferences";
import { PageGestureContext } from "./shell/gestures";
import { SettledContext } from "./shell/chrome";
import { colors, fonts, glass, haptic, radius, rubberBand, space, springs, textSize } from "./theme";
import { Touchable } from "./Touchable";
import { rememberPlace, restoredPlace } from "./place";

/** Desktop's views, one stack per tab: pages open on top and Back returns, as in the sidebar's history. */
export type Route =
  | { kind: "home" }
  | { kind: "library" }
  | { kind: "search" }
  | { kind: "settings" }
  | { kind: "audio" }
  | { kind: "section"; section: "artists" | "albums" | "tracks" }
  | { kind: "playlist"; id: string; provider?: Service; name: string }
  | { kind: "mix"; provider: Service; mix: RecommendationMix }
  | { kind: "album"; album: CatalogAlbum }
  | { kind: "artist"; artist: CatalogArtist }
  | { kind: "downloads"; collection?: string };

export type Tab = "Home" | "Search" | "Library";
export const tabs: Tab[] = ["Home", "Library", "Search"];
type Entry = { id: number; route: Route };
let nextEntry = 3;
const roots: Record<Tab, Entry[]> = { Home: [{ id: 0, route: { kind: "home" } }], Search: [{ id: 1, route: { kind: "search" } }], Library: [{ id: 2, route: { kind: "library" } }] };
/** The pages open when the app last ran, or each tab's root. */
const restoredStacks = (): Record<Tab, Entry[]> => {
  const saved = restoredPlace.stacks;
  if (!saved) return roots;
  return { Home: saved.Home.map(route => ({ id: nextEntry++, route })), Search: saved.Search.map(route => ({ id: nextEntry++, route })), Library: saved.Library.map(route => ({ id: nextEntry++, route })) };
};
// Plain JS functions, so the UI-thread swipe can hand them back to JavaScript.
const tickHaptic = () => haptic.tick();
const tapHaptic = () => haptic.tap();
/** Pages kept mounted under the top one, so going back returns to the same scroll position. */
const KEPT = 8;
/** How far the page underneath sits to the left while another covers it. */
const UNDER = 0.28;

type Navigation = {
  push(route: Route): void;
  back(): void;
  canGoBack: boolean;
  bottomInset: number;
};

const NavigationContext = createContext<Navigation | null>(null);
/** Where a page sits in its tab's stack; headers show Back on every page but the first. */
const PageIndexContext = createContext(0);
/** Whether a page is the one in front (top of the chosen tab), and how often its tab was tapped again. */
const FrontPageContext = createContext({ front: false, toTop: 0 });
type Scrollable = { scrollTo?(options: { y: number; animated: boolean }): void; scrollToOffset?(options: { offset: number; animated: boolean }): void };

/**
 * iOS's conventions for a page's list: tapping the status bar scrolls the page in front to the
 * top (iOS does it only while just one list on screen asks for it, so the others don't), and
 * so does tapping its tab again. Returns the list's `scrollsToTop`.
 */
export function useFrontPageScroll(list: { current: unknown }) {
  const { front, toTop } = useContext(FrontPageContext);
  const handled = useRef(toTop);
  useEffect(() => {
    if (toTop === handled.current) return;
    handled.current = toTop;
    if (!front) return;
    const target = list.current as Scrollable | null;
    if (target?.scrollToOffset) target.scrollToOffset({ offset: 0, animated: true });
    else target?.scrollTo?.({ y: 0, animated: true });
  }, [toTop, front, list]);
  return front;
}
export function useNavigation() {
  const navigation = useContext(NavigationContext);
  if (!navigation) throw new Error("Screens need the navigation stack");
  return navigation;
}

/**
 * The tabs side by side, each with its own stack of pages. Swiping sideways anywhere moves
 * between tabs, with the page following the finger; on a pushed page the same swipe drags it
 * away to go back, revealing the page underneath as it slides out from the left.
 */
export type Navigator = { push(route: Route): void };

/**
 * Each page's element is built once: the same element lets React skip the page entirely when the
 * pager re-renders (switching tabs, pushing elsewhere), instead of re-rendering every page.
 */
const pages = new WeakMap<Entry, ReactNode>();
function built(entry: Entry, render: (route: Route) => ReactNode) {
  if (!pages.has(entry)) pages.set(entry, render(entry.route));
  return pages.get(entry);
}

/** Memoized: the player re-renders with every session update, and the pages needn't. */
export const TabPager = memo(function TabPager({ tab, onTab, page, bottomInset, popToRoot, onNavigator, render }: {
  tab: Tab;
  onTab(tab: Tab): void;
  /** Which tab shows, fractional mid-swipe; the tab bar's lens follows it too. */
  page: SharedValue<number>;
  bottomInset: number;
  /** Bumped by tapping the tab that is already chosen. */
  popToRoot: number;
  /** Lets surfaces outside the pages (the player) open pages. */
  onNavigator?: (navigator: Navigator) => void;
  render(route: Route): ReactNode;
}) {
  const { width } = useWindowDimensions();
  const [stacks, setStacks] = useState<Record<Tab, Entry[]>>(restoredStacks);
  useEffect(() => { rememberPlace({ stacks: { Home: stacks.Home.map(entry => entry.route), Search: stacks.Search.map(entry => entry.route), Library: stacks.Library.map(entry => entry.route) } }); }, [stacks]);
  // Each tab's stack position: 2 shows its third page; 1.5 is halfway back to the second.
  const homeDepth = useSharedValue(stacks.Home.length - 1);
  const searchDepth = useSharedValue(stacks.Search.length - 1);
  const libraryDepth = useSharedValue(stacks.Library.length - 1);
  const depths: Record<Tab, SharedValue<number>> = { Home: homeDepth, Search: searchDepth, Library: libraryDepth };
  /**
   * Per tab, the page going back is returning to while the page above it slides away: it takes
   * touches at once rather than once the slide has come fully to rest.
   */
  const [returning, setReturning] = useState<Partial<Record<Tab, number>>>({});
  const latest = useRef({ tab, stacks, width, onTab, returning });
  useLayoutEffect(() => { latest.current = { tab, stacks, width, onTab, returning }; });
  const topOf = (name: Tab) => returning[name] ?? stacks[name].length - 1;

  const entering = useRef<{ tab: Tab; to: number } | null>(null);
  const push = useCallback((next: Route) => {
    const current = latest.current.tab;
    // Opened while going back: the page sliding away is gone at once, and the new one takes its place.
    const length = (latest.current.returning[current] ?? latest.current.stacks[current].length - 1) + 1;
    const entry = { id: nextEntry++, route: next };
    // The new page mounts a whole width to the right; it slides in once it is built (see below),
    // so building it never shares a frame with the slide.
    entering.current = { tab: current, to: length };
    setReturning(all => ({ ...all, [current]: undefined }));
    setStacks(all => ({ ...all, [current]: [...all[current].slice(0, length), entry] }));
  }, []);
  // In the commit that builds the page, so the slide starts on the next frame rather than after paint.
  useLayoutEffect(() => {
    const next = entering.current;
    if (!next) return;
    entering.current = null;
    depths[next.tab].set(withSpring(next.to, springs.settle));
    // depths is a fixed set of shared values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stacks]);
  useEffect(() => { onNavigator?.({ push }); }, [onNavigator, push]);
  /** The slide back has come to rest: the pages above `to` go. */
  const pop = useCallback((which: Tab, to: number) => {
    setReturning(all => ({ ...all, [which]: undefined }));
    setStacks(all => all[which].length > to + 1 ? { ...all, [which]: all[which].slice(0, to + 1) } : all);
  }, []);
  /** A slide back was called off (dragged back out): the page above takes touches again. */
  const stay = useCallback((which: Tab) => setReturning(all => ({ ...all, [which]: undefined })), []);
  const back = useCallback((velocity = 0) => {
    const current = latest.current.tab;
    const length = latest.current.stacks[current].length;
    if (length < 2) return;
    const to = length - 2;
    setReturning(all => ({ ...all, [current]: to }));
    depths[current].set(withSpring(to, { ...springs.settle, velocity }, done => { if (done) scheduleOnRN(pop, current, to); }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pop]);
  useEffect(() => {
    if (!popToRoot) return;
    const current = latest.current.tab;
    if (latest.current.stacks[current].length < 2) return;
    setReturning(all => ({ ...all, [current]: 0 }));
    depths[current].set(withSpring(0, springs.settle, done => { if (done) scheduleOnRN(pop, current, 0); }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popToRoot]);
  const canGoBack = stacks[tab].length > 1;
  useEffect(() => {
    if (!canGoBack) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { back(); return true; });
    return () => subscription.remove();
  }, [canGoBack, back]);

  // The swipe runs on the UI thread, so pages follow the finger even while JavaScript is busy
  // (a list filling in, a session update). What it needs of React state is mirrored here.
  const tabDepths = [depths[tabs[0]], depths[tabs[1]], depths[tabs[2]]];
  const nav = useSharedValue({ tab: tabs.indexOf(tab), lengths: tabs.map(name => stacks[name].length), width });
  useLayoutEffect(() => { nav.set({ tab: tabs.indexOf(tab), lengths: tabs.map(name => stacks[name].length), width }); }, [nav, tab, stacks, width]);
  const selectTab = useCallback((index: number) => latest.current.onTab(tabs[index]), []);
  const drag = useSharedValue({ back: false, start: 0, slot: 0, from: 0 });
  const begin = (edge: boolean) => {
    "worklet";
    const { tab: current, lengths } = nav.get();
    const deep = lengths[current] > 1;
    // A drag that catches a page mid-animation carries on from where it is, not from its rest.
    drag.set(deep || edge
      ? { back: true, start: lengths[current] - 1, slot: 0, from: tabDepths[current].get() }
      : { back: false, start: page.get(), slot: Math.round(page.get()), from: 0 });
  };
  const move = (translationX: number) => {
    "worklet";
    const { tab: current, width: w } = nav.get();
    const now = drag.get();
    if (now.back) {
      const { start, from } = now;
      const at = from - translationX / w;
      // Past the page's rest it gives a little, as before.
      tabDepths[current].set(Math.max(start - 1, at <= start ? at : Math.min(start + 0.04, start + rubberBand((at - start) * w, 30) / w)));
      return;
    }
    const raw = now.start - translationX / w;
    const last = tabDepths.length - 1;
    const value = raw < 0 ? rubberBand(raw * w, w * 0.4) / w : raw > last ? last + rubberBand((raw - last) * w, w * 0.4) / w : raw;
    page.set(value);
    const slot = Math.round(Math.min(last, Math.max(0, value)));
    if (slot !== now.slot) { drag.set({ ...now, slot }); scheduleOnRN(tickHaptic); }
  };
  const end = (translationX: number, velocityX: number, canceled: boolean) => {
    "worklet";
    const { tab: current, width: w, lengths } = nav.get();
    const now = drag.get();
    if (now.back) {
      const length = lengths[current];
      if (length < 2) { tabDepths[current].set(withSpring(0, springs.settle)); return; }
      // Decided by where the page is, so one caught mid-way finishes the way it's nearest.
      const backed = length - 1 - tabDepths[current].get();
      const going = !canceled && (velocityX > 500 || (backed > 0.4 && velocityX > -500));
      if (going) { scheduleOnRN(tapHaptic); scheduleOnRN(back, velocityX / w); }
      else { scheduleOnRN(stay, tabs[current]); tabDepths[current].set(withSpring(length - 1, { ...springs.settle, velocity: -velocityX / w })); }
      return;
    }
    const start = Math.round(now.start);
    const projected = page.get() - (canceled ? 0 : velocityX / w * 0.25);
    const target = Math.min(tabDepths.length - 1, Math.max(0, Math.min(start + 1, Math.max(start - 1, Math.round(projected)))));
    page.set(withSpring(target, { ...springs.settle, velocity: -velocityX / w }));
    if (target !== current) scheduleOnRN(selectTab, target);
  };
  const pagePan = usePanGesture({
    activeOffsetX: [-12, 12],
    failOffsetY: [-12, 12],
    onActivate: () => { "worklet"; begin(false); },
    onUpdate: event => { "worklet"; move(event.translationX); },
    onDeactivate: event => { "worklet"; end(event.translationX, event.velocityX, event.canceled); },
  });
  // Pushed pages can always be dragged back from the screen's left edge, even over swipeable rows.
  const edgePan = usePanGesture({
    enabled: canGoBack,
    activeOffsetX: 6,
    failOffsetY: [-16, 16],
    onActivate: () => { "worklet"; begin(true); },
    onUpdate: event => { "worklet"; move(event.translationX); },
    onDeactivate: event => { "worklet"; end(event.translationX, event.velocityX, event.canceled); },
  });

  const value = useMemo(() => ({ push, back: () => back(), canGoBack, bottomInset }), [push, back, canGoBack, bottomInset]);
  return (
    <NavigationContext.Provider value={value}>
      <PageGestureContext.Provider value={pagePan}>
        <GestureDetector gesture={pagePan}>
          <View collapsable={false} style={styles.pager}>
            {tabs.map((name, index) => (
              <TabColumn key={name} index={index} page={page} width={width} active={name === tab}>
                {stacks[name].map((entry, at) => (
                  <StackPage key={entry.id} index={at} depth={depths[name]} width={width} top={at === topOf(name)} front={name === tab && at === topOf(name)} toTop={popToRoot} kept={at >= stacks[name].length - KEPT}>
                    {built(entry, render)}
                  </StackPage>
                ))}
              </TabColumn>
            ))}
            {canGoBack && <GestureDetector gesture={edgePan}><View collapsable={false} style={styles.edge} /></GestureDetector>}
          </View>
        </GestureDetector>
      </PageGestureContext.Provider>
    </NavigationContext.Provider>
  );
});

function TabColumn({ index, page, width, active, children }: { index: number; page: SharedValue<number>; width: number; active: boolean; children: ReactNode }) {
  const style = useAnimatedStyle(() => {
    const offset = index - page.get();
    // Neighbours sit a little behind and dimmer, so the swipe reads as moving between cards.
    return { transform: [{ translateX: offset * width }, { scale: 1 - Math.min(1, Math.abs(offset)) * 0.06 }] };
  });
  // Dimmed by a shade over the page rather than the page's own opacity: fading a whole page
  // makes the GPU redraw it offscreen every frame, which is what stuttered between tabs.
  const shade = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.abs(index - page.get())) * 0.5 }));
  return (
    // Every column takes touches: the chosen tab only changes once a slide settles, and the page
    // sliding in must scroll before then. Columns off screen are out of reach anyway.
    <Animated.View accessibilityElementsHidden={!active} importantForAccessibility={active ? "auto" : "no-hide-descendants"} style={[StyleSheet.absoluteFill, styles.tabColumn, style]}>
      {children}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.shade, shade]} />
    </Animated.View>
  );
}

function StackPage({ index, depth, width, top, front, toTop, kept, children }: { index: number; depth: SharedValue<number>; width: number; top: boolean; front: boolean; toTop: number; kept: boolean; children: ReactNode }) {
  const frontPage = useMemo(() => ({ front, toTop }), [front, toTop]);
  const style = useAnimatedStyle(() => {
    const offset = index - depth.get();
    if (offset >= 0) return { transform: [{ translateX: Math.min(1, offset) * width }], opacity: 1 };
    return { transform: [{ translateX: Math.max(-1, offset) * width * UNDER }], opacity: offset < -1.01 ? 0 : 1 };
  });
  const shade = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, depth.get() - index)) * 0.55 }));
  const edge = useAnimatedStyle(() => ({ opacity: index > 0 ? Math.min(1, Math.max(0, 1 - Math.abs(index - depth.get()))) : 0 }));
  // A page is at rest once it has slid fully into place; its lists then fill in (see useSettled).
  const [settled, setSettled] = useState(() => Math.abs(depth.get() - index) < 0.01 || depth.get() > index);
  useAnimatedReaction(() => Math.abs(depth.get() - index) < 0.01, (now, before) => { if (now && !before) scheduleOnRN(setSettled, true); });
  if (!kept) return null;
  return (
    <Animated.View pointerEvents={top ? "auto" : "none"} accessibilityElementsHidden={!top} importantForAccessibility={top ? "auto" : "no-hide-descendants"} style={[StyleSheet.absoluteFill, styles.page, style]}>
      <SettledContext.Provider value={settled}><PageIndexContext.Provider value={index}><FrontPageContext.Provider value={frontPage}>{children}</FrontPageContext.Provider></PageIndexContext.Provider></SettledContext.Provider>
      {index > 0 && <Animated.View pointerEvents="none" style={[styles.pageEdge, edge]} />}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.shade, shade]} />
    </Animated.View>
  );
}

/**
 * A page's title: large and serif at the top, as on desktop, shrinking into a compact bar with
 * Back as the page scrolls. `scroll` is the list's native-driven scroll offset.
 */
export function PageHeader({ title, subtitle, right, scroll, large = true }: {
  title?: string;
  subtitle?: string;
  right?: ReactNode;
  scroll?: RNAnimated.Value;
  large?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const { back } = useNavigation();
  // This page's own place, not the stack's: a first page under a pushed one keeps its layout.
  const canGoBack = useContext(PageIndexContext) > 0;
  return (
    <View style={[styles.header, { paddingTop: insets.top + (canGoBack ? 52 : 28) }]}>
      {title !== undefined && large && <RNAnimated.View style={[styles.headerRow, scroll && {
        opacity: scroll.interpolate({ inputRange: [0, 50], outputRange: [1, 0], extrapolate: "clamp" }),
        transform: [{ scale: scroll.interpolate({ inputRange: [-200, 0], outputRange: [1.12, 1], extrapolate: "clamp" }) }],
        transformOrigin: "left bottom",
      }]}>
        <View style={styles.headerText}>
          <Text accessibilityRole="header" style={styles.title} numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.7}>{title}</Text>
          {subtitle && <Text style={styles.subtitle}>{subtitle}</Text>}
        </View>
        {right}
      </RNAnimated.View>}
      {canGoBack && !scroll && <BackButton onPress={back} top={insets.top + 4} />}
    </View>
  );
}

/** The bar that settles over a scrolled page: Back, and the title once the large one has gone. */
export function CompactBar({ title, scroll, threshold = 60, right }: { title?: string; scroll: RNAnimated.Value; threshold?: number; /** Stays in reach once the page's own buttons scroll away, like desktop's stuck header. */ right?: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { back } = useNavigation();
  const canGoBack = useContext(PageIndexContext) > 0;
  const shown = scroll.interpolate({ inputRange: [threshold - 20, threshold + 10], outputRange: [0, 1], extrapolate: "clamp" });
  return (
    <View pointerEvents="box-none" style={[styles.compact, { height: insets.top + 48 }]}>
      <RNAnimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.compactFill, { opacity: shown }]} />
      <RNAnimated.Text numberOfLines={1} style={[styles.compactTitle, right ? styles.compactTitleNarrow : null, { top: insets.top + 13, opacity: shown, transform: [{ translateY: shown.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) }] }]}>{title}</RNAnimated.Text>
      {canGoBack && <BackButton onPress={back} top={insets.top + 2} />}
      {right && <RNAnimated.View pointerEvents="box-none" style={[styles.compactRight, { top: insets.top + 4, opacity: shown, transform: [{ scale: shown.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) }] }]}>{right}</RNAnimated.View>}
    </View>
  );
}

function BackButton({ onPress, top }: { onPress(): void; top: number }) {
  return (
    <Touchable accessibilityRole="button" accessibilityLabel="Back" accessibilityHint="Or swipe right" haptic="tap" scale={0.85} onPress={onPress} style={[styles.back, { top }]}>
      <Icon name="back" size={18} />
    </Touchable>
  );
}

type Toast = { id: number; text: string; error: boolean };
let toast: Toast | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastListeners = new Set<() => void>();
/** Brief word that something off-screen happened, like a song joining the queue. */
export function showToast(text: string, error = false) {
  clearTimeout(toastTimer);
  toast = { id: Date.now(), text, error };
  for (const listener of toastListeners) listener();
  toastTimer = setTimeout(() => { toast = null; for (const listener of toastListeners) listener(); }, 2200);
}

export function ToastHost({ bottom }: { bottom: number }) {
  const current = useSyncExternalStore(listener => { toastListeners.add(listener); return () => { toastListeners.delete(listener); }; }, () => toast);
  if (!current) return null;
  return (
    <Animated.View key={current.id} entering={FadeIn.duration(200)} exiting={FadeOut.duration(160)} pointerEvents="none" style={[styles.toast, { bottom }]}>
      {Platform.OS === "ios" && <BlurView tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}
      <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[styles.toastText, current.error && { color: colors.error }]}>{current.text}</Text>
    </Animated.View>
  );
}

export const reason = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/**
 * What pages show of playback: the song playing, whether it plays, and where. Pages re-render
 * only when one of these changes, not on every session update (positions, queue revisions),
 * which would redraw every list in every tab on the JS thread.
 */
export function useNowPlaying() {
  const key = useSyncExternalStore(subscribeSession, () => {
    const view = sessionView();
    return JSON.stringify([currentTrack(view)?.globalId ?? null, !!view?.playing, view?.output?.deviceName ?? null]);
  });
  return useMemo(() => {
    const [trackId, playing, outputName] = JSON.parse(key) as [string | null, boolean, string | null];
    return { trackId, playing, outputName };
  }, [key]);
}

/** Runs a change, telling the listener how it went; playback needs an output first, as desktop's player does. */
export function useRun() {
  return useCallback((work: () => Promise<unknown>, done?: string, needsOutput = true) => {
    if (needsOutput && !sessionView()?.output) {
      haptic.warning();
      showToast("Choose an output in the player first", true);
      return;
    }
    void work().then(() => {
      if (!done) return;
      haptic.success();
      showToast(done);
    }).catch(error => {
      haptic.error();
      showToast(reason(error, "Something went wrong. Please try again."), true);
    });
  }, []);
}

const styles = StyleSheet.create({
  pager: { flex: 1, overflow: "hidden", backgroundColor: colors.base },
  page: { backgroundColor: colors.base },
  pageEdge: { position: "absolute", left: -1, top: 0, bottom: 0, width: 1, backgroundColor: "rgba(255, 255, 255, 0.08)" },
  shade: { backgroundColor: colors.base },
  edge: { position: "absolute", left: 0, top: 0, bottom: 0, width: 22 },
  // Pages under a pushed one sit off to the left; clipped, they can't show inside a neighbouring tab.
  tabColumn: { overflow: "hidden" },
  header: { paddingHorizontal: 20 },
  back: { position: "absolute", left: 8, width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  headerRow: { flexDirection: "row", alignItems: "flex-end", gap: space.md, paddingBottom: 16 },
  headerText: { flex: 1, gap: 6 },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: textSize.page, fontWeight: "500" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  compact: { position: "absolute", left: 0, right: 0, top: 0 },
  compactFill: { backgroundColor: colors.base, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  compactRight: { position: "absolute", right: 12, flexDirection: "row", gap: 8 },
  // Kept centred, clear of the buttons on the right.
  compactTitleNarrow: { left: 104, right: 104 },
  compactTitle: { position: "absolute", left: 60, right: 60, textAlign: "center", color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "600" },
  toast: { position: "absolute", alignSelf: "center", backgroundColor: glass.panel, borderColor: glass.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.pill, paddingHorizontal: 18, paddingVertical: 10, maxWidth: "90%", overflow: "hidden" },
  toastText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "600", textAlign: "center" },
});
