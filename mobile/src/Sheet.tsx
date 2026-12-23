import { createContext, useCallback, useContext, useEffect, useRef, useMemo, useState, type ComponentProps, type ComponentRef, type ReactNode } from "react";
import { BlurView } from "expo-blur";
import { BackHandler, Platform, Pressable, StyleSheet, View, useAnimatedValue, useWindowDimensions, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { FlatList, GestureDetector, ScrollView, usePanGesture, type PanGesture } from "react-native-gesture-handler";
import Animated, { Easing, cancelAnimation, interpolate, useAnimatedKeyboard, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import Svg, { Circle, Defs, RadialGradient, Stop } from "react-native-svg";
import { morphSheet, useFluid, useLag } from "./shell/fluid";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { ListScrollbar, ScrollbarBlocks, useScrollFrame } from "./ListScrollbar";
import { coverWithSheet, previewUncover as previewAppUncover, SettledContext } from "./shell/chrome";
import { colors, fill, glass, haptic, motion, radius, rubberBand, space, springs } from "./theme";

/**
 * iOS frosts the sheet over the receding app. Android's blur needs a separate target view and
 * costs a pass per frame on mid-range phones, so there the sheet is a solid lifted layer instead.
 */
const FROSTED = Platform.OS === "ios";
/** Material below the sheet, so pulling it up past its height never shows a gap. */
const OVERDRAW = 240;
/**
 * Opened from a point (`origin`), a soft rim of light ripples out of it to the screen's far corner
 * as the sheet rises. Eased out hard, so it pours out fast and settles slowly. The sheet itself
 * isn't clipped to the circle: on iOS that drew its contents coarse and without their blur until
 * the circle had opened fully.
 */
const REVEAL = { duration: 640, easing: Easing.bezier(0.2, 0.9, 0.25, 1) };
/** The circle the ripple starts as: about the size of the pill it comes out of. */
const REVEAL_START = 22;
/** The rim is drawn on a circle this much wider than the opening, so its glow falls both sides of the edge. */
const RIM_SPREAD = 1.08;
const RIM_EDGE = 1 / RIM_SPREAD;
/** The rim is drawn this small and scaled up: it is only soft light, and drawn screen-sized it would be a huge bitmap. */
const RIM_SIZE = 160;
/** The rim's light across its width: eased in from inside, brightest on the edge, gone just past it. */
const RIM_STOPS = [
  { offset: RIM_EDGE - 0.16, opacity: 0 },
  { offset: RIM_EDGE - 0.08, opacity: 0.05 },
  { offset: RIM_EDGE - 0.025, opacity: 0.16 },
  { offset: RIM_EDGE, opacity: 0.3 },
  { offset: RIM_EDGE + 0.025, opacity: 0.12 },
  { offset: 1, opacity: 0 },
];

/** A plain JS function, so the UI-thread drag can hand it back to JavaScript. */
const tickHaptic = () => haptic.tick();

/**
 * Where the sheet is, for something drawn with it above the dimmed app: `shown` runs 0 to 1 as
 * it rises, `drag` is how far a finger has pulled it down, `height` how tall it stands.
 */
export type SheetMotion = { shown: SharedValue<number>; drag: SharedValue<number>; height: SharedValue<number> };

/** The sheet's drag, and how far its list is scrolled, so a list at its top hands a pull down to the sheet. */
/** How far a soft body riding the sheet would trail its edge (points): see `useTrail`. */
const SheetSpeed = createContext<SharedValue<number> | null>(null);
/** Of that trail, how much the content shows: enough to read as soft, not as loose. */
const TRAIL = 0.3;
/**
 * Something on a sheet trailing its edge as it rises or falls, `amount` times the sheet's own
 * give (further down a sheet, more), then jiggling into place: the sheet moves like a soft body.
 */
export function useTrail(amount: number) {
  const lag = useContext(SheetSpeed);
  return useAnimatedStyle(() => ({ transform: [{ translateY: lag ? Math.max(-40, Math.min(40, lag.get() * TRAIL * amount)) : 0 }] }));
}

const SheetScroll = createContext<{ pan: PanGesture; onScrolled: (offset: number) => void } | null>(null);

/**
 * Scrolled down, a swipe down scrolls the list back; at the top, it pulls the sheet away instead.
 * Once scrolled it bounces at its ends as iOS lists do; back at rest at the top it stops bouncing,
 * so the next pull down there moves the sheet rather than stretching the list.
 */
function useSheetScroll<P extends {
  onScroll?: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null;
  onMomentumScrollEnd?: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null;
  onScrollEndDrag?: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null;
  bounces?: boolean;
}>(props: P, front = true) {
  const sheet = useContext(SheetScroll);
  /** How far this list is scrolled, which the sheet goes by while it is the one in front. */
  const at = useRef(0);
  useEffect(() => { if (front) sheet?.onScrolled(at.current); }, [front, sheet]);
  const [bouncy, setBouncy] = useState(false);
  const rest = (event: NativeSyntheticEvent<NativeScrollEvent>) => { if (event.nativeEvent.contentOffset.y <= 0.5) setBouncy(false); };
  return {
    simultaneousWith: sheet?.pan,
    disallowInterruption: false,
    bounces: props.bounces !== false && bouncy,
    scrollEventThrottle: 16,
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      at.current = offset;
      if (front) sheet?.onScrolled(offset);
      if (offset > 0.5) setBouncy(true);
      props.onScroll?.(event);
    },
    onMomentumScrollEnd: (event: NativeSyntheticEvent<NativeScrollEvent>) => { rest(event); props.onMomentumScrollEnd?.(event); },
    onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Let go past the top, it springs back as momentum, which ends in onMomentumScrollEnd.
      if (!event.nativeEvent.velocity?.y && event.nativeEvent.contentOffset.y >= 0) rest(event);
      props.onScrollEndDrag?.(event);
    },
  };
}

