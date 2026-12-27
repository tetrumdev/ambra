import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Dimensions, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { interpolate, makeMutable, useAnimatedReaction, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptic } from "../theme";
import { morphY, squash, squish, useFluid } from "./fluid";
import { appOpenedAt, markOpened, nextTurn, type Turn } from "./arrivalOrder";

/** A plain JS function, so the UI thread can hand it back to JavaScript. */
const softHaptic = () => haptic.soft();

/**
 * The app coming in as its logo leaves (StartupSplash): the page in front arrives a section at a
 * time from the top, each one's cards popping into place once the section above has landed, while
 * the slim player and tab bar rise from under the screen. It plays once a launch.
 */

/** Sections mounted later than this after the logo leaves are simply there, as they are from then on. */
const PLAYS_MS = 1500;
/** How long a section still loading holds up the ones under it. */
const PATIENCE_MS = 200;
/** Between one card setting off and the next, and from a section's title to its first card. */
const STAGGER_MS = 28;
const TITLE_LEAD_MS = 30;
/** Cards that can be on screen at launch; those further along are off its side. */
const CARDS = 4;
/** A section's turn: its cards are well on their way when the next one's title comes in. Short, so the whole page is there to use in about half a second. */
export const ROW_TURN_MS = 130;
export const BLOCK_TURN_MS = 40;

let free = 0;
let blockedSince = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const queue = new Set<Turn>();
const over = () => appOpenedAt() > 0 && Date.now() - appOpenedAt() > PLAYS_MS;
const chrome = makeMutable(0);

/** The logo is leaving: everything waiting comes in. */
export function openApp() {
  if (appOpenedAt()) return;
  markOpened();
  chrome.set(1);
  run();
}

/** Covers about to come in that haven't loaded, by whether their section is on the screen. */
const covers = new Set<() => boolean>();
/** The logo stays up for these (StartupSplash), so no card comes in blank. */
export const coversLoading = () => [...covers].some(seen => seen());
const CoverContext = createContext<Arrival | null>(null);
/** For an image in an arriving card: call the result once it has loaded, or can't. */
export function useAwaitedCover() {
  const arrival = useContext(CoverContext);
  const [waiting] = useState(() => arrival && !appOpenedAt() ? () => arrival.seen() : null);
  useLayoutEffect(() => {
    if (!waiting) return;
    covers.add(waiting);
    return () => { covers.delete(waiting); };
  }, [waiting]);
  return waiting ? () => { covers.delete(waiting); } : undefined;
}

function run() {
  clearTimeout(timer);
  if (!appOpenedAt()) return;
  const now = Date.now();
  // Every turn is handed out at once, each with its delay: the UI thread plays them on time however busy JavaScript gets.
  while (queue.size) {
    const { turn, unseen } = nextTurn(queue, Dimensions.get("window").height);
    // Off the screen, there's nothing to watch: it's in place by the time it's scrolled to.
    for (const one of unseen) { queue.delete(one); one.play(false, 0); }
    if (!turn) return;
    const at = Math.max(now, free);
    if (!turn.ready()) {
      blockedSince ||= at;
      const left = blockedSince + PATIENCE_MS - now;
      if (left > 0) { timer = setTimeout(run, left); return; }
    }
    blockedSince = 0;
    queue.delete(turn);
    turn.play(true, at - now);
    free = at + turn.spend;
  }
}

/** Whether what's inside arrives: only the page in front at launch does. Set once per page, so it never re-renders one. */
export const ArrivesContext = createContext(true);

/** 0 waiting, 1 coming in, 2 simply there. */
type Stage = SharedValue<number>;
export type Arrival = { stage: Stage; /** How long after `stage` turns 1 its turn comes. */ delay: SharedValue<number>; /** Whether it is on the screen. */ seen(): boolean; /** Its cards have come in: ones mounted from now on (scrolled to) are simply there. */ landedRef: { current: boolean } };

/** Waits its turn to come in; null when it is simply there. Its place on screen is `ref`'s. */
export function useArrival(ref: { current: ComponentRef<typeof View> | null }, spend: number, ready = true): Arrival | null {
  const arrives = useContext(ArrivesContext);
  const reduced = useReducedMotion();
  const [plays] = useState(() => arrives && !reduced && !over());
  const stage = useSharedValue(plays ? 0 : 2);
  const delay = useSharedValue(0);
  const landedRef = useRef(!plays);
  const isReady = useRef(ready);
  useLayoutEffect(() => {
    isReady.current = ready;
    if (ready) run();
  }, [ready]);
  useLayoutEffect(() => {
    if (!plays) return;
    const turn: Turn = {
      spend,
      ready: () => isReady.current,
      frame: () => ref.current?.getBoundingClientRect() ?? null,
      play: (seen, wait) => { delay.set(wait); stage.set(seen ? 1 : 2); if (!seen) landedRef.current = true; },
    };
    queue.add(turn);
    run();
    return () => { queue.delete(turn); };
  }, [plays, ref, spend, stage, delay]);
  return useMemo(() => plays ? { stage, delay, landedRef, seen: () => {
    const frame = ref.current?.getBoundingClientRect();
    return !!frame && frame.height > 0 && frame.top < Dimensions.get("window").height;
  } } : null, [plays, stage, delay, ref]);
}

/** Waiting its turn it is all but clear, not hidden: drawn once behind the logo, its first real frame costs nothing. */
const WAITING = 0.02;
const FADE = { duration: 160 };
/** Up into place without a bounce, for text and whole blocks. */
const FLOAT = { damping: 38, stiffness: 480, mass: 0.8 };

