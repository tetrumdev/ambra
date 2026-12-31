import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentType, type ElementType, type ReactElement, type ReactNode } from "react";
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import MaskedView from "@react-native-masked-view/masked-view";
import { Animated as RNAnimated, BackHandler, Platform, StyleSheet, Text, View, useWindowDimensions, type ViewProps } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { FadeOut,ZoomIn, ZoomInDown,useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import type { CatalogAlbum, CatalogArtist, MixSource, RecommendationMix } from "../../desktop/src/api/server";
import { currentTrack, sessionView, subscribe as subscribeSession } from "./client";
import { Icon } from "./Icons";
import type { Service } from "./servicePreferences";
import { Arrive, ArrivesContext } from "./shell/arrival";
import { PageGestureContext } from "./shell/gestures";
import { SettledContext, handedOff } from "./shell/chrome";
import { holdDockBar, useHasDockBar } from "./shell/dockBar";
import { DOCK_FIELD_ROOM } from "./shell/DockField";
import { colors, fill, fonts, glass, haptic, radius, rubberBand, space, springs, textSize } from "./theme";
import { Touchable } from "./Touchable";
import { rememberPlace, restoredPlace } from "./place";

/** Desktop's views, one stack per tab: pages open on top and Back returns, as in the sidebar's history. */
export type Route =
  | { kind: "home" }
  | { kind: "library" }
  | { kind: "search" }
  | { kind: "settings" }
  | { kind: "audio" }
  | { kind: "stats" }
  | { kind: "servicePlayback" }
  | { kind: "serverAdmin" }
  | { kind: "section"; section: "artists" | "albums" | "tracks" }
  | { kind: "playlist"; id: string; provider?: Service; name: string }
  | { kind: "mix"; provider: MixSource; mix: RecommendationMix }
  | { kind: "album"; album: CatalogAlbum; /** The song to scroll to and highlight (desktop's revealTrack). */ revealTrack?: string }
  | { kind: "artist"; artist: CatalogArtist }
  | { kind: "downloads"; collection?: string }
  | { kind: "downloadProgress" };

/** What a page shows, so the same one is never open twice: opening it again goes to the copy already open. */
function routeKey(route: Route) {
  switch (route.kind) {
    case "playlist": return `playlist:${route.provider ?? ""}:${route.id}`;
    case "mix": return `mix:${route.provider}:${route.mix.id}`;
    case "album": return `album:${route.album.provider}:${route.album.id}`;
    case "artist": return `artist:${route.artist.provider}:${route.artist.id}`;
    case "section": return `section:${route.section}`;
    case "downloads": return `downloads:${route.collection ?? ""}`;
    default: return route.kind;
  }
}

export type Tab = "Home" | "Search" | "Library";
export const tabs: Tab[] = ["Home", "Library", "Search"];

/** The tab the tab bar is taking the pages to, known the moment it's chosen rather than when the slide settles. */
let heading: Tab | null = null;
const headingListeners = new Set<() => void>();
export function headTo(tab: Tab) {
  if (heading === tab) return;
  heading = tab;
  handedOff.set(1);
  headingListeners.forEach(listener => listener());
}
const subscribeHeading = (listener: () => void) => { headingListeners.add(listener); return () => { headingListeners.delete(listener); }; };
const currentHeading = () => heading;
type Entry = { id: number; route: Route };
let nextEntry = 3;
const roots: Record<Tab, Entry[]> = { Home: [{ id: 0, route: { kind: "home" } }], Search: [{ id: 1, route: { kind: "search" } }], Library: [{ id: 2, route: { kind: "library" } }] };
/** The pages open when the app last ran, or each tab's root. */
const restoredStacks = (): Record<Tab, Entry[]> => {
  const saved = restoredPlace.stacks;
  if (!saved) return roots;
  return { Home: saved.Home.map(route => ({ id: nextEntry++, route })), Search: saved.Search.map(route => ({ id: nextEntry++, route })), Library: saved.Library.map(route => ({ id: nextEntry++, route })) };
};
// A plain JS function, so the UI-thread swipe can hand it back to JavaScript.
const tapHaptic = () => haptic.tap();
/** Pages kept mounted under the top one, so going back returns to the same scroll position. */
const KEPT = 8;
/** How much of its width a page sliding in still has to go when it starts taking touches. */
const ARRIVED = 0.1;
/** How far the page underneath sits to the left while another covers it. */
const UNDER = 0.28;

type Navigation = {
  push(route: Route): void;
  /** Opens a page from the page `from` (its entry id): once it has opened one, it opens no more until it is in front again. */
  pushFrom(from: number, route: Route): void;
  back(): void;
  bottomInset: number;
};

const NavigationContext = createContext<Navigation | null>(null);
/** Where a page sits in its tab's stack; headers show Back on every page but the first. */
const PageIndexContext = createContext(0);
/** Whether a page is the one in front (top of the chosen tab), and how often its tab was tapped again. */
const FrontPageContext = createContext({ front: false, top: false, tab: "Home" as Tab, toTop: 0 });
/** Whether the page this is in is the one on the screen. */
export const useFront = () => useContext(FrontPageContext).front;
type Scrollable = { scrollTo?(options: { y: number; animated: boolean }): void; scrollToOffset?(options: { offset: number; animated: boolean }): void };

/**
 * iOS's conventions for a page's list: tapping the status bar scrolls the page in front to the
 * top (iOS does it only while just one list on screen asks for it, so the others don't), and
 * so does tapping its tab again. Returns the list's `scrollsToTop`.
 */
function useFrontPageScroll(list: { current: unknown }) {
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
/**
 * A page's list (`as`) with those conventions: it alone re-renders as its page comes to the front or
 * leaves it. Read in the page itself, every push and pop re-rendered the whole page underneath
 * (all its cards and rows) just as the new one slid in or the old one went.
 */
export function FrontPageScroll<C extends ElementType>({ as, list, ...props }: { as: C; list: { current: unknown } } & Omit<ComponentProps<C>, "scrollsToTop" | "ref">) {
  const front = useFrontPageScroll(list);
  const Scroll = as as ElementType;
  return <Scroll {...props} ref={list} scrollsToTop={front} />;
}
/**
 * Whether the keyboard should be up for this page: it's the top page of the tab the bar is heading to.
 * It drops the moment another tab is chosen, but rises only once the slide here has come to rest:
 * raising it mid-slide made switching to Search stutter. Only choosing the tab raises it: coming
 * back to the page from one opened on it leaves it down.
 */
export function useKeyboardWanted() {
  const { top, tab, front } = useContext(FrontPageContext);
  const headed = useSyncExternalStore(subscribeHeading, currentHeading) === tab;
  const [wanted, setWanted] = useState(headed && top);
  const [seen, setSeen] = useState(headed);
  if (seen !== headed) { setSeen(headed); setWanted(headed && top); }
  else if (wanted && !top) setWanted(false);
  return wanted && top && front;
}
/**
 * What a page floats over the slim player: its filter, or Search's field. It's part of the page and
 * moves with it; toasts keep clear of it while its page is the top one of the tab being gone to.
 * Its own component, so that changing doesn't re-render the page.
 */
export function DockBar({ children }: { children: ReactNode }) {
  const { top, tab } = useContext(FrontPageContext);
  const shown = useSyncExternalStore(subscribeHeading, currentHeading) === tab && top;
  useLayoutEffect(() => shown ? holdDockBar() : undefined, [shown]);
  return children;
}
export function useNavigation() {
  const navigation = useContext(NavigationContext);
  if (!navigation) throw new Error("Screens need the navigation stack");
  return navigation;
}

/**
 * The tabs side by side, each with its own stack of pages; only the tab bar moves between tabs.
 * On a pushed page, swiping right anywhere drags it away to go back, revealing the page
 * underneath as it slides out from the left.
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
export const TabPager = memo(function TabPager({ tab, page, bottomInset, popToRoot, arrives, onNavigator, onShow, render }: {
  tab: Tab;
  /** Which tab shows, fractional while the tab bar moves it. */
  page: SharedValue<number>;
  bottomInset: number;
  /** Bumped by tapping the tab that is already chosen. */
  popToRoot: number;
  /** At launch, whether the page in front comes in as the logo leaves (nothing covers it). */
  arrives: boolean;
  /** Lets surfaces outside the pages (the player) open pages. */
  onNavigator?: (navigator: Navigator) => void;
  /** Takes the tab bar and pages to a tab, for opening a page that is already open there. */
  onShow?: (tab: Tab) => void;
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
  const latest = useRef({ tab, stacks, returning });
  useLayoutEffect(() => { latest.current = { tab, stacks, returning }; });
  const topOf = (name: Tab) => returning[name] ?? stacks[name].length - 1;

  const entering = useRef<{ tab: Tab; to: number } | null>(null);
  /** Bumped by every push and back: a slide back that finishes after a newer move takes nothing away. */
  const generation = useRef(0);
  /** Pages that have opened one above them and aren't in front again: a repeated tap on a lagging page opens nothing more. */
  const opening = useRef(new Set<number>());
  /** The slide back has come to rest: the pages above `to` go, unless something has moved since. */
  const pop = useCallback((which: Tab, to: number, at: number) => {
    if (at !== generation.current) return;
    setReturning(all => ({ ...all, [which]: undefined }));
    setStacks(all => all[which].length > to + 1 ? { ...all, [which]: all[which].slice(0, to + 1) } : all);
  }, []);
  /** Slides tab `name` back to its page `to`; the pages above go once it has come to rest. */
  const slideBack = useCallback((name: Tab, to: number) => {
    handedOff.set(1);
    const at = ++generation.current;
    setReturning(all => ({ ...all, [name]: to }));
    depths[name].set(withSpring(to, springs.settle, done => { if (done) scheduleOnRN(pop, name, to, at); }));
    // depths is a fixed set of shared values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pop]);
  const pushFrom = useCallback((from: number | undefined, next: Route) => {
    const { stacks: now, tab: chosen, returning: back } = latest.current;
    const owner = from === undefined ? undefined : tabs.find(name => now[name].some(entry => entry.id === from));
    const current = owner ?? chosen;
    const source = from ?? now[current][back[current] ?? now[current].length - 1]?.id;
    if (entering.current || (source !== undefined && opening.current.has(source))) return;
    // Already open somewhere (this tab or another): go to that page rather than opening a second copy.
    const key = routeKey(next);
    for (const name of tabs) {
      const at = now[name].findIndex(entry => routeKey(entry.route) === key);
      if (at < 0) continue;
      onShow?.(name);
      if (at < now[name].length - 1) slideBack(name, at);
      return;
    }
    if (source !== undefined) opening.current.add(source);
    generation.current += 1;
    // Opened while going back: the page sliding away is gone at once, and the new one takes its place.
    const length = (latest.current.returning[current] ?? latest.current.stacks[current].length - 1) + 1;
    const entry = { id: nextEntry++, route: next };
    // The new page mounts a whole width to the right; it slides in once it is built (see below),
    // so building it never shares a frame with the slide.
    entering.current = { tab: current, to: length };
    setReturning(all => ({ ...all, [current]: undefined }));
    setStacks(all => ({ ...all, [current]: [...all[current].slice(0, length), entry] }));
  }, [onShow, slideBack]);
  const push = useCallback((next: Route) => pushFrom(undefined, next), [pushFrom]);
  // A page that is in front again may open pages once more.
  useLayoutEffect(() => {
    for (const name of tabs) {
      const front = latest.current.stacks[name][topOf(name)]?.id;
      if (front !== undefined && !entering.current) opening.current.delete(front);
    }
  });
  // A frame after the commit that builds the page: started in it, the time the page took to mount was
  // skipped, and the slide began with a leap a quarter of the way across.
  useLayoutEffect(() => {
    const next = entering.current;
    if (!next) return;
    entering.current = null;
    const at = generation.current;
    requestAnimationFrame(() => {
      if (at !== generation.current) return;
      // A menu's copy still setting down would stay put over the page sliding in.
      handedOff.set(1);
      depths[next.tab].set(withSpring(next.to, springs.settle));
    });
    // depths is a fixed set of shared values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stacks]);
  useEffect(() => { onNavigator?.({ push }); }, [onNavigator, push]);
  /** A slide back was called off (dragged back out): the page above takes touches again. */
  const stay = useCallback((which: Tab) => setReturning(all => ({ ...all, [which]: undefined })), []);
  const back = useCallback((velocity = 0) => {
    const current = latest.current.tab;
    const length = latest.current.stacks[current].length;
    if (length < 2) return;
    const to = length - 2;
    handedOff.set(1);
    const at = ++generation.current;
    setReturning(all => ({ ...all, [current]: to }));
    depths[current].set(withSpring(to, { ...springs.settle, velocity }, done => { if (done) scheduleOnRN(pop, current, to, at); }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pop]);
  useEffect(() => {
    if (!popToRoot) return;
    const current = latest.current.tab;
    if (latest.current.stacks[current].length < 2) return;
    slideBack(current, 0);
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
  const drag = useSharedValue({ start: 0, from: 0 });
  const begin = () => {
    "worklet";
    const { tab: current, lengths } = nav.get();
    handedOff.set(1);
    // A drag that catches a page mid-animation carries on from where it is, not from its rest.
    drag.set({ start: lengths[current] - 1, from: tabDepths[current].get() });
  };
  const move = (translationX: number) => {
    "worklet";
    const { tab: current, width: w } = nav.get();
    const { start, from } = drag.get();
    const at = from - translationX / w;
    // Past the page's rest it gives a little, as before.
    tabDepths[current].set(Math.max(start - 1, at <= start ? at : Math.min(start + 0.04, start + rubberBand((at - start) * w, 30) / w)));
  };
  const end = (velocityX: number, canceled: boolean) => {
    "worklet";
    const { tab: current, width: w, lengths } = nav.get();
    const length = lengths[current];
    if (length < 2) { tabDepths[current].set(withSpring(0, springs.settle)); return; }
    // Decided by where the page is, so one caught mid-way finishes the way it's nearest.
    const backed = length - 1 - tabDepths[current].get();
    const going = !canceled && (velocityX > 500 || (backed > 0.4 && velocityX > -500));
    if (going) { scheduleOnRN(tapHaptic); scheduleOnRN(back, velocityX / w); }
    else { scheduleOnRN(stay, tabs[current]); tabDepths[current].set(withSpring(length - 1, { ...springs.settle, velocity: -velocityX / w })); }
  };
  // The gestures are made once: a new config makes a new gesture, and every row, card row and
  // segmented control that yields to the page swipe re-rendered with it on each push and pop.
  // What they need of React state comes through shared values (`nav`, `backable`); the rest is fixed.
  const backable = useSharedValue(canGoBack);
  useLayoutEffect(() => { backable.set(canGoBack); }, [backable, canGoBack]);
  // Only rightward, and only on a pushed page: a leftward swipe is left to what's under it.
  /* eslint-disable react-hooks/exhaustive-deps */
  const pagePan = usePanGesture(useMemo(() => ({
    enabled: backable,
    activeOffsetX: 12,
    failOffsetX: -12,
    failOffsetY: [-16, 16],
    onActivate: () => { "worklet"; begin(); },
    onUpdate: (event: { translationX: number }) => { "worklet"; move(event.translationX); },
    onDeactivate: (event: { velocityX: number; canceled: boolean }) => { "worklet"; end(event.velocityX, event.canceled); },
  }), []));
  // Pushed pages can always be dragged back from the screen's left edge, even over swipeable rows.
  const edgePan = usePanGesture(useMemo(() => ({
    enabled: backable,
    activeOffsetX: 6,
    failOffsetY: [-16, 16],
    onActivate: () => { "worklet"; begin(); },
    onUpdate: (event: { translationX: number }) => { "worklet"; move(event.translationX); },
    onDeactivate: (event: { velocityX: number; canceled: boolean }) => { "worklet"; end(event.velocityX, event.canceled); },
  }), []));
  /* eslint-enable react-hooks/exhaustive-deps */

  // Unchanged by a push or a pop: every page reads it, and a change re-rendered them all (other tabs' too).
  const value = useMemo(() => ({ push, pushFrom, back: () => back(), bottomInset }), [push, pushFrom, back, bottomInset]);
  return (
    <NavigationContext.Provider value={value}>
      <PageGestureContext.Provider value={pagePan}>
        <GestureDetector gesture={pagePan}>
          <View collapsable={false} style={styles.pager}>
            {tabs.map((name, index) => (
              <TabColumn key={name} index={index} page={page} width={width} active={name === tab}>
                {stacks[name].map((entry, at) => (
                  <StackPage key={entry.id} entry={entry.id} tab={name} index={at} depth={depths[name]} width={width} top={at === topOf(name)} front={name === tab && at === topOf(name)} toTop={popToRoot} kept={at >= stacks[name].length - KEPT} arrives={arrives}>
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

function StackPage({ entry, tab, index, depth, width, top, front, toTop, kept, arrives, children }: { entry: number; tab: Tab; index: number; depth: SharedValue<number>; width: number; top: boolean; front: boolean; toTop: number; kept: boolean; arrives: boolean; children: ReactNode }) {
  const frontPage = useMemo(() => ({ front, top, tab, toTop }), [front, top, tab, toTop]);
  // The page's own push, so a tap on it counts against it and not against whichever page is in front by then.
  const outer = useContext(NavigationContext);
  const own = useMemo(() => outer && { ...outer, push: (route: Route) => outer.pushFrom(entry, route) }, [outer, entry]);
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
  // Sliding in, it takes no touches: a second tap on the row that opened it landed on whatever came
  // under the finger, like the filter field, which raised the keyboard.
  const [arrived, setArrived] = useState(() => depth.get() > index - ARRIVED);
  useAnimatedReaction(() => depth.get() > index - ARRIVED, (now, before) => { if (now && !before) scheduleOnRN(setArrived, true); });
  // Only the page first in front; a tab's own page brings its sections in itself, any other comes in whole.
  const [comesIn] = useState(arrives && front);
  if (!kept) return null;
  return (
    <Animated.View pointerEvents={top && arrived ? "auto" : "none"} accessibilityElementsHidden={!top} importantForAccessibility={top ? "auto" : "no-hide-descendants"} style={[StyleSheet.absoluteFill, styles.page, style]}>
      <NavigationContext.Provider value={own}><SettledContext.Provider value={settled}><PageIndexContext.Provider value={index}><FrontPageContext.Provider value={frontPage}><ArrivesContext.Provider value={comesIn}>{comesIn && index > 0 ? <Arrive style={styles.whole}>{children}</Arrive> : children}</ArrivesContext.Provider></FrontPageContext.Provider></PageIndexContext.Provider></SettledContext.Provider></NavigationContext.Provider>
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

/** The compact bar's height below the status bar, and how far past it the fill fades into the page. */
const COMPACT_ROW = 48;
const COMPACT_FADE = 56;
/** How far below the safe area a page's compact bar and its fade reach: anything floated over a page stays below it to be read. */
export const TOP_BAR_CLEAR = COMPACT_ROW + COMPACT_FADE;
const FADE_STEPS = Array.from({ length: 13 }, (_, i) => i / 12);
type Stops = readonly [string, string, ...string[]];
type Places = readonly [number, number, ...number[]];
/**
 * A mask over the bar's band (`solid` is where the bar itself ends, as a share of the band): fully
 * there through the bar, then easing out (smootherstep) into the page, as the dock's top edge eases
 * in. `invert` gives the page's side of the same edge.
 */
function barFade(solid: number, invert = false) {
  const alpha = (t: number) => { const eased = t * t * t * (t * (t * 6 - 15) + 10); return Math.round((invert ? eased : 1 - eased) * 1000) / 1000; };
  return {
    colors: [`rgba(0, 0, 0, ${alpha(0)})`, ...FADE_STEPS.map(t => `rgba(0, 0, 0, ${alpha(t)})`)] as unknown as Stops,
    locations: [0, ...FADE_STEPS.map(t => solid + (1 - solid) * t)] as unknown as Places,
  };
}

/** The bar that settles over a scrolled page: Back, and the title once the large one has gone. */
// MaskedView 0.3.2's constructor intersection loses React component props with TypeScript 6.
const BarMask = MaskedView as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;
/** How far the front page's bar shows (0 to 1), for something drawn over the page that should stay behind it. */
let frontBar: RNAnimated.AnimatedInterpolation<number> | null = null;

/**
 * Draws its children as if behind the front page's bar: faded out under it as the page's rows are,
 * so a row lifted out of its list near the top doesn't pop out in front of it.
 */
export function UnderTopBar({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const [shown] = useState(() => frontBar);
  if (!shown) return children;
  const band = insets.top + COMPACT_ROW + COMPACT_FADE;
  return <BarMask style={StyleSheet.absoluteFill} maskElement={<View style={StyleSheet.absoluteFill}>
    <View style={[styles.maskFill, { top: band, bottom: 0 }]} />
    <RNAnimated.View style={[styles.maskFill, { height: band, opacity: RNAnimated.subtract(1, shown) }]} />
    <RNAnimated.View style={[styles.compactFill, { height: band, opacity: shown }]}>
      <LinearGradient {...barFade((insets.top + COMPACT_ROW) / band, true)} style={StyleSheet.absoluteFill} />
    </RNAnimated.View>
  </View>}>{children}</BarMask>;
}

export function CompactBar({ title, scroll, threshold = 60, titled = false }: { title?: string; scroll: RNAnimated.Value; threshold?: number; /** The page has no large title just now: the bar names it from the start. */ titled?: boolean }) {
  const insets = useSafeAreaInsets();
  const { back } = useNavigation();
  const canGoBack = useContext(PageIndexContext) > 0;
  const { front } = useContext(FrontPageContext);
  const shown = useMemo(() => scroll.interpolate({ inputRange: [threshold - 20, threshold + 10], outputRange: [0, 1], extrapolate: "clamp" }), [scroll, threshold]);
  useEffect(() => {
    if (!front) return;
    frontBar = shown;
    return () => { if (frontBar === shown) frontBar = null; };
  }, [front, shown]);
  return (
    <View pointerEvents="box-none" style={[styles.compact, { height: insets.top + COMPACT_ROW }]}>
      {/* Solid black through the bar, then easing into the rows below it the way the dock's top edge does. */}
      <RNAnimated.View pointerEvents="none" style={[styles.compactFill, { bottom: -COMPACT_FADE, opacity: shown }]}>
        <LinearGradient {...barFade((insets.top + COMPACT_ROW) / (insets.top + COMPACT_ROW + COMPACT_FADE))} style={StyleSheet.absoluteFill} />
      </RNAnimated.View>
      {/* Everything on the bar is centred on one line, with the same margin either side. */}
      <RNAnimated.Text numberOfLines={1} style={[styles.compactTitle, { top: insets.top + COMPACT_ROW / 2 - 11, opacity: titled ? 1 : shown, transform: [{ translateY: titled ? 0 : shown.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) }] }]}>{title}</RNAnimated.Text>
      {canGoBack && <BackButton onPress={back} top={insets.top + (COMPACT_ROW - 44) / 2} />}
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

export const ToastHost = memo(function ToastHost({ bottom, openBottom, expansion }: { bottom: number; openBottom: number; expansion: SharedValue<number> }) {
  // Clear of a page's filter or search field, while there is one.
  const raised = bottom + (useHasDockBar() ? DOCK_FIELD_ROOM : 0);
  // Move the parent so the toast keeps its own entrance transform.
  const position = useAnimatedStyle(() => ({ transform: [{ translateY: (raised - openBottom) * expansion.get() }] }));
  const current = useSyncExternalStore(listener => { toastListeners.add(listener); return () => { toastListeners.delete(listener); }; }, () => toast);
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, position]}>
      {current && <Animated.View key={current.id} entering={ZoomInDown.springify().damping(springs.bouncy.damping).stiffness(springs.bouncy.stiffness).mass(springs.bouncy.mass)} exiting={FadeOut.duration(160)} pointerEvents="none" style={[styles.toast, { bottom: raised }]}>
        {Platform.OS === "ios" && <BlurView tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}
        {!current.error && <Animated.View entering={ZoomIn.delay(120).springify().damping(14).stiffness(320)}><Icon name="check" size={14} /></Animated.View>}
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[styles.toastText, current.error && { color: colors.error }]}>{current.text}</Text>
      </Animated.View>}
    </Animated.View>
  );
});

export const reason = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

const nowPlayingKey = () => {
  const view = sessionView();
  return JSON.stringify([currentTrack(view)?.globalId ?? null, !!view?.playing, view?.output?.deviceName ?? null]);
};
/** What pages keep showing while a swipe skips songs: redrawing a whole list as the covers flew dropped frames. */
let heldKey: string | null = null;
let letGo: ReturnType<typeof setTimeout> | undefined;
const pageListeners = new Set<() => void>();
/** Pages follow a moment after the swipe is over, clear of the player's own landing; another swipe keeps them held. */
const PAGES_FOLLOW_MS = 250;
export function holdPages(value: boolean) {
  clearTimeout(letGo);
  if (value) heldKey ??= nowPlayingKey();
  else if (heldKey !== null) letGo = setTimeout(() => { heldKey = null; pageListeners.forEach(listener => listener()); }, PAGES_FOLLOW_MS);
}
function subscribeNowPlaying(listener: () => void) {
  pageListeners.add(listener);
  const stop = subscribeSession(listener);
  return () => { pageListeners.delete(listener); stop(); };
}

/**
 * What pages show of playback: the song playing, whether it plays, and where. Pages re-render
 * only when one of these changes, not on every session update (positions, queue revisions),
 * which would redraw every list in every tab on the JS thread.
 */
export function useNowPlaying() {
  const key = useSyncExternalStore(subscribeNowPlaying, () => heldKey ?? nowPlayingKey());
  return useMemo(() => {
    const [trackId, playing, outputName] = JSON.parse(key) as [string | null, boolean, string | null];
    return { trackId, playing, outputName };
  }, [key]);
}

/**
 * Runs a change, telling the listener how it went; playback needs an output first, as desktop's
 * player does. Resolves to whether it worked, so a row taken away at once can come back if not.
 */
export function useRun() {
  return useCallback((work: () => Promise<unknown>, done?: string, needsOutput = true): Promise<boolean> => {
    if (needsOutput && !sessionView()?.output) {
      haptic.warning();
      showToast("Choose an output in the player first", true);
      return Promise.resolve(false);
    }
    return work().then(() => {
      if (done) {
        haptic.success();
        showToast(done);
      }
      return true;
    }, error => {
      haptic.error();
      showToast(reason(error, "Something went wrong. Please try again."), true);
      return false;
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
  whole: { flex: 1 },
  header: { paddingHorizontal: 20 },
  back: { position: "absolute", left: 8, width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  headerRow: { flexDirection: "row", alignItems: "flex-end", gap: space.md, paddingBottom: 16 },
  headerText: { flex: 1, gap: 6 },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: textSize.page, fontWeight: "500" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  compact: { position: "absolute", left: 0, right: 0, top: 0 },
  compactFill: { position: "absolute", left: 0, right: 0, top: 0 },
  maskFill: { position: "absolute", left: 0, right: 0, top: 0, backgroundColor: "#000" },
  compactTitle: { position: "absolute", left: 60, right: 60, textAlign: "center", color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, lineHeight: 22, fontWeight: "600" },
  toast: { position: "absolute", alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: glass.panel, borderColor: glass.border, borderTopColor: fill.edge, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.pill, paddingHorizontal: 18, paddingVertical: 10, maxWidth: "90%", overflow: "hidden" },
  toastText: { flexShrink: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "600", textAlign: "center" },
});
