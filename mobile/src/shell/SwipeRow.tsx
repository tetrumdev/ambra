import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { Easing, interpolate, useAnimatedStyle, useSharedValue, withDelay, withSequence, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { Icon, type IconName } from "../Icons";
import { colors, fonts, haptic, rubberBand, springs, textSize } from "../theme";
import { Touchable, type RowLeave } from "../Touchable";
import { morph, useFluid } from "./fluid";
import { usePageGesture } from "./gestures";

/** `run` may resolve to whether it worked: a removal that didn't brings its row back. */
export type SwipeAction = { icon: IconName; label: string; run: () => unknown; tone: keyof typeof tones };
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

/** How far a side's buttons are pulled past showing, 0 to 1: the outermost then fills the strip. */
const stretchOf = (shown: number, width: number, count: number) => {
  "worklet";
  return interpolate(shown, [opened(count), fullAt(width, count)], [0, 1], "clamp");
};
/** The outermost button's width with `shown` points uncovered: it fills the strip the others leave. */
const outerWidth = (shown: number, width: number, count: number) => {
  "worklet";
  const others = (count - 1) * (GAP + BUTTON * (1 - stretchOf(shown, width, count)));
  return Math.max(BUTTON, shown - 2 * GAP - others);
};
/** A removal under way: which button goes, its width as it started, and where the row was. */
type Leaving = { side: number; index: number; full: number; from: number };
const staying: Leaving = { side: 0, index: -1, full: 0, from: 0 };
const knock = () => haptic.remove();

/** The row that's swiped open, so opening another closes it. */
let openRow: { token: object; close: () => void } | null = null;

/**
 * A row you swipe to act on. Drag it aside and round buttons show behind it, outermost first; let
 * go partway and it stays open for a tap. Keep pulling and the outermost stretches across the
 * uncovered strip while the others shrink away; once it fills it, it names what it will do, the
 * phone ticks, and letting go does it. Removing snaps the button shut into a circle as if on a
 * rubber band; the knock sends it and the row flying off, and the gap folds closed behind them.
 */
export function SwipeRow({ swipes, children, enabled = true, identity, leaveRef }: {
  /** Read when a swipe starts, so the actions always match the song's current state. */
  swipes?: () => Swipes;
  children: ReactNode;
  enabled?: boolean;
  /** What the row shows. A list can hand a removed row's place to another song; it comes back for it. */
  identity?: string;
  /** Filled with how to take the row away, for a removal chosen elsewhere (its menu). */
  leaveRef?: { current: RowLeave | null };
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
  const leaving = useSharedValue(staying);
  /** The leaving button snapping shut, 0 to 1. */
  const snap = useSharedValue(0);
  /** The knock as it shuts, squashing it for a moment. */
  const impact = useSharedValue(0);
  /** The row folding away once it has gone, 0 to 1. */
  const fold = useSharedValue(0);
  const rowHeight = useSharedValue(0);
  const [removing, setRemoving] = useState(false);
  const [actions, setActions] = useState<Swipes | null>(null);
  const [isOpen, setOpen] = useState(false);
  const token = useRef({}).current;
  const current = useRef<Swipes | null>(null);
  /** A removal chosen from the row's menu, run once the row has gone. */
  const pending = useRef<(() => unknown) | null>(null);
  /** What the row showed when it was taken away, while it's away. */
  const removedAs = useRef<string | undefined | null>(null);
  /** Taken away with its neighbours (Clear): they all go together, whatever moves between them. */
  const inBatch = useRef(false);
  const shows = useRef(identity);
  useLayoutEffect(() => { shows.current = identity; });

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
  /** The row has gone from view: the removal runs now, and the row stays away unless it fails. */
  const removed = (side: number, index: number) => {
    const work = index < 0 ? pending.current : (side > 0 ? current.current?.start : current.current?.end)?.[index]?.run;
    pending.current = null;
    if (!work) { comeBack(); return; }
    let result: unknown;
    try { result = work(); } catch { comeBack(); return; }
    const as = removedAs.current;
    Promise.resolve(result).then(ok => {
      if (ok === false) { comeBack(); return; }
      // Worked, yet the list still shows the song after a good while: it really is still there.
      setTimeout(() => { if (removedAs.current === as) comeBack(); }, 6000);
    }, comeBack);
  };
  const fire = (side: number) => {
    const action = (side > 0 ? current.current?.start : current.current?.end)?.[0];
    if (openRow?.token === token) openRow = null;
    setOpen(false);
    if (action) act(action);
  };
  const beginRemoval = () => { removedAs.current = shows.current; setRemoving(true); };
  /** A removal that didn't happen: the row slides back in from where it went and opens its place again. */
  const comeBack = () => {
    if (removedAs.current === null) return;
    removedAs.current = null;
    inBatch.current = false;
    leaving.set(staying);
    snap.set(0);
    armed.set(0);
    fold.set(withSpring(0, springs.settle));
    setRemoving(false);
    settle(0);
  };
  // The list gave this row's place to another song (a duplicate moving up): that one shows.
  useLayoutEffect(() => { if (removedAs.current !== null && !inBatch.current && removedAs.current !== identity) comeBack(); });
  /** Takes the row away for the `index`th button on `side` (1 start, -1 end). */
  const leave = (side: number, index: number, closeGap = true, delay = 0) => {
    "worklet";
    const width = rowWidth.get();
    const from = x.get();
    const count = Math.max(1, side > 0 ? counts.get().start : counts.get().end);
    const full = index === 0 ? outerWidth(side * from, width, count) : BUTTON;
    leaving.set({ side, index, full, from });
    armed.set(withTiming(0, { duration: 120 }));
    scheduleOnRN(beginRemoval);
    const reach = full - BUTTON;
    const snapSeconds = Math.min(0.19, 0.06 + reach * 0.0006);
    const fly = () => {
      "worklet";
      // A removal from the menu had its haptic as it was chosen.
      if (index >= 0) scheduleOnRN(knock);
      impact.set(withSequence(withTiming(1, { duration: 60, easing: Easing.out(Easing.quad) }), withSpring(0, springs.bouncy)));
      // The snap's speed as it shuts carries on into the flight.
      const speed = Math.max(1400, reach > 4 ? reach * 3 / snapSeconds : 0);
      const flight = withSpring(side * width * 1.3, { damping: 24, stiffness: 150, mass: 1, velocity: side * speed, overshootClamping: true }, done => {
        if (done && !closeGap) scheduleOnRN(removed, side, index);
      });
      x.set(delay ? withDelay(delay, flight) : flight);
      if (closeGap) fold.set(withDelay(delay + 110, withSpring(1, springs.settle, done => {
        if (done) scheduleOnRN(removed, side, index);
      })));
    };
    if (reach <= 4) { snap.set(1); fly(); return; }
    snap.set(withTiming(1, { duration: snapSeconds * 1000, easing: Easing.in(Easing.cubic) }, done => { if (done) fly(); }));
  };
  const run = (action: SwipeAction) => {
    const sides = current.current;
    const side = sides?.start?.includes(action) ? 1 : -1;
    if (action.tone !== "remove") { close(); act(action); return; }
    if (openRow?.token === token) openRow = null;
    setOpen(false);
    scheduleOnUI(leave, side, (side > 0 ? sides?.start : sides?.end)?.indexOf(action) ?? 0);
  };
  useLayoutEffect(() => {
    if (leaveRef) leaveRef.current = (run, options) => { pending.current = run; inBatch.current = options?.fold === false; scheduleOnUI(leave, -1, -1, options?.fold ?? true, options?.delay ?? 0); };
  });
  const opens = () => { openRow = { token, close }; setOpen(true); };
  const arming = (on: boolean) => { if (on) haptic.firm(); else haptic.tick(); };

  const pan = usePanGesture({
    enabled: enabled && !!swipes && !removing,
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
        leave(side, 0);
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
  // A cap rather than a height, so a row at rest sizes itself.
  const frameStyle = useAnimatedStyle(() => ({ maxHeight: fold.get() > 0 && rowHeight.get() > 0 ? rowHeight.get() * (1 - fold.get()) : 100000 }));

  const frame = (
      <Animated.View collapsable={false} style={[styles.frame, frameStyle]} onLayout={event => rowWidth.set(event.nativeEvent.layout.width)}>
        {actions && <Sides actions={actions} x={x} armed={armed} rowWidth={rowWidth} leaving={leaving} snap={snap} impact={impact} run={run} />}
        <Animated.View style={rowStyle} onLayout={event => rowHeight.set(event.nativeEvent.layout.height)}>
          {children}
          {/* While open, touching the row closes it rather than playing the song. */}
          {isOpen && <Pressable accessibilityLabel="Close actions" style={StyleSheet.absoluteFill} onPress={close} />}
        </Animated.View>
      </Animated.View>
  );
  return swipes ? <GestureDetector gesture={pan}>{frame}</GestureDetector> : frame;
}

type SideProps = {
  actions: SwipeAction[]; sign: 1 | -1; x: SharedValue<number>; speed: SharedValue<number>; armed: SharedValue<number>; rowWidth: SharedValue<number>;
  leaving: SharedValue<Leaving>; snap: SharedValue<number>; impact: SharedValue<number>; run: (action: SwipeAction) => void;
};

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

function Button({ action, index, actions, sign, x, speed, armed, rowWidth, leaving, snap, impact, run }: SideProps & { action: SwipeAction; index: number }) {
  const count = actions.length;
  const outer = index === 0;
  const tone = tones[action.tone];
  /** This button's width now: snapping shut into a circle while it leaves. */
  const widthOf = (shown: number) => {
    "worklet";
    const gone = leaving.get();
    if (gone.side === sign && gone.index === index) return gone.full + (BUTTON - gone.full) * snap.get();
    if (gone.side === sign) shown = sign * gone.from;
    return outer ? outerWidth(shown, rowWidth.get(), count) : BUTTON;
  };
  const slot = useAnimatedStyle(() => {
    const shown = Math.max(0, sign * x.get());
    const gone = leaving.get();
    if (gone.side === sign && gone.index === index) {
      // Its edge by the row stays put as the far end snaps in; then it rides off with the row.
      const width = widthOf(shown);
      const squash = impact.get();
      return { width, opacity: 1, transform: [{ translateX: sign * (gone.full - width) + x.get() - gone.from }, { scaleX: 1 - squash * 0.22 }, { scaleY: 1 + squash * 0.16 }] };
    }
    if (gone.side === sign) {
      // The buttons left behind keep their places and shrink away as the row goes.
      const away = interpolate(Math.abs(x.get() - gone.from), [0, 90], [0, 1], "clamp");
      const width = outer ? widthOf(shown) : BUTTON * (1 - stretchOf(sign * gone.from, rowWidth.get(), count));
      return { width, opacity: 1 - away, transform: [{ scale: 1 - away * 0.5 }] };
    }
    // Grows in as the row uncovers its place, then (all but the outermost) shrinks away.
    const edge = GAP + index * (BUTTON + GAP) + BUTTON;
    const grow = interpolate(shown, [edge - BUTTON, edge], [0, 1], "clamp");
    const t = stretchOf(shown, rowWidth.get(), count);
    if (!outer) return { width: BUTTON * (1 - t), opacity: grow * (1 - t), transform: [{ scale: (0.4 + grow * 0.6) * (1 - t * 0.6) }] };
    return { width: widthOf(shown), opacity: grow, transform: [{ scale: (0.4 + grow * 0.6) * (1 + armed.get() * 0.04) }] };
  });
  // Armed, the icon slides to the pill's leading side and the label comes out after it.
  const icon = useAnimatedStyle(() => {
    if (!outer) return {};
    const width = widthOf(Math.max(0, sign * x.get()));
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
