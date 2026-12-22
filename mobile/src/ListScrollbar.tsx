import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import { StyleSheet, View, type Animated as NativeAnimated, type LayoutChangeEvent } from "react-native";
import { GestureDetector, usePanGesture, type PanGesture } from "react-native-gesture-handler";
import Animated, { Easing, cancelAnimation, interpolateColor, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useDerivedValue, useScrollOffset, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptic, springs } from "./theme";
import { HOLD_MS } from "./Touchable";
import { noteScroll, scrolledBy } from "./shell/scrolling";

const MIN_THUMB = 36;
/** How short the thumb gets when the list is pulled past an end. */
const SQUISHED = 8;
const INSET = 3;
const HIDE_AFTER_MS = 900;
/** Room either side of the thumb that still grabs it. */
const GRAB = 28;
/** A launched list slows as a flung scroll view does: its speed kept per millisecond. */
const FRICTION = 0.997;

/** The launch's slowing per millisecond, as a rate. */
const SLOWING = -Math.log(FRICTION);

/**
 * Where a list launched at `velocity` (points a second) from `from` comes to rest, and in how many
 * milliseconds: it slows by FRICTION every millisecond until under 30 points a second, or stops at an end.
 */
export function flingPlan(from: number, velocity: number, range: number) {
  const perMs = velocity / 1000;
  let duration = Math.max(0, Math.log(Math.abs(velocity) / 30) / SLOWING);
  // How much of its whole glide it takes to reach the end it is heading for.
  const reach = ((velocity > 0 ? range : 0) - from) * SLOWING / perMs;
  if (reach < 1) duration = Math.min(duration, -Math.log(1 - Math.max(0, reach)) / SLOWING);
  const to = Math.min(range, Math.max(0, from + perMs / SLOWING * (1 - Math.exp(-SLOWING * duration))));
  return { to, duration };
}

/** The thumb's length and travel for a list of `content` points seen through `viewport`. */
export function scrollbarGeometry(content: number, viewport: number, track: number) {
  if (content <= viewport || track <= 0) return null;
  const thumb = Math.min(track, Math.max(MIN_THUMB, track * viewport / content));
  return { thumb, travel: track - thumb, range: content - viewport };
}

/** A drag the thumb must win over, such as the sheet it sits in, which would otherwise take the touch. */
export const ScrollbarBlocks = createContext<PanGesture | null>(null);

/** A ScrollView or FlatList the scrollbar can drag. */
type Scrollable = { scrollToOffset: (params: { offset: number; animated?: boolean }) => void } | { scrollTo: (params: { y: number; animated?: boolean }) => void };

/** A scroll view's own height and its content's, for a ListScrollbar over it. */
export function useScrollFrame() {
  const [frame, setFrame] = useState({ content: 0, viewport: 0 });
  return {
    ...frame,
    onLayout: (event: LayoutChangeEvent) => { const viewport = event.nativeEvent.layout.height; setFrame(current => current.viewport === viewport ? current : { ...current, viewport }); },
    onContentSizeChange: (_width: number, content: number) => setFrame(current => current.content === content ? current : { ...current, content }),
  };
}

/**
 * The app's own scrollbar, as on desktop and like iOS's. It's sized from the whole list, not the
 * rows drawn so far, so it doesn't shrink as a long playlist renders while scrolling. It follows
 * the list, or the finger on it, on the UI thread every frame, shows while scrolling and fades once it stops. Pulled past an
 * end, it squishes against that end. While shown it can be grabbed and dragged to scrub the list.
 */