/** A sheet's scrolling content, with the app's scrollbar unless told to hide one; see useSheetScroll. */
export function SheetScrollView({ style, ...props }: ComponentProps<typeof ScrollView>) {
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const scroll = useAnimatedValue(0);
  const bar = useScrollFrame();
  const sheetScroll = useSheetScroll({ ...props, onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => { scroll.setValue(event.nativeEvent.contentOffset.y); props.onScroll?.(event); } });
  if (props.showsVerticalScrollIndicator === false) return <ScrollView style={style} {...props} {...sheetScroll} />;
  return <View style={[styles.scrollArea, style]}>
    <ScrollView ref={list} {...props} {...sheetScroll} style={styles.scrollArea} showsVerticalScrollIndicator={false}
      onLayout={event => { bar.onLayout(event); props.onLayout?.(event); }}
      onContentSizeChange={(width, height) => { bar.onContentSizeChange(width, height); props.onContentSizeChange?.(width, height); }} />
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} />
  </View>;
}

/** A sheet's scrolling list; see useSheetScroll. `front`: the one showing, where a sheet has several. */
export function SheetFlatList<T>({ front = true, ...props }: ComponentProps<typeof FlatList<T>> & { front?: boolean }) {
  const scroll = useSheetScroll(props, front);
  return <FlatList<T> {...props} {...scroll} />;
}

/**
 * A black sheet that rises over everything while the app behind it recedes. It follows a drag
 * anywhere on it: down it travels with the finger and drops away when flicked or pulled far enough;
 * up it stretches against growing resistance and springs back. A list inside keeps the drag while
 * it can scroll back up (see useSheetScroll). Children get `close` so a choice can dismiss it in the
 * same motion.
 */
