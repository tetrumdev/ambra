import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import { Animated, Easing, StyleSheet, View, useAnimatedValue, type LayoutChangeEvent } from "react-native";
import { GestureDetector, usePanGesture, type PanGesture } from "react-native-gesture-handler";
import { haptic, springs } from "./theme";
import { HOLD_MS } from "./Touchable";
import { noteScroll } from "./shell/scrolling";

const MIN_THUMB = 36;
/** How short the thumb gets when the list is pulled past an end. */
const SQUISHED = 8;
const INSET = 3;
const HIDE_AFTER_MS = 900;
/** Room either side of the thumb that still grabs it. */
const GRAB = 28;
/** A launched list slows as a flung scroll view does: its speed kept per millisecond. */
const FRICTION = 0.997;

type Fling = { current: { frame: number; end: () => void } | null };
function stopFling(fling: Fling) {
  const state = fling.current;
  if (!state) return;
  cancelAnimationFrame(state.frame);
  fling.current = null;
  state.end();
}
/** Let go moving, the list carries on at the thumb's speed and slows to a stop as a fling would. */
function launch(fling: Fling, seek: (to: number) => void, from: number, velocity: number, range: number, end: () => void) {
  let at = from;
  let speed = velocity;
  let last = performance.now();
  const step = (now: number) => {
    const ms = Math.min(50, now - last);
    last = now;
    speed *= Math.pow(FRICTION, ms);
    at = Math.min(range, Math.max(0, at + speed * ms / 1000));
    const state = fling.current;
    if (!state) return;
    seek(at);
    if (Math.abs(speed) < 30 || at <= 0 || at >= range) { fling.current = null; end(); return; }
    state.frame = requestAnimationFrame(step);
  };
  fling.current = { frame: requestAnimationFrame(step), end };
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
 * the scroll on the native driver, shows while scrolling and fades once it stops. Pulled past an
 * end, it squishes against that end. While shown it can be grabbed and dragged to scrub the list.
 */
export function ListScrollbar({ scroll, content, viewport, top = 0, bottom = 0, list }: {
  scroll: Animated.Value; content: number; viewport: number; top?: number; bottom?: number;
  list?: RefObject<Scrollable | null>;
}) {
  const opacity = useAnimatedValue(0);
  const grip = useAnimatedValue(0);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(false);
  const offset = useRef(0);
  const drag = useRef<{ from: number; held: boolean; at: number; velocity: number } | null>(null);
  /** A launch under way, and the offsets the thumb set lately, to tell them from a hand on the list. */
  const fling: Fling = useRef(null);
  const recent = useRef<number[]>([]);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Shows the thumb and restarts its hide timer. */
  const wake = useRef(() => {});
  /** Only a visible thumb takes touches, so a swipe at the edge scrolls the list. */
  const [grabbable, setGrabbable] = useState(false);
  /** While launched, a finger anywhere on the list catches it, as on a flung scroll view. */
  const [flinging, setFlinging] = useState(false);
  const geometry = scrollbarGeometry(content, viewport, viewport - top - bottom - INSET * 2);

  useEffect(() => {
    const fade = (to: number, duration: number) => Animated.timing(opacity, { toValue: to, duration, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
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
    const listener = scroll.addListener(({ value }) => {
      noteScroll(value - offset.current);
      offset.current = value;
      // An offset the launch didn't set is a hand on the list: it takes over.
      if (fling.current && !recent.current.some(at => Math.abs(at - value) < 1)) stopFling(fling);
      show();
    });
    return () => { scroll.removeListener(listener); if (hide.current) clearTimeout(hide.current); stopFling(fling); };
  }, [scroll, opacity]);

  const seek = (to: number) => {
    const target = list?.current;
    if (!target) return;
    recent.current = [...recent.current.slice(-5), to];
    if ("scrollToOffset" in target) target.scrollToOffset({ offset: to, animated: false });
    else target.scrollTo({ y: to, animated: false });
  };
  // Width can't run on the native driver, so the grip is the one JS-driven value, on its own view.
  const widen = (to: number) => Animated.spring(grip, { toValue: to, ...springs.release, useNativeDriver: false }).start();
  const blocks = useContext(ScrollbarBlocks);
  const grab = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    if (!drag.current || drag.current.held) return;
    drag.current.held = true;
    widen(1);
    haptic.hold();
  };
  const pan = usePanGesture({
    runOnJS: true,
    enabled: !!list && grabbable,
    // Takes the thumb the moment a finger lands, as iOS does, even mid-fling.
    minDistance: 0,
    block: blocks ?? undefined,
    onBegin: () => {
      stopFling(fling);
      const from = Math.min(geometry?.range ?? 0, Math.max(0, offset.current));
      drag.current = { from, held: false, at: from, velocity: 0 };
      // Stops a fling where it is.
      seek(from);
      // Swells under the finger, then catches with a thump, as a held song lifts.
      Animated.timing(grip, { toValue: 0.35, duration: HOLD_MS, easing: Easing.in(Easing.quad), useNativeDriver: false }).start();
      holdTimer.current = setTimeout(grab, HOLD_MS);
    },
    onUpdate: event => {
      if (!drag.current || !geometry || geometry.travel <= 0) return;
      // Dragged before the hold caught it: it catches now.
      if (!drag.current.held && Math.abs(event.translationY) > 2) grab();
      const scale = geometry.range / geometry.travel;
      drag.current.at = Math.min(geometry.range, Math.max(0, drag.current.from + event.translationY * scale));
      drag.current.velocity = event.velocityY * scale;
      seek(drag.current.at);
    },
    onFinalize: () => {
      if (holdTimer.current) clearTimeout(holdTimer.current);
      if (!drag.current) return;
      const { at, velocity, held } = drag.current;
      drag.current = null;
      // Let go still moving, it's launched; a thumb set down still stays put.
      if (held && geometry && Math.abs(velocity) > 120 * geometry.range / Math.max(1, geometry.travel)) { launch(fling, seek, at, velocity, geometry.range, () => setFlinging(false)); setFlinging(true); }
      widen(0);
      // Lingers a moment after letting go.
      wake.current();
    },
  });

  if (!geometry) return null;
  const { thumb, travel, range } = geometry;
  // Past either end the thumb shortens by as much as the list is pulled, pinned to that end.
  const give = thumb - SQUISHED;
  const inputRange = [-give, 0, range, range + give];
  const translateY = scroll.interpolate({ inputRange, outputRange: [-give / 2, 0, travel, travel + give / 2], extrapolate: "clamp" });
  const scaleY = scroll.interpolate({ inputRange, outputRange: [SQUISHED / thumb, 1, 1, SQUISHED / thumb], extrapolate: "clamp" });
  const follow = scroll.interpolate({ inputRange: [0, range], outputRange: [0, travel], extrapolate: "clamp" });
  return <>
    {flinging && <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill} onTouchStart={() => stopFling(fling)} />}
    <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.thumb, { top: top + INSET, height: thumb, opacity, transform: [{ translateY }, { scaleY }] }]}>
      <Animated.View style={[styles.pill, {
        width: grip.interpolate({ inputRange: [0, 1], outputRange: [4, 8] }),
        backgroundColor: grip.interpolate({ inputRange: [0, 1], outputRange: ["rgba(235, 235, 235, 0.45)", "rgba(235, 235, 235, 0.8)"] }),
      }]} />
    </Animated.View>
    {list && <GestureDetector gesture={pan}>
      <Animated.View collapsable={false} pointerEvents={grabbable ? "auto" : "none"} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={[styles.grab, { top: top + INSET - GRAB / 2, height: thumb + GRAB, transform: [{ translateY: follow }] }]} />
    </GestureDetector>}
  </>;
}

const styles = StyleSheet.create({
  // Widens leftward from the screen edge when grabbed, staying a pill.
  thumb: { position: "absolute", right: 3, alignItems: "flex-end" },
  pill: { flex: 1, borderRadius: 4 },
  grab: { position: "absolute", right: 0, width: GRAB },
});