export function ListScrollbar({ scroll, content, viewport, top = 0, bottom = 0, list }: {
  /** Only wakes the thumb: its value is stale in JavaScript mid-scroll, so nothing is placed by it. */
  scroll: NativeAnimated.Value; content: number; viewport: number; top?: number; bottom?: number;
  list: RefObject<Scrollable | null>;
}) {
  const opacity = useSharedValue(0);
  const grip = useSharedValue(0);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(false);
  /** While the thumb is held; the hide timer waits for it. */
  const drag = useRef(false);
  const caught = useRef(false);
  // Subscribe before the thumb appears so grabbing a moving list uses its live native offset.
  const nativeList = useAnimatedRef();
  useEffect(() => {
    if (list.current && !Object.is(list.current, nativeList.current)) nativeList(list.current as never);
  });
  const offsetY = useScrollOffset(nativeList);
  // Counted here on the UI thread: from JavaScript, reads missed writes still on their way, and a menu's
  // copy setting down over a scrolling list was left behind by what they lost.
  useAnimatedReaction(() => offsetY.get(), (y, before) => { if (before !== null && y !== before) scrolledBy.set(scrolledBy.get() + y - before); });
  const dragAt = useSharedValue<number | null>(null);
  const lastTranslation = useSharedValue(0);
  const held = useSharedValue(false);
  const dragVelocity = useSharedValue(0);
  /**
   * A launch glides on the UI thread, so it stays smooth while JavaScript builds the rows it
   * passes (driven from JavaScript, it stuttered whenever they took a frame).
   */
  const flingY = useSharedValue(0);
  const flingOn = useSharedValue(false);
  useAnimatedReaction(() => flingOn.get() ? flingY.get() : null, y => { if (y !== null) scrollTo(nativeList, 0, y, false); });
  /** While launched, a finger anywhere on the list catches it, as on a flung scroll view. */
  const [flinging, setFlinging] = useState(false);
  const stopFling = () => {
    if (!flingOn.get()) return;
    cancelAnimation(flingY);
    flingOn.set(false);
    setFlinging(false);
  };
  const launch = (from: number, velocity: number, range: number) => {
    const { to, duration } = flingPlan(from, velocity, range);
    if (duration < 16) return;
    const total = 1 - Math.exp(-SLOWING * duration);
    flingY.set(from);
    flingOn.set(true);
    setFlinging(true);
    flingY.set(withTiming(to, { duration, easing: (t: number) => { "worklet"; return (1 - Math.exp(-SLOWING * duration * t)) / total; } }, () => {
      // The list's own word on where it is may be a frame behind.
      if (flingOn.get()) offsetY.set(flingY.get());
      flingOn.set(false);
      scheduleOnRN(setFlinging, false);
    }));
  };
  // iOS ignores scrollTo at the current position. Catch any remaining momentum on its next frame.
  useAnimatedReaction(() => dragAt.get() === null ? null : offsetY.get(), y => {
    const at = dragAt.get();
    if (at !== null && y !== null && Math.abs(y - at) > 0.5) scrollTo(nativeList, 0, at, false);
  });
  const showAt = useRef(0);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Shows the thumb and restarts its hide timer. */
  const wake = useRef(() => {});
  /** Only a visible thumb takes touches, so a swipe at the edge scrolls the list. */
  const [grabbable, setGrabbable] = useState(false);
  const geometry = scrollbarGeometry(content, viewport, viewport - top - bottom - INSET * 2);

  useEffect(() => {
    const fade = (to: number, duration: number) => opacity.set(withTiming(to, { duration, easing: Easing.out(Easing.cubic) }));
    const show = () => {
      if (!shown.current) { shown.current = true; setGrabbable(true); fade(1, 120); }
      if (hide.current) clearTimeout(hide.current);
      hide.current = setTimeout(() => {
        if (drag.current) return;
        shown.current = false;
        setGrabbable(false);
        fade(0, 400);
      }, HIDE_AFTER_MS);
    };
    wake.current = show;
    const listener = scroll.addListener(() => {
      noteScroll();
      // Every scroll event re-arming the hide timer cost two timer calls a frame; a few a second is enough.
      const now = Date.now();
      if (shown.current && now - showAt.current < 150) return;
      showAt.current = now;
      show();
    });
    return () => { scroll.removeListener(listener); if (hide.current) clearTimeout(hide.current); if (holdTimer.current) clearTimeout(holdTimer.current); cancelAnimation(flingY); flingOn.set(false); };
  }, [scroll, opacity, flingY, flingOn]);

  const widen = (to: number) => { grip.set(withSpring(to, springs.release)); };
  const blocks = useContext(ScrollbarBlocks);
  const grab = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    if (!drag.current || caught.current) return;
    caught.current = true;
    held.set(true);
    widen(1);
    haptic.hold();
  };
  const begin = () => {
    // The touch already stopped any fling on the UI thread.
    setFlinging(false);
    drag.current = true;
    caught.current = false;
    // Swells under the finger, then catches with a thump, as a held song lifts.
    grip.set(withTiming(0.35, { duration: HOLD_MS, easing: Easing.in(Easing.quad) }));
    holdTimer.current = setTimeout(grab, HOLD_MS);
  };
  const end = (at: number, velocity: number, wasHeld: boolean) => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    if (!drag.current) return;
    drag.current = false;
    // Let go still moving, it's launched; a thumb set down still stays put.
    if (wasHeld && geometry && Math.abs(velocity) > 120 * geometry.range / Math.max(1, geometry.travel)) launch(at, velocity, geometry.range);
    widen(0);
    // Lingers a moment after letting go.
    wake.current();
  };
  const range = geometry?.range ?? 0;
  const scale = geometry && geometry.travel > 0 ? geometry.range / geometry.travel : 0;
  const pan = usePanGesture({
    enabled: grabbable,
    // Takes the thumb the moment a finger lands, as iOS does, even mid-fling.
    minDistance: 0,
    block: blocks ?? undefined,
    onBegin: () => {
      "worklet";
      // Stops a fling where it is.
      cancelAnimation(flingY);
      flingOn.set(false);
      const from = Math.min(range, Math.max(0, offsetY.get()));
      dragAt.set(from);
      lastTranslation.set(0);
      dragVelocity.set(0);
      held.set(false);
      scrollTo(nativeList, 0, from, false);
      scheduleOnRN(begin);
    },
    onUpdate: event => {
      "worklet";
      if (scale <= 0) return;
      // Dragged before the hold caught it: it catches now.
      if (!held.get() && Math.abs(event.translationY) > 2) { held.set(true); scheduleOnRN(grab); }
      // Discard overshoot at either end so reversing even one point moves the thumb immediately.
      const delta = event.translationY - lastTranslation.get();
      lastTranslation.set(event.translationY);
      const at = Math.min(range, Math.max(0, (dragAt.get() ?? offsetY.get()) + delta * scale));
      dragAt.set(at);
      dragVelocity.set(event.velocityY * scale);
      scrollTo(nativeList, 0, at, false);
    },
    onFinalize: () => {
      "worklet";
      const at = dragAt.get() ?? offsetY.get();
      // The list's own word on where it is may be a frame behind the finger.
      offsetY.set(at);
      dragAt.set(null);
      scheduleOnRN(end, at, dragVelocity.get(), held.get());
    },
  });

  const thumb = geometry?.thumb ?? 0;
  const travel = geometry?.travel ?? 0;
  /** Where the list is: under the finger, on its launch, or as it scrolls by itself. */
  const at = useDerivedValue(() => dragAt.get() ?? (flingOn.get() ? flingY.get() : offsetY.get()));
  const along = (y: number) => { "worklet"; return range > 0 ? Math.min(range, Math.max(0, y)) / range * travel : 0; };
  const thumbStyle = useAnimatedStyle(() => {
    const y = at.get();
    // Past either end the thumb shortens by as much as the list is pulled, pinned to that end.
    const past = y < 0 ? y : Math.max(0, y - range);
    const lost = Math.min(Math.max(0, thumb - SQUISHED), Math.abs(past));
    return { opacity: opacity.get(), transform: [{ translateY: along(y) + Math.sign(past) * lost / 2 }, { scaleY: thumb > 0 ? (thumb - lost) / thumb : 1 }] };
  });
  // Widens leftward from the screen edge when grabbed, staying a pill.
  const pillStyle = useAnimatedStyle(() => ({ width: 3 + grip.get(), backgroundColor: interpolateColor(grip.get(), [0, 1], ["rgba(235, 235, 235, 0.45)", "rgba(235, 235, 235, 0.8)"]) }));
  const grabStyle = useAnimatedStyle(() => ({ transform: [{ translateY: along(at.get()) }] }));

  if (!geometry) return null;
  return <>
    {flinging && <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill} onTouchStart={stopFling} />}
    <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.thumb, { top: top + INSET, height: thumb }, thumbStyle]}>
      <Animated.View style={[styles.pill, pillStyle]} />
    </Animated.View>
    <GestureDetector gesture={pan}>
      <Animated.View collapsable={false} pointerEvents={grabbable ? "auto" : "none"} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={[styles.grab, { top: top + INSET - GRAB / 2, height: thumb + GRAB }, grabStyle]} />
    </GestureDetector>
  </>;
}

const styles = StyleSheet.create({
  thumb: { position: "absolute", right: 3, alignItems: "flex-end" },
  pill: { flex: 1, borderRadius: 2 },
  grab: { position: "absolute", right: 0, width: GRAB },
});