export function Sheet({ label, onClose, grip, children, tall = false, behind, dock, still = false, reserve = 0, recede = true, returningCard = false, origin: from }: {
  label: string;
  onClose: () => void;
  /** Header content beside the handle, also a place to drag the sheet from. */
  grip?: ReactNode;
  children: (close: () => void) => ReactNode;
  /** Fixed near full height, for lists. */
  tall?: boolean;
  /** Drawn over the dimmed app, under the sheet, moving with it (a held song lifted above its menu). */
  behind?: (motion: SheetMotion) => ReactNode;
  /** Floats on its own just above the keyboard while it's up (a field being typed in); the sheet then stays put under the keyboard. */
  dock?: (close: () => void) => ReactNode;
  /** Stays put when the keyboard comes up; what's typed in rides it on its own. */
  still?: boolean;
  /** Room kept clear above the sheet, for what `behind` floats there. */
  reserve?: number;
  /** Push the app back a step while open. Off where something floats in place over the app. */
  recede?: boolean;
  /** A menu choice returns a thumbnail to its card before the sheet unmounts. */
  returningCard?: boolean;
  /** Where on screen the sheet ripples out from as it opens, instead of rising from the bottom. */
  origin?: { x: number; y: number };
  /** Accepted for older callers; every sheet now looks the same. */
  variant?: "sheet" | "menu";
}) {
  const insets = useSafeAreaInsets();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  // With Reduce Motion it simply rises, as every other sheet does.
  const origin = useReducedMotion() ? undefined : from;
  /** The ripple's opening, 0 to 1; always 1 for a sheet that rises. */
  const reveal = useSharedValue(origin ? 0 : 1);
  const height = useSharedValue(screenHeight);
  const shown = useSharedValue(0);
  const drag = useSharedValue(0);
  /** Risen and at rest: lists inside fill in only now, so building rows never stutters the rise. */
  const [settled, setSettled] = useState(false);
  // The drag runs on the UI thread, so the sheet follows the finger even while JavaScript is busy
  // (its list filling in, a session update); its state lives in shared values for that reason.
  const closing = useSharedValue(false);
  const previewUncover = (progress: number) => { "worklet"; if (recede) previewAppUncover(progress); };
  /** Closed by a swipe, a tap outside or Back, so a finger can still catch it on the way down. */
  const catchable = useSharedValue(false);
  /** Where the sheet was when this drag caught it. */
  const base = useSharedValue(0);
  const passed = useSharedValue(false);
  const scrolled = useSharedValue(0);
  /** The drag started on the header, which always moves the sheet, however far the list is scrolled. */
  const fromGrip = useSharedValue(false);
  const gripHeight = useSharedValue(0);
  /** This drag belongs to the list: it started scrolled down, or scrolled it. */
  const scrolling = useSharedValue(false);
  const uncover = useRef<() => void>(() => {});
  /** Let go and on its way out: touches pass through the fading backdrop to the app at once. */
  const [falling, setFalling] = useState(false);
  const release = useCallback(() => { uncover.current(); setFalling(true); }, []);
  const recover = useCallback(() => { uncover.current = recede ? coverWithSheet() : () => {}; setFalling(false); }, [recede]);

  // Rises once it knows its height: started earlier, it aims for the screen's height and jumps a
  // frame later (and so does a row floating above it).
  const risen = useRef(false);
  const rise = () => {
    // Closed before it ever measured: it stays down.
    if (risen.current || closing.get()) return;
    risen.current = true;
    // A frame on, once its views are up: started before them, the time they took to mount was skipped,
    // and the sheet (and a row lifted above it) began with a leap.
    requestAnimationFrame(() => {
      if (closing.get()) return;
      if (origin) reveal.set(withTiming(1, REVEAL));
      shown.set(withSpring(1, motion.sheetIn, done => { if (done) scheduleOnRN(setSettled, true); }));
    });
  };
  useEffect(() => {
    uncover.current = recede ? coverWithSheet() : () => {};
    return () => { uncover.current(); cancelAnimation(shown); cancelAnimation(drag); cancelAnimation(reveal); };
  }, [shown, drag, reveal, recede]);
  const finish = useCallback(() => { uncover.current(); onClose(); }, [onClose]);
  /**
   * Falls away on a spring that keeps a flick's speed; `chosen` closes for a choice, which can't be
   * caught back; `gentle` (tapped off, Back) goes at an easier pace, with no flick to keep up with.
   */
  const fallAway = useCallback((velocity: number, chosen: boolean, gentle = false) => {
    "worklet";
    if (closing.get()) return;
    closing.set(true);
    catchable.set(!chosen);
    scheduleOnRN(release);
    if (chosen && returningCard) {
      // The card uses the first 70% of this travel, then hands back to its source.
      // A fast exit spring used up that whole stretch in about a tenth of a second.
      shown.set(withTiming(0, { duration: 360, easing: Easing.linear }, done => { if (done) scheduleOnRN(finish); }));
      return;
    }
    // Convert finger velocity to the fraction of the remaining travel per second.
    const span = Math.max(1, height.get() + OVERDRAW - drag.get());
    shown.set(withSpring(0, { ...(gentle ? motion.sheetAway : motion.sheetOut), velocity: -Math.max(0, velocity) / span }, done => { if (done) scheduleOnRN(finish); }));
  }, [closing, catchable, release, height, drag, shown, finish, returningCard]);
  const close = useCallback(() => fallAway(0, true), [fallAway]);
  const dismiss = useCallback(() => fallAway(0, false, true), [fallAway]);
  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => { dismiss(); return true; });
    return () => back.remove();
  }, [dismiss]);

  const threshold = () => { "worklet"; return Math.min(140, height.get() * 0.3); };
  const pan = usePanGesture({
    // No sooner than a row's sideways swipe (SwipeRow), or a slightly slanted swipe on one drags the sheet.
    activeOffsetY: [-10, 10],
    failOffsetX: [-24, 24],
    onBegin: event => { "worklet"; fromGrip.set(event.y <= gripHeight.get()); },
    onActivate: () => {
      "worklet";
      base.set(0);
      // Caught on its way down: it stops under the finger and follows it again from there.
      if (closing.get() && catchable.get()) {
        const travel = height.get() + OVERDRAW;
        const at = travel * (1 - shown.get()) + drag.get() * shown.get();
        cancelAnimation(shown);
        cancelAnimation(drag);
        closing.set(false);
        scheduleOnRN(recover);
        shown.set(1);
        drag.set(at);
        base.set(at);
        passed.set(at > threshold());
        scheduleOnRN(tickHaptic);
      }
      scrolling.set(!base.get() && !fromGrip.get() && scrolled.get() > 0.5);
    },
    onUpdate: event => {
      "worklet";
      if (closing.get()) return;
      if (scrolling.get() || (!base.get() && !fromGrip.get() && scrolled.get() > 0.5)) {
        if (!scrolling.get()) { scrolling.set(true); drag.set(0); previewUncover(0); }
        return;
      }
      const y = base.get() + event.translationY;
      drag.set(y >= 0 ? y : rubberBand(y, 120));
      previewUncover(Math.max(0, y) / Math.max(1, height.get()));
      const past = y > threshold();
      if (past !== passed.get()) {
        passed.set(past);
        scheduleOnRN(tickHaptic);
      }
    },
    onDeactivate: event => {
      "worklet";
      passed.set(false);
      if (scrolling.get()) { scrolling.set(false); return; }
      if (closing.get()) return;
      const y = base.get() + event.translationY;
      const flicked = event.translationY > 20 && event.velocityY > 650;
      // Caught and thrown back up, it returns even from far down.
      const thrownBack = event.velocityY < -500;
      if (!event.canceled && !thrownBack && (y > threshold() || flicked)) {
        fallAway(event.velocityY, false);
      } else {
        previewUncover(0);
        drag.set(withSpring(0, { ...springs.release, velocity: event.velocityY }));
      }
    },
    onFinalize: event => {
      "worklet";
      scrolling.set(false);
      if (event.canceled && !closing.get()) { previewUncover(0); drag.set(withSpring(0, springs.release)); }
    },
  });

  const sheetMotion = useMemo(() => ({ shown, drag, height }), [shown, drag, height]);
  const scrollContext = useMemo(() => ({ pan, onScrolled: (offset: number) => { scrolled.set(offset); } }), [pan, scrolled]);

  // A text field on the sheet raises the keyboard: the sheet rides up on it, in step with it,
  // rather than staying under it (a new playlist's name field showed only the keyboard).
  const keyboard = useAnimatedKeyboard();
  const rides = !dock && !still;
  // Dragged away, the sheet travels from where the finger left it to fully hidden.
  const top = useDerivedValue(() => (height.get() + OVERDRAW) * (1 - shown.get()) + drag.get() * shown.get()
    - (rides ? Math.max(0, keyboard.height.get() - insets.bottom) : 0));
  // Rising, falling or dragged, the sheet's edge gives with its motion and settles when it stops.
  const speed = useFluid(top);
  const sheetStyle = useAnimatedStyle(() => {
    const pull = drag.get();
    const { corner, scaleX } = morphSheet(speed.get(), radius.sheet);
    return {
      // The bottom corners stay below the viewport in the overdraw. Uniform radii let iOS
      // clip the blur and content together without rebuilding two masks on every frame.
      borderRadius: corner,
      transform: [
        { translateY: top.get() },
        // Pulled up past its height, it swells a touch, as if stretched.
        { scaleX: (pull < 0 ? 1 - pull / 2400 : 1) * scaleX },
      ],
    };
  });
  const dockStyle = useAnimatedStyle(() => ({ opacity: keyboard.height.get() > 0 ? 1 : 0, transform: [{ translateY: -keyboard.height.get() }] }));
  const lag = useLag(top);
  const bodyStyle = useAnimatedStyle(() => ({ transform: [{ translateY: Math.max(-40, Math.min(40, lag.get() * TRAIL)) }] }));
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: shown.get() * Math.min(1, reveal.get() * 1.6) * (1 - Math.min(1, Math.max(0, drag.get()) / Math.max(1, height.get()))),
  }));

  // The ripple: a circle centred on the origin, reaching the screen's farthest corner when open.
  const reach = origin ? Math.hypot(Math.max(origin.x, screenWidth - origin.x), Math.max(origin.y, screenHeight - origin.y)) + 2 : 1;
  const opening = (value: number) => {
    "worklet";
    const start = REVEAL_START / reach;
    return start + (1 - start) * value;
  };
  const rimStyle = useAnimatedStyle(() => {
    const value = reveal.get();
    return { opacity: interpolate(value, [0, 0.12, 0.55, 1], [0, 1, 0.75, 0], "clamp"), transform: [{ scale: opening(value) * reach * 2 * RIM_SPREAD / RIM_SIZE }] };
  });

  // `close` only runs from events; the compiler can't tell that a render-prop won't call it now.
  // Memoized so the sheet's own state (settling, falling) never rebuilds a long list inside it.
  // eslint-disable-next-line react-hooks/refs
  const content = useMemo(() => children(close), [children, close]);
  const maxHeight = screenHeight - insets.top - space.lg - reserve;
  return (
    // Touches pass through wherever the sheet and its backdrop aren't, so a falling sheet never holds up the app.
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Animated.View pointerEvents={falling ? "none" : "auto"} style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}>
        <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel={`Close ${label}`} onPress={dismiss} />
      </Animated.View>
      {behind?.(sheetMotion)}
      {sheet()}
      {/* eslint-disable-next-line react-hooks/refs -- `close` only runs from events, as with `children` */}
      {dock && <Animated.View style={[styles.dock, dockStyle]}>{dock(close)}</Animated.View>}
      {origin && <Animated.View pointerEvents="none" style={[styles.rim, { left: origin.x - RIM_SIZE / 2, top: origin.y - RIM_SIZE / 2 }, rimStyle]}>
          <Svg width={RIM_SIZE} height={RIM_SIZE}>
            <Defs>
              <RadialGradient id="rim" cx="50%" cy="50%" r="50%">
                {RIM_STOPS.map(stop => <Stop key={stop.offset} offset={stop.offset} stopColor={colors.text} stopOpacity={stop.opacity} />)}
              </RadialGradient>
            </Defs>
            <Circle cx="50%" cy="50%" r="50%" fill="url(#rim)" />
          </Svg>
        </Animated.View>}
    </View>
  );

  function sheet() {
    return (
      <Animated.View
        accessibilityViewIsModal
        accessibilityLabel={label}
        onAccessibilityEscape={dismiss}
        onLayout={event => { height.set(event.nativeEvent.layout.height - OVERDRAW); rise(); }}
        style={[styles.sheet, tall ? { height: maxHeight + OVERDRAW } : { maxHeight: maxHeight + OVERDRAW }, { paddingBottom: Math.max(insets.bottom, space.md) + OVERDRAW, marginBottom: -OVERDRAW }, sheetStyle]}
      >
        {FROSTED && <BlurView pointerEvents="none" tint="dark" intensity={60} style={StyleSheet.absoluteFill} />}
        <SettledContext.Provider value={settled}><SheetScroll.Provider value={scrollContext}><ScrollbarBlocks.Provider value={pan}><SheetSpeed.Provider value={lag}>
          <GestureDetector gesture={pan}><Animated.View collapsable={false} style={[styles.body, bodyStyle]}><View style={styles.grip} onLayout={event => { gripHeight.set(event.nativeEvent.layout.height); }}><View style={styles.handle} />{grip}</View>{content}</Animated.View></GestureDetector>
        </SheetSpeed.Provider></ScrollbarBlocks.Provider></SheetScroll.Provider></SettledContext.Provider>
      </Animated.View>
    );
  }
}

