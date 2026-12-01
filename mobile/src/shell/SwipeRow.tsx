import { useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { Easing, interpolate, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { Icon, type IconName } from "../Icons";
import { colors, fonts, haptic, rubberBand, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";
import { morph, useFluid } from "./fluid";
import { usePageGesture } from "./gestures";

export type SwipeAction = { icon: IconName; label: string; run: () => void; tone: keyof typeof tones };
/** Each side's actions, outermost first: the outermost is what a full swipe does. */
export type Swipes = { start?: SwipeAction[]; end?: SwipeAction[] };

/** The app's own palette: the full-swipe action in desktop's amber, the rest a shade up from black. */
const tones = {
  primary: { fill: colors.accent, ink: colors.accentInk },
  secondary: { fill: "#2a2a2a", ink: colors.text },
  remove: { fill: colors.destructive, ink: colors.error },
};

const BUTTON = 44;
const GAP = 10;
const ICON = 18;
/** How far a side opens to show `count` buttons. */
const opened = (count: number) => {
  "worklet";
  return count * BUTTON + (count + 1) * GAP;
};
/** Where a full swipe acts: the outermost button has grown across this much of the row. */
const fullAt = (width: number, count: number) => {
  "worklet";
  return Math.max(opened(count) + 72, width * 0.5);
};

/** The row that's swiped open, so opening another closes it. */
let openRow: { token: object; close: () => void } | null = null;

/**
 * A row you swipe to act on. Drag it aside and round buttons show behind it, outermost first; let
 * go partway and it stays open for a tap. Keep pulling and the outermost stretches across the
 * uncovered strip while the others shrink away; once it fills it, it names what it will do, the
 * phone ticks, and letting go does it.
 */
export function SwipeRow({ swipes, children, enabled = true }: {
  /** Read when a swipe starts, so the actions always match the song's current state. */
  swipes?: () => Swipes;
  children: ReactNode;
  enabled?: boolean;
}) {
  const page = usePageGesture();
  const x = useSharedValue(0);
  const armed = useSharedValue(0);
  const rowWidth = useSharedValue(0);
  // Read on the UI thread, so the row tracks the finger without waiting on JavaScript.
  const counts = useSharedValue({ start: -1, end: -1, startRemoves: false, endRemoves: false });
  const base = useSharedValue(0);
  /** Which side's outermost action a release would run: 1 start, -1 end, 0 none. */
  const armedSide = useSharedValue(0);
  const touching = useSharedValue(false);
  const [actions, setActions] = useState<Swipes | null>(null);
  const [isOpen, setOpen] = useState(false);
  const token = useRef({}).current;
  const current = useRef<Swipes | null>(null);

  // The buttons are built as the finger lands, frames before a swipe can start, so none pops in.
  const prepare = () => {
    if (openRow && openRow.token !== token) openRow.close();
    if (current.current) return;
    const sides = swipes!();
    current.current = sides;
    counts.set({ start: sides.start?.length ?? 0, end: sides.end?.length ?? 0, startRemoves: sides.start?.[0]?.tone === "remove", endRemoves: sides.end?.[0]?.tone === "remove" });
    setActions(sides);
  };
  // Only once the row is back at rest with no finger on it, so nothing vanishes in view.
  const hide = () => {
    if (x.get() !== 0 || touching.get()) return;
    current.current = null;
    counts.set({ start: -1, end: -1, startRemoves: false, endRemoves: false });
    setActions(null);
    setOpen(false);
  };
  const settle = (to: number, velocity = 0) => {
    x.set(withSpring(to, { ...springs.release, velocity }, done => { if (done && to === 0) scheduleOnRN(hide); }));
  };
  const close = () => {
    if (openRow?.token === token) openRow = null;
    setOpen(false);
    settle(0);
  };
  const act = (action: SwipeAction) => {
    if (action.tone === "remove") haptic.remove(); else haptic.tap();
    action.run();
  };
  const run = (action: SwipeAction) => { close(); act(action); };
  const fire = (side: number) => {
    const action = (side > 0 ? current.current?.start : current.current?.end)?.[0];
    if (openRow?.token === token) openRow = null;
    setOpen(false);
    if (action) act(action);
  };
  // A removed row is gone by then; one still here (the removal failed) comes back.
  const comeBack = () => setTimeout(() => settle(0), 1500);
  const opens = () => { openRow = { token, close }; setOpen(true); };
  const arming = (on: boolean) => { if (on) haptic.firm(); else haptic.tick(); };

  const pan = usePanGesture({
    enabled: enabled && !!swipes,
    activeOffsetX: [-14, 14],
    failOffsetY: [-10, 10],
    block: page ?? undefined,
    onBegin: () => {
      "worklet";
      touching.set(true);
      scheduleOnRN(prepare);
    },
    onActivate: () => {
      "worklet";
      base.set(x.get());
    },
    onUpdate: event => {
      "worklet";
      const raw = base.get() + event.translationX;
      const count = Math.max(0, raw > 0 ? counts.get().start : counts.get().end);
      const width = rowWidth.get();
      // The row follows the finger across most of the screen, then gives less and less.
      const free = width * 0.85;
      const travel = !count ? rubberBand(raw, 40)
        : Math.abs(raw) <= free ? raw : Math.sign(raw) * (free + rubberBand(Math.abs(raw) - free, width - free));
      x.set(travel);
      const next = count && Math.abs(travel) >= fullAt(width, count) ? Math.sign(travel) : 0;
      if (next !== armedSide.get()) {
        armedSide.set(next);
        armed.set(withSpring(next ? 1 : 0, springs.snappy));
        scheduleOnRN(arming, next !== 0);
      }
    },
    onDeactivate: event => {
      "worklet";
      const side = armedSide.get();
      armedSide.set(0);
      const now = x.get();
      if (side && !event.canceled && (side > 0 ? counts.get().startRemoves : counts.get().endRemoves)) {
        // Its label stays as the row leaves; a row that comes back lets it go then.
        armed.set(withDelay(1500, withTiming(0, { duration: 200 })));
        // Removing carries the row off the side before it leaves the list, rather than snapping it back first.
        x.set(withTiming(side * rowWidth.get(), { duration: 180, easing: Easing.in(Easing.quad) }, done => {
          if (done) { scheduleOnRN(fire, side); scheduleOnRN(comeBack); }
        }));
        return;
      }
      armed.set(withSpring(0, springs.snappy));
      if (side && !event.canceled) {
        // The pill shrinks back with the row as the action runs.
        x.set(withSpring(0, { ...springs.release, velocity: event.velocityX }, done => { if (done) scheduleOnRN(hide); }));
        scheduleOnRN(fire, side);
        return;
      }
      const count = Math.max(0, now > 0 ? counts.get().start : counts.get().end);
      const reach = count ? opened(count) : 0;
      // Opens when pulled past half its buttons, or flicked open; a flick back closes it.
      const flung = Math.sign(event.velocityX) === Math.sign(now) && Math.abs(event.velocityX) > 400;
      const back = Math.sign(event.velocityX) === -Math.sign(now) && Math.abs(event.velocityX) > 400;
      const open = reach > 0 && !back && (Math.abs(now) > reach / 2 || flung);
      const to = open ? Math.sign(now) * reach : 0;
      if (open) scheduleOnRN(opens);
      x.set(withSpring(to, { ...springs.release, velocity: event.velocityX }, done => { if (done && to === 0) scheduleOnRN(hide); }));
    },
    onFinalize: () => {
      "worklet";
      touching.set(false);
      if (armedSide.get()) { armedSide.set(0); armed.set(withSpring(0, springs.snappy)); }
      // A touch that never became a swipe takes its unseen buttons away again.
      if (x.get() === 0) scheduleOnRN(hide);
    },
  });

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

  if (!swipes) return <>{children}</>;
  return (
    <GestureDetector gesture={pan}>
      <View collapsable={false} style={styles.frame} onLayout={event => rowWidth.set(event.nativeEvent.layout.width)}>
        {actions && <Sides actions={actions} x={x} armed={armed} rowWidth={rowWidth} run={run} />}
        <Animated.View style={rowStyle}>
          {children}
          {/* While open, touching the row closes it rather than playing the song. */}
          {isOpen && <Pressable accessibilityLabel="Close actions" style={StyleSheet.absoluteFill} onPress={close} />}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

type SideProps = { actions: SwipeAction[]; sign: 1 | -1; x: SharedValue<number>; speed: SharedValue<number>; armed: SharedValue<number>; rowWidth: SharedValue<number>; run: (action: SwipeAction) => void };

/**
 * Both sides' buttons, built only while a swipe is on: a list holds many rows, and each tracking
 * its speed all the time would cost every row, every frame, for nothing.
 */
function Sides({ actions, ...props }: Omit<SideProps, "actions" | "sign" | "speed"> & { actions: Swipes }) {
  /** How fast the row moves: the buttons give with it, and settle into their shapes when it stops. */
  const speed = useFluid(props.x);
  return <>
    {actions.start && <Side {...props} actions={actions.start} sign={1} speed={speed} />}
    {actions.end && <Side {...props} actions={actions.end} sign={-1} speed={speed} />}
  </>;
}

/** One side's buttons, outermost at the edge, laid out across the strip the row uncovers. */
function Side(props: SideProps) {
  return <View pointerEvents="box-none" style={[styles.side, props.sign > 0 ? styles.start : styles.end]}>
    {props.actions.map((action, index) => <Button key={action.label} {...props} action={action} index={index} />)}
  </View>;
}

function Button({ action, index, actions, sign, x, speed, armed, rowWidth, run }: SideProps & { action: SwipeAction; index: number }) {
  const count = actions.length;
  const outer = index === 0;
  const tone = tones[action.tone];
  /** How far past its buttons the strip is stretched toward a full swipe, 0 to 1. */
  const stretch = (shown: number) => {
    "worklet";
    const reach = opened(count);
    return interpolate(shown, [reach, fullAt(rowWidth.get(), count)], [0, 1], "clamp");
  };
  const slot = useAnimatedStyle(() => {
    const shown = Math.max(0, sign * x.get());
    // Grows in as the row uncovers its place, then (all but the outermost) shrinks away.
    const edge = GAP + index * (BUTTON + GAP) + BUTTON;
    const grow = interpolate(shown, [edge - BUTTON, edge], [0, 1], "clamp");
    const t = stretch(shown);
    if (!outer) return { width: BUTTON * (1 - t), opacity: grow * (1 - t), transform: [{ scale: (0.4 + grow * 0.6) * (1 - t * 0.6) }] };
    // The outermost fills the strip the others leave, up to the row's edge.
    const others = (count - 1) * (GAP + BUTTON * (1 - t));
    const width = Math.max(BUTTON, shown - 2 * GAP - others);
    return { width, opacity: grow, transform: [{ scale: (0.4 + grow * 0.6) * (1 + armed.get() * 0.04) }] };
  });
  // Armed, the icon slides to the pill's leading side and the label comes out after it.
  const icon = useAnimatedStyle(() => {
    if (!outer) return {};
    const shown = Math.max(0, sign * x.get());
    const others = (count - 1) * (GAP + BUTTON * (1 - stretch(shown)));
    const width = Math.max(BUTTON, shown - 2 * GAP - others);
    return { transform: [{ translateX: (width - BUTTON) / 2 * (1 - armed.get()) }] };
  });
  // Liquid while the row moves, the inner ones (further from the finger) a little more.
  const shape = useAnimatedStyle(() => morph(speed.get() * (1 + index * 0.35), BUTTON, outer ? 0.7 : 1, !outer));
  const label = useAnimatedStyle(() => ({ opacity: armed.get(), transform: [{ translateX: (1 - armed.get()) * -10 }] }));
  return <Animated.View style={[styles.slot, slot]}>
    <Animated.View style={[styles.button, outer ? styles.pill : styles.round, { backgroundColor: tone.fill }, shape]}>
      <Touchable accessibilityRole="button" accessibilityLabel={action.label} haptic={null} scale={0.92} onPress={() => run(action)} style={styles.press}>
        <Animated.View style={[styles.icon, icon]}><Icon name={action.icon} size={ICON} color={tone.ink} optical /></Animated.View>
        {outer && <Animated.Text numberOfLines={1} style={[styles.label, { color: tone.ink }, label]}>{action.label}</Animated.Text>}
      </Touchable>
    </Animated.View>
  </Animated.View>;
}

const styles = StyleSheet.create({
  frame: { overflow: "hidden" },
  side: { position: "absolute", top: 0, bottom: 0, flexDirection: "row", alignItems: "center", gap: GAP, paddingHorizontal: GAP },
  start: { left: 0 },
  // Outermost first, so the end side lays out from the right edge inward.
  end: { right: 0, flexDirection: "row-reverse" },
  slot: { height: BUTTON, alignItems: "center", justifyContent: "center" },
  // The others keep their circle and shrink by scale as their slot closes.
  round: { width: BUTTON },
  pill: { width: "100%" },
  button: { height: BUTTON, borderRadius: BUTTON / 2, borderCurve: "continuous", overflow: "hidden" },
  press: { flex: 1, flexDirection: "row", alignItems: "center" },
  icon: { width: BUTTON, height: BUTTON, alignItems: "center", justifyContent: "center" },
  label: { flexShrink: 1, marginLeft: -4, paddingRight: 16, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "600" },
});