/** Fades in and floats up the last of the way as its turn comes. */
export function Arriving({ arrival, children, style }: { arrival: Arrival; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { stage, delay } = arrival;
  const shown = useSharedValue(WAITING);
  const rise = useSharedValue(0);
  useAnimatedReaction(() => stage.get(), (now, before) => {
    if (now === before) return;
    if (now === 2) { shown.set(1); rise.set(1); }
    else if (now === 1) { shown.set(withDelay(delay.get(), withTiming(1, FADE))); rise.set(withDelay(delay.get(), withSpring(1, FLOAT))); }
  });
  const come = useAnimatedStyle(() => ({ opacity: shown.get(), transform: [{ translateY: 14 * (1 - rise.get()) }] }));
  return <Animated.View style={[style, come]}>{children}</Animated.View>;
}

/** A block of a page (its title, a list) that takes a turn of its own. */
export function Arrive({ children, spend = BLOCK_TURN_MS, style }: { children: ReactNode; spend?: number; style?: StyleProp<ViewStyle> }) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const arrival = useArrival(ref, spend);
  return <View ref={ref} collapsable={false} style={style}>{arrival ? <Arriving arrival={arrival} style={style}>{children}</Arriving> : children}</View>;
}

/** A card growing to size as it rises, all but without overshoot: with the jiggle on top, it would run into its section's title. */
const POP = { damping: 37, stiffness: 560, mass: 0.8 };
/** Half a picked-up song's jiggle, and sooner still: a whole page of cards does it at once. */
const JIGGLE = 0.5;
const SETTLE = { damping: 15, stiffness: 480, mass: 0.6 };
/** How far into that the jiggle starts, while the card still has some rise left to carry into it. */
const LANDS_MS = 90;

/** One of a row's cards: it grows to size as it moves up into place, and jiggles there as a picked-up song does. */
export function ArrivingCard({ arrival, index, children }: { arrival: Arrival | null; index: number; children: ReactNode }) {
  const [plays] = useState(() => !!arrival && !arrival.landedRef.current && index < CARDS);
  return plays && arrival ? <Popping arrival={arrival} index={index}>{children}</Popping> : children;
}

function Popping({ arrival, index, children }: { arrival: Arrival; index: number; children: ReactNode }) {
  const { stage, delay, landedRef } = arrival;
  const shown = useSharedValue(WAITING);
  const pop = useSharedValue(0);
  const give = useSharedValue(0);
  // One scrolled away and back doesn't pop again.
  const land = () => { landedRef.current = true; };
  useAnimatedReaction(() => stage.get(), (now, before) => {
    // A re-render runs this again: it mustn't jiggle twice.
    if (now === before) return;
    if (now === 2) { shown.set(1); pop.set(1); return; }
    if (now !== 1) return;
    const wait = delay.get() + TITLE_LEAD_MS + index * STAGGER_MS;
    shown.set(withDelay(wait, withTiming(1, { duration: 100 })));
    pop.set(withDelay(wait, withSpring(1, POP, done => { if (done) scheduleOnRN(land); })));
    give.set(withDelay(wait + LANDS_MS, withTiming(0, { duration: 0 }, done => { if (done) squish(give, -1, SETTLE); })));
  });
  const style = useAnimatedStyle(() => {
    const at = pop.get();
    return { opacity: shown.get(), transform: [{ translateY: 54 * (1 - at) }, { scale: 0.62 + 0.38 * at }, ...squash(JIGGLE * give.get())] };
  });
  return <CoverContext.Provider value={arrival}><Animated.View style={style}>{children}</Animated.View></CoverContext.Provider>;
}

/** A drop let go from below: quick, landing with a little give. */
const DROP = { damping: 30, stiffness: 420, mass: 0.8 };
/** Barely past its width: the slim player is nearly as wide as the screen. */
const SPREAD = { damping: 30, stiffness: 400, mass: 0.7 };

/**
 * The slim player or the tab bar rising from under the screen like a drop: gathered in and drawn
 * out tall as it comes, spreading to its full width as it lands, then wobbling into shape.
 * `below` is how far down it starts; `order` staggers the two; `felt` gives the soft tap of a bar
 * taking hold as it lands. `plays` false: it is simply there.
 */
export function useRisingBar({ below, order, plays, felt = false }: { below: number; order: number; plays: boolean; felt?: boolean }) {
  const reduced = useReducedMotion();
  const [rises] = useState(() => plays && !reduced && !over());
  const y = useSharedValue(rises ? below : 0);
  const spread = useSharedValue(rises ? 0 : 1);
  const give = useSharedValue(0);
  /** Until the logo leaves it stands in its place behind it, so its glass is already drawn when it rises. */
  const parked = useSharedValue(rises);
  const speed = useFluid(y);
  useAnimatedReaction(() => chrome.get(), (open, before) => {
    if (!rises || !open || before === open) return;
    parked.set(false);
    const wait = 30 + order * 45;
    y.set(withDelay(wait, withSpring(0, DROP)));
    spread.set(withDelay(wait + 25, withSpring(1, SPREAD)));
    give.set(withDelay(wait + 130, withTiming(0, { duration: 0 }, done => {
      if (!done) return;
      squish(give, 1, SETTLE);
      if (felt) scheduleOnRN(softHaptic);
    })));
  });
  return useAnimatedStyle(() => {
    if (parked.get()) return { transform: [{ translateY: 0 }, { scaleX: 1 }, { scaleY: 1 }] };
    const [tall, narrow] = morphY(speed.get(), 2.2) as [{ scaleY: number }, { scaleX: number }];
    const [wide, flat] = squash(0.3 * give.get()) as [{ scaleX: number }, { scaleY: number }];
    return { transform: [
      { translateY: y.get() },
      { scaleX: interpolate(spread.get(), [0, 1], [0.42, 1]) * narrow.scaleX * wide.scaleX },
      { scaleY: tall.scaleY * flat.scaleY },
    ] };
  });
}