const styles = StyleSheet.create({
  backdrop: { backgroundColor: "rgba(0, 0, 0, 0.45)" },
  sheet: {
    position: "absolute",
    // Its side edges lie just off the screen: rows and their swipe actions run right to the phone's own.
    left: -StyleSheet.hairlineWidth,
    right: -StyleSheet.hairlineWidth,
    bottom: 0,
    backgroundColor: FROSTED ? glass.sheet : glass.solid,
    borderRadius: radius.sheet,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: fill.edge,
    paddingHorizontal: space.lg,
    overflow: "hidden",
    // Android draws a soft shadow from elevation where iOS lets the dimmed app show the edge.
    elevation: 24,
  },
  rim: { position: "absolute", width: RIM_SIZE, height: RIM_SIZE },
  dock: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.lg, paddingVertical: space.sm, backgroundColor: glass.solid, borderTopWidth: StyleSheet.hairlineWidth, borderColor: fill.edge },
  // Sizes as the ScrollView alone would: grows into room it's given, shrinks under a capped sheet.
  scrollArea: { flexGrow: 1, flexShrink: 1 },
  // Lets a tall sheet's list fill the room left under the grip.
  body: { flexShrink: 1, flexGrow: 1 },
  grip: { paddingBottom: 2 },
  handle: { width: 38, height: 5, borderRadius: 3, backgroundColor: fill.edge, alignSelf: "center", marginTop: 8, marginBottom: 8 },
});
