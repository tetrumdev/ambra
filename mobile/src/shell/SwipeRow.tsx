import { createContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Dimensions, PixelRatio, Pressable, StyleSheet, Text, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { BlendColor, Blur, Canvas, ColorMatrix, Group, ImageSVG, LinearGradient, Paint, Path, RoundedRect, Skia, rect, rrect, useSVG, vec } from "@shopify/react-native-skia";
import Animated, { Easing, interpolate, interpolateColor, useAnimatedStyle, useDerivedValue, useSharedValue, withDelay, withSequence, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { iconAsset, PACK_SCALE, type AssetName } from "../Icons";
import { colors, fonts, haptic, rubberBand, springs, textSize } from "../theme";
import type { RowLeave } from "../Touchable";
import { LOOSE_GEL, squish, useFluid } from "./fluid";
import { usePageGesture } from "./gestures";
import { claimTouch, noClaim, type TouchClaim } from "./touches";

/** `run` may resolve to whether it worked: a removal that didn't brings its row back. */
export type SwipeAction = { icon: AssetName; label: string; run: () => unknown; tone: keyof typeof tones };
/** Each side's actions, outermost first: the outermost is what a full swipe does, unless it's `secondary`, which only takes a tap. */
export type Swipes = { start?: SwipeAction[]; end?: SwipeAction[] };
/** How far the row around is swiped aside, for parts of it that step back while it moves. */
export const SwipeOffset = createContext<SharedValue<number> | null>(null);

/** The app's own palette: the full-swipe action in the accent, the rest a shade up from black. */
const tones = {
  primary: { fill: colors.accent, ink: colors.accentInk },
  secondary: { fill: "#2a2a2a", ink: colors.text },
  remove: { fill: colors.destructive, ink: colors.error },
};

const BUTTON = 44;
const GAP = 10;
/** The pack's square, so its glyph draws 18pt. */
const ICON = 18 * PACK_SCALE;
/** The first stretch of a swipe: the phone's edge swells, as it does by a pressed side button. */
/** How far the edge swells around the first button as it's drawn out, and over how much it eases back into the edge. */
const PIXEL = PixelRatio.get();
const SWELL = 10;
const TAPER = 12;
/** How far the rim's grey reaches in from the edge before it's at full strength: it fades into the bezel. */
const RIM_FADE = 30;
/** How far past the row, up and down, the swell may reach along the phone's edge. */
const BLEED = 100;
/**
 * How far a side opens to show `count` buttons: just far enough that the row's edge sits a gap
 * past the innermost, counting the list's own margin (`gutter`) between the row and the phone's
 * edge. Never less than room for each button to be drawn out in turn.
 */
const opened = (count: number, gutter: number) => {
  "worklet";
  return Math.max(count * 36, GAP + count * (BUTTON + GAP) - gutter);
};
/** Where a full swipe acts: the outermost button has grown across this much of the row. */
const fullAt = (width: number, count: number, gutter: number) => {
  "worklet";
  return Math.max(opened(count, gutter) + 72, width * 0.5);
};

/** How far a side's buttons are pulled past showing, 0 to 1: the outermost then fills the strip. */
const stretchOf = (shown: number, width: number, count: number, gutter: number) => {
  "worklet";
  return interpolate(shown, [opened(count, gutter), fullAt(width, count, gutter)], [0, 1], "clamp");
};
/** The outermost button's width with `shown` points uncovered: it fills the strip up to a gap from the row. */
const outerWidth = (shown: number, width: number, count: number, gutter: number) => {
  "worklet";
  const others = (count - 1) * (GAP + BUTTON * (1 - stretchOf(shown, width, count, gutter)));
  return Math.max(BUTTON, shown + gutter - 2 * GAP - others);
};
/** A removal under way: which button goes, its width as it started, and where the row was. */
type Leaving = { side: number; index: number; full: number; from: number };
/** Where the row sits on screen: the buttons come out of the phone's edges, past the list's margins. */
type Edges = { left: number; right: number; width: number };
const gutterOf = (edges: Edges, side: number) => {
  "worklet";
  return side > 0 ? edges.left : edges.right;
};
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
export function SwipeRow({ swipes, children, enabled = true, leaveRef, enter = false, restHeight = 0 }: {
  /** Read when a swipe starts, so the actions always match the song's current state. */
  swipes?: () => Swipes;
  children: ReactNode;
  enabled?: boolean;
  /** A song that has just joined the list: its row opens its place rather than appearing in it. */
  enter?: boolean;
  /** The row's height, when known before it's laid out (for `enter`). */
  restHeight?: number;
  /** Filled with how to take the row away, for a removal chosen elsewhere (its menu). */
  leaveRef?: { current: RowLeave | null };
}) {
  const page = usePageGesture();
  const x = useSharedValue(0);
  const armed = useSharedValue(0);
  const rowWidth = useSharedValue(0);
  // Read on the UI thread, so the row tracks the finger without waiting on JavaScript.
  const counts = useSharedValue({ start: -1, end: -1, startRemoves: false, endRemoves: false, startFull: false, endFull: false });
  const base = useSharedValue(0);
  /** Which side's outermost action a release would run: 1 start, -1 end, 0 none. */
  const armedSide = useSharedValue(0);
  const touching = useSharedValue(false);
  /** This touch's finger may swipe: not when it came second, or landed with another (see touches.ts). */
  const allowed = useSharedValue(true);
  const claim = useRef<TouchClaim>(noClaim);
  useEffect(() => () => claim.current.release(), []);
  const claimFinger = (x: number, y: number) => {
    claim.current.release();
    claim.current = claimTouch(x, y, () => allowed.set(false));
    if (!claim.current.ok) allowed.set(false);
  };
  const releaseFinger = () => claim.current.release();
  const leaving = useSharedValue(staying);
  /** The leaving button snapping shut, 0 to 1. */
  const snap = useSharedValue(0);
  /** The knock as it shuts, squashing it for a moment. */
  const impact = useSharedValue(0);
  /** The row folding away once it has gone, 0 to 1. */
  const fold = useSharedValue(enter ? 1 : 0);
  const rowHeight = useSharedValue(restHeight);
  const edges = useSharedValue<Edges>({ left: 0, right: 0, width: 0 });
  const [bleed, setBleed] = useState<Edges>({ left: 0, right: 0, width: 0 });
  /** Arming or disarming the full swipe gives the pill a squash it wobbles out of. */
  const pop = useSharedValue(0);
  /** The side whose buttons are all out of the edge, 0 for neither. */
  const outSide = useSharedValue(0);
  /** Gone for a removal: the row may fly past the list's margins to the phone's edge. */
  const [away, setAway] = useState(false);
  /** Folding closed (leaving) or open (arriving, coming back): only then is the fold's style on. */
  const [folding, setFolding] = useState(enter);
  useEffect(() => {
    if (enter) fold.set(withSpring(0, springs.settle, done => { if (done) scheduleOnRN(setFolding, false); }));
    // Only as the row first mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [actions, setActions] = useState<Swipes | null>(null);
  const [isOpen, setOpen] = useState(false);
  const token = useRef({}).current;
  const current = useRef<Swipes | null>(null);
  /** A removal chosen from the row's menu, run once the row has gone. */
  const pending = useRef<(() => unknown) | null>(null);
  /** What the row showed when it was taken away, while it's away. */
  /** Marks the removal under way, so a late answer for an earlier one can't undo a later one. */
  const removedAs = useRef<object | null>(null);

  // A fast swipe needs its thresholds immediately. A vertical scroll needs neither
  // a layout measurement nor the canvas and animated shapes behind the row.
  const prepare = () => {
    if (openRow && openRow.token !== token) openRow.close();
    if (current.current) return;
    const sides = swipes!();
    current.current = sides;
    counts.set({ start: sides.start?.length ?? 0, end: sides.end?.length ?? 0, startRemoves: sides.start?.[0]?.tone === "remove", endRemoves: sides.end?.[0]?.tone === "remove",
      startFull: sides.start?.[0]?.tone !== "secondary", endFull: sides.end?.[0]?.tone !== "secondary" });
  };
  const showActions = (left: number, width: number) => {
    const sides = current.current;
    if (!sides || sides === actions) return;
    const screen = Dimensions.get("window").width;
    const at = { left, right: Math.max(0, screen - left - width), width: screen };
    edges.set(at);
    setBleed(at);
    setActions(sides);
  };
  // Only once the row is back at rest with no finger on it, so nothing vanishes in view.
  const hide = () => {
    if (x.get() !== 0 || touching.get()) return;
    current.current = null;
    counts.set({ start: -1, end: -1, startRemoves: false, endRemoves: false, startFull: false, endFull: false });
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
  const beginRemoval = () => { removedAs.current = {}; setAway(true); setFolding(true); };
  /** A removal that didn't happen: the row slides back in from where it went and opens its place again. */
  const comeBack = () => {
    if (removedAs.current === null) return;
    removedAs.current = null;
    setAway(false);
    leaving.set(staying);
    snap.set(0);
    armed.set(0);
    // The fold's style stays on until the row is fully open again, so it never stops part-way.
    fold.set(withSpring(0, springs.settle, done => { if (done) scheduleOnRN(setFolding, false); }));
    settle(0);
  };
  /** Takes the row away for the `index`th button on `side` (1 start, -1 end). */
  const leave = (side: number, index: number, closeGap = true, delay = 0) => {
    "worklet";
    const width = rowWidth.get();
    // Clear keeps every slot open. Skip the swipe button animation, fold state and
    // extra React commit per row. Finish before the list removes its data.
    if (!closeGap) {
      const flight = withTiming(side * width * 1.3, { duration: 230, easing: Easing.out(Easing.cubic) }, done => {
        if (done) scheduleOnRN(removed, side, index);
      });
      x.set(delay ? withDelay(delay, flight) : flight);
      return;
    }
    const from = x.get();
    const count = Math.max(1, side > 0 ? counts.get().start : counts.get().end);
    const full = index === 0 ? outerWidth(side * from, width, count, gutterOf(edges.get(), side)) : BUTTON;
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
      const flight = withSpring(side * width * 1.3, { damping: 24, stiffness: 150, mass: 1, velocity: side * speed, overshootClamping: true });
      x.set(delay ? withDelay(delay, flight) : flight);
      fold.set(withDelay(delay + 110, withSpring(1, springs.settle, done => {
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
    if (leaveRef) leaveRef.current = (run, options) => {
      pending.current = run;
      if (options?.fold === false) {
        removedAs.current = {};
        // Don't reveal a previously opened row's buttons as the song slides away.
        if (openRow?.token === token) openRow = null;
        if (current.current) { current.current = null; setActions(null); setOpen(false); }
      }
      scheduleOnUI(leave, -1, -1, options?.fold ?? true, options?.delay ?? 0);
    };
  });
  const opens = () => { openRow = { token, close }; setOpen(true); };
  const arming = (on: boolean) => { if (on) haptic.firm(); else haptic.tick(); };

  /** Past rest on the side away from the one this swipe began open on. */
  const crossed = (at: number) => {
    "worklet";
    return Math.abs(base.get()) > 1 && Math.sign(at) === -Math.sign(base.get());
  };
  const pan = usePanGesture({
    enabled: enabled && !!swipes && !folding,
    // Taken before the sheet's or the list's vertical drag (10) for any swipe nearer level than steep.
    activeOffsetX: [-10, 10],
    failOffsetY: [-14, 14],
    block: page ?? undefined,
    onBegin: event => {
      "worklet";
      touching.set(true);
      allowed.set(true);
      scheduleOnRN(claimFinger, event.absoluteX, event.absoluteY);
      scheduleOnRN(prepare);
    },
    onActivate: event => {
      "worklet";
      // The detector is on the stationary frame, so its local x gives us the
      // gutter immediately, even if the song inside is already sliding.
      scheduleOnRN(showActions, event.absoluteX - event.x, rowWidth.get());
      base.set(x.get());
      // Caught closed, the buttons will come out fresh and land with their wobble again.
      if (Math.abs(x.get()) < 1) outSide.set(0);
    },
    onUpdate: event => {
      "worklet";
      if (!allowed.get()) return;
      const raw = base.get() + event.translationX;
      // Swiped shut past rest, a row that was open only gives a little: the other side opens on a swipe of its own.
      const count = crossed(raw) ? 0 : Math.max(0, raw > 0 ? counts.get().start : counts.get().end);
      const width = rowWidth.get();
      // The row follows the finger across most of the screen, then gives less and less. With no full
      // swipe it only gives a little past its buttons, short of where one would arm.
      const full = raw > 0 ? counts.get().startFull : counts.get().endFull;
      const free = full ? width * 0.85 : opened(count, gutterOf(edges.get(), Math.sign(raw)));
      const travel = !count ? rubberBand(raw, 40)
        : Math.abs(raw) <= free ? raw : Math.sign(raw) * (free + rubberBand(Math.abs(raw) - free, full ? width - free : 40));
      x.set(travel);
      const next = count && Math.abs(travel) >= fullAt(width, count, gutterOf(edges.get(), Math.sign(travel))) ? Math.sign(travel) : 0;
      // Every button out of the edge: they land with a wobble, long before the full swipe arms.
      const out = count && !next && Math.abs(travel) >= opened(count, gutterOf(edges.get(), Math.sign(travel))) ? Math.sign(travel) : 0;
      if (out !== outSide.get()) {
        if (out) squish(pop, 1, LOOSE_GEL);
        outSide.set(out);
      }
      if (next !== armedSide.get()) {
        armedSide.set(next);
        armed.set(withSpring(next ? 1 : 0, springs.snappy));
        squish(pop, next ? 1 : -1, LOOSE_GEL);
        scheduleOnRN(arming, next !== 0);
      }
    },
    onDeactivate: event => {
      "worklet";
      const side = armedSide.get();
      armedSide.set(0);
      const now = x.get();
      if (!allowed.get()) {
        // Called off by another finger: back where it was, nothing run.
        armed.set(withSpring(0, springs.snappy));
        x.set(withSpring(Math.abs(base.get()) > 1 ? base.get() : 0, springs.release, done => { if (done && Math.abs(base.get()) <= 1) scheduleOnRN(hide); }));
        return;
      }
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
      const count = crossed(now) ? 0 : Math.max(0, now > 0 ? counts.get().start : counts.get().end);
      const reach = count ? opened(count, gutterOf(edges.get(), Math.sign(now))) : 0;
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
      scheduleOnRN(releaseFinger);
      if (armedSide.get()) { armedSide.set(0); armed.set(withSpring(0, springs.snappy)); }
      // A touch that never became a swipe discards its prepared actions.
      if (x.get() === 0) scheduleOnRN(hide);
    },
  });

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));
  // A cap rather than a height, so a row at rest sizes itself.
  const frameStyle = useAnimatedStyle(() => ({ maxHeight: fold.get() > 0 && rowHeight.get() > 0 ? rowHeight.get() * (1 - fold.get()) : 100000, opacity: 1 - fold.get() }));

  // The fold's style joins only while the row is going: one more animated style on every row of a
  // long list is what makes pages stutter.
  const frame = (
      // Clipped only while folding open or shut in place; otherwise the row and its buttons reach the phone's edges.
      <Animated.View collapsable={false} style={[folding && !away && styles.clip, folding && frameStyle]} onLayout={event => {
        rowWidth.set(event.nativeEvent.layout.width);
        if (!restHeight && fold.get() === 0) rowHeight.set(event.nativeEvent.layout.height);
      }}>
        {actions && <View pointerEvents="box-none" style={[styles.bleed, { left: -bleed.left, width: bleed.width }]}>
          <Sides actions={actions} x={x} armed={armed} rowWidth={rowWidth} rowHeight={rowHeight} edges={edges} pop={pop} leaving={leaving} snap={snap} impact={impact} run={run} />
        </View>}
        <Animated.View style={rowStyle}>
          <SwipeOffset.Provider value={x}>{children}</SwipeOffset.Provider>
          {/* While open, touching the row closes it rather than playing the song. */}
          {isOpen && <Pressable accessibilityLabel="Close actions" style={StyleSheet.absoluteFill} onPress={close} />}
        </Animated.View>
      </Animated.View>
  );
  return swipes ? <GestureDetector gesture={pan}>{frame}</GestureDetector> : frame;
}

type SideProps = {
  actions: SwipeAction[]; sign: 1 | -1; x: SharedValue<number>; speed: SharedValue<number>; armed: SharedValue<number>; rowWidth: SharedValue<number>;
  rowHeight: SharedValue<number>; edges: SharedValue<Edges>; pop: SharedValue<number>; leaving: SharedValue<Leaving>; snap: SharedValue<number>;
  impact: SharedValue<number>; run: (action: SwipeAction) => void;
};
type ButtonProps = SideProps & { index: number };
/** Just the shared values a button's geometry reads, for the UI thread (not its actions and callbacks). */
type Geometry = Pick<SideProps, "sign" | "x" | "speed" | "armed" | "rowWidth" | "edges" | "pop" | "leaving" | "snap" | "impact"> & { index: number; count: number };
const geometry = (p: SideProps & { index?: number }): Geometry => ({
  sign: p.sign, x: p.x, speed: p.speed, armed: p.armed, rowWidth: p.rowWidth, edges: p.edges, pop: p.pop,
  leaving: p.leaving, snap: p.snap, impact: p.impact, index: p.index ?? 0, count: p.actions.length,
});

/**
 * Where a side's `index`th button is, from the phone's edge: its middle on screen, its width and
 * height, and how present it is. One source for its shape in the liquid, its icon, its label and
 * its touch target, so they never part. Moving, it stretches along its way and thins across it,
 * and wobbles back round when it stops.
 */
function buttonAt(p: Geometry) {
  "worklet";
  const { sign, index, count } = p;
  const x = p.x.get();
  const width = p.rowWidth.get();
  const gone = p.leaving.get();
  const armed = p.armed.get();
  const shown = Math.max(0, sign * x);
  const leavingSide = gone.side === sign;
  const laidOut = leavingSide ? sign * gone.from : shown;
  const gutter = gutterOf(p.edges.get(), sign);
  const t = stretchOf(laidOut, width, count, gutter);
  const slot = (j: number) => (j === 0 ? outerWidth(laidOut, width, count, gutter) : BUTTON * (1 - t));
  let near = GAP;
  for (let j = 0; j < index; j++) near += slot(j) + GAP;
  const own = slot(index);
  let middle = near + own / 2;
  let drawn = index === 0 ? own : BUTTON;
  let scale = 1;
  let sx = 1;
  let sy = 1;
  let present = 1;
  let ride = 0;
  let transit = 0;
  /** How far it has come out of the edge: black with the bezel's grey rim at first, its own colour once out. */
  let ripe = 1;
  /** The icon: only once the button shows past the one it buds from, fading in as it grows. */
  let reveal = -1;
  if (leavingSide && gone.index === index) {
    // Its edge by the row stays put as the far end snaps in; then it rides off with the row.
    drawn = gone.full + (BUTTON - gone.full) * p.snap.get();
    middle = near + gone.full - drawn / 2;
    const knocked = p.impact.get();
    sx = 1 - knocked * 0.22;
    sy = 1 + knocked * 0.16;
    ride = x - gone.from;
  } else if (leavingSide) {
    // The buttons left behind keep their places and shrink away as the row goes.
    const fading = interpolate(Math.abs(x - gone.from), [0, 90], [0, 1], "clamp");
    scale = 1 - fading;
    present = 1 - fading;
  } else {
    // Each buds out of the one before it, the first out of the swelling edge, drawn out like a
    // drop as it goes and rounding as it lands; pulled further, the others melt into the pill.
    const step = opened(count, gutter) / count;
    const grow = interpolate(shown, [index * step, (index + 1) * step], [0, 1], "clamp");
    // The first is drawn out of the edge whole, from the moment the swipe starts; the rest bud from it.
    const from = index === 0 ? -BUTTON / 2 : near - GAP - slot(index - 1) / 2;
    middle = from + (middle - from) * grow;
    transit = Math.sin(Math.PI * grow);
    ripe = index === 0 ? grow : 1;
    scale = index === 0 ? 1 : (0.35 + 0.65 * grow) * (1 - t);
    if (grow === 0) scale = 0;
    present = interpolate(grow, [0.3, 0.8], [0, 1], "clamp") * (index === 0 ? 1 : 1 - t);
    if (index > 0) reveal = interpolate(grow, [0.4, 0.9], [0, 1], "clamp") * (1 - t);
  }
  const moving = Math.min(1, Math.abs(p.speed.get()) * (1 + index * 0.3) / 2200);
  const popped = p.pop.get();
  const w = (drawn + BUTTON * (0.3 * moving + 0.35 * transit + 0.12 * popped)) * scale * sx;
  const h = BUTTON * (1 - 0.2 * moving - 0.22 * transit - 0.1 * popped) * scale * sy;
  const span = p.edges.get().width;
  return { middle: (sign > 0 ? middle : span - middle) + ride, w, h, present, armed, scale, ripe, reveal: reveal < 0 ? present : reveal };
}

/** The phone's edge swelling where a swipe begins, like a pressed side button; it gives the first button up. */
function bulgeAt(p: Geometry) {
  "worklet";
  const count = p.count;
  const gone = p.leaving.get();
  const shown = gone.side === p.sign ? p.sign * gone.from : Math.max(0, p.sign * p.x.get());
  // The edge rises around the first button as it's drawn out and lets go of it as it parts, so the
  // two read as one blob pulled out of the side; gone once it's out.
  const step = count > 0 ? opened(count, gutterOf(p.edges.get(), p.sign)) / count : 0;
  const grow = step > 0 ? Math.min(1, shown / step) : 0;
  const swell = SWELL * Math.sin(Math.PI * grow);
  const half = (BUTTON / 2 - 8) * (1 + Math.min(1, Math.abs(p.speed.get()) / 3000) * 0.15);
  return { swell, half };
}

/**
 * The swell as a shape: the phone's edge pushed in by `swell` along a flat front `half` either
 * side of the row's middle, then easing back into the edge over TAPER with no corner anywhere, so
 * its rim tapers into the bezel. `inset` draws it that much in from its own edge.
 */
const swellPath = (sign: number, span: number, middle: number, swell: number, half: number, inset: number) => {
  "worklet";
  const path = Skia.PathBuilder.Make();
  if (swell < 0.5) return path.build();
  const steps = 32;
  const reach = half + TAPER;
  const at = (depth: number) => (sign > 0 ? depth : span - depth);
  path.moveTo(at(-12), middle - reach);
  for (let i = 0; i <= steps; i++) {
    const y = -reach + (2 * reach * i) / steps;
    const past = Math.max(0, Math.abs(y) - half) / TAPER;
    const ease = (1 + Math.cos(Math.PI * Math.min(1, past))) / 2;
    path.lineTo(at(swell * ease - inset), middle + y);
  }
  path.lineTo(at(-12), middle + reach);
  path.close();
  return path.build();
};

/** The swell's own look, as iOS draws a pressed side button: black, with the bezel's grey at its rim. */
const RIM = "#2e2e2e";
const BEZEL = "#000000";
/** The rim shows as the liquid drawn twice: in grey, then a point and a half smaller in its fill. */
const RIM_WIDTH = 1.5;

/** Blurred together and cut back to a hard edge: shapes that come close run into each other like liquid. */
const goo = <Paint>
  {/* Tight enough that buttons a gap apart stay round; only budding ones join. */}
  <Blur blur={4} />
  <ColorMatrix matrix={[1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 20, -9]} />
</Paint>;

/** The swipe buttons' goo, drawn once unseen (inside HoldWarmup's canvas): setting it up took the first swipe half a second. */
export const swipeWarmup = <Group layer={goo}><RoundedRect x={4} y={4} width={8} height={8} r={4} color="#000" /></Group>;

/**
 * Both sides' buttons, built only while a swipe is on: a list holds many rows, and each tracking
 * its speed all the time would cost every row, every frame, for nothing. Shapes and icons are
 * drawn together on one canvas spanning the phone, so they move as one.
 */
function Sides({ actions, ...props }: Omit<SideProps, "actions" | "sign" | "speed"> & { actions: Swipes }) {
  /** How fast the row moves: the buttons give with it, and settle into their shapes when it stops. */
  const speed = useFluid(props.x);
  const sides = ([[actions.start, 1], [actions.end, -1]] as const).filter((side): side is [SwipeAction[], 1 | -1] => !!side[0]?.length);
  return <>
    <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
      {[0, RIM_WIDTH].map(inset => <Group key={inset} layer={goo}>
        {sides.map(([list, sign]) => <Bulge key={sign} {...props} actions={list} sign={sign} speed={speed} inset={inset} />)}
        {sides.map(([list, sign]) => list.map((action, index) => <Blob key={`${sign}${action.label}`} {...props} actions={list} sign={sign} speed={speed} index={index} inset={inset} color={tones[action.tone].fill} under={index ? tones[list[index - 1].tone].fill : undefined} />))}
      </Group>)}
      {sides.map(([list, sign]) => list.map((action, index) => <Glyph key={`${sign}${action.label}`} {...props} actions={list} sign={sign} speed={speed} index={index} action={action} />))}
    </Canvas>
    {sides.map(([list, sign]) => list.map((action, index) => <Target key={`${sign}${action.label}`} {...props} actions={list} sign={sign} speed={speed} index={index} action={action} />))}
  </>;
}

/** A shape `inset` points smaller all round: the rim pass draws it whole, the fill pass inset. */
const shrunk = (left: number, top: number, w: number, h: number, inset: number) => {
  "worklet";
  const width = Math.max(0, w - 2 * inset);
  const height = Math.max(0, h - 2 * inset);
  const r = Math.min(width, height) / 2;
  return rrect(rect(left + inset, top + inset, width, height), r, r);
};

/** The rim's grey runs from nothing at the phone's edge to full a little way in. */
function useRimFade({ sign, edges }: Pick<SideProps, "sign" | "edges">) {
  const start = useDerivedValue(() => vec(sign > 0 ? 0 : edges.get().width, 0));
  const end = useDerivedValue(() => vec(sign > 0 ? RIM_FADE : edges.get().width - RIM_FADE, 0));
  return { start, end };
}

function Bulge(props: SideProps & { inset: number }) {
  const g = geometry(props);
  const { rowHeight, inset, sign } = props;
  const shape = useDerivedValue(() => {
    const at = bulgeAt(g);
    return swellPath(sign, g.edges.get().width, rowHeight.get() / 2 + BLEED, at.swell, at.half, inset);
  });
  const fade = useRimFade(props);
  return <Path path={shape} color={BEZEL}>{!inset && <LinearGradient start={fade.start} end={fade.end} colors={[BEZEL, RIM]} />}</Path>;
}

function Blob(props: ButtonProps & { color: string; under?: string; inset: number }) {
  const g = geometry(props);
  const { rowHeight, inset, under } = props;
  const shape = useDerivedValue(() => {
    const at = buttonAt(g);
    return shrunk(at.middle - at.w / 2, rowHeight.get() / 2 + BLEED - at.h / 2, at.w, at.h, at.w > 0 ? inset : 0);
  });
  // Budding from the one before, it is that one's colour (so nothing shows inside it), fading into
  // its own as it parts.
  const own = useDerivedValue(() => under ? interpolateColor(buttonAt(g).reveal, [0, 1], [under, props.color]) : props.color);
  // Coming out of the edge it is the swell's black and grey, taking on its own colour as it parts.
  const paint = useDerivedValue(() => interpolateColor(buttonAt(g).ripe, [0.35, 1], [BEZEL, own.get()]));
  const rim = useDerivedValue(() => {
    const ripe = buttonAt(g).ripe;
    return [interpolateColor(ripe, [0.35, 1], [BEZEL, own.get()]), interpolateColor(ripe, [0.35, 1], [RIM, own.get()])];
  });
  const fade = useRimFade(props);
  return <RoundedRect rect={shape} color={paint}>{!inset && <LinearGradient start={fade.start} end={fade.end} colors={rim} />}</RoundedRect>;
}

/** A button's icon, drawn with its shape. Armed, it slides to the pill's leading end to make room for the label. */
function Glyph(props: ButtonProps & { action: SwipeAction }) {
  const svg = useSVG(iconAsset(props.action.icon));
  const g = geometry(props);
  const { rowHeight } = props;
  const box = useDerivedValue(() => {
    const at = buttonAt(g);
    const size = ICON * Math.min(1, at.scale) * (0.4 + 0.6 * at.reveal);
    const slide = g.index === 0 ? (at.w - BUTTON) / 2 * at.armed : 0;
    // On whole device pixels: an icon between them draws its strokes at uneven weights.
    const snap = (v: number) => Math.round(v * PIXEL) / PIXEL;
    return rect(snap(at.middle - slide - size / 2), snap(rowHeight.get() / 2 + BLEED - size / 2), snap(size), snap(size));
  });
  const opacity = useDerivedValue(() => buttonAt(g).reveal);
  // On the layer's paint: a group drawn through a layer leaves its own opacity unapplied.
  const tint = <Paint opacity={opacity}><BlendColor color={tones[props.action.tone].ink} mode="srcIn" /></Paint>;
  return <Group layer={tint}><ImageSVG svg={svg} rect={box} /></Group>;
}

/** What you tap (and, for the pill, the name it shows when armed), over the button's shape. */
function Target(props: ButtonProps & { action: SwipeAction }) {
  const { action, index, run, rowHeight, armed } = props;
  const tone = tones[action.tone];
  const g = geometry(props);
  const slot = useAnimatedStyle(() => {
    const at = buttonAt(g);
    return { left: at.middle - at.w / 2, top: rowHeight.get() / 2 + BLEED - BUTTON / 2, width: Math.max(1, at.w) };
  });
  const label = useAnimatedStyle(() => ({ opacity: armed.get(), transform: [{ translateX: (1 - armed.get()) * -10 }] }));
  return <Animated.View style={[styles.slot, slot]}>
    <Pressable accessibilityRole="button" accessibilityLabel={action.label} onPress={() => run(action)} style={styles.press}>
      {index === 0 && <Animated.View style={[styles.labelBox, label]}><Text numberOfLines={1} style={[styles.label, { color: tone.ink }]}>{action.label}</Text></Animated.View>}
    </Pressable>
  </Animated.View>;
}

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
  bleed: { position: "absolute", top: -BLEED, bottom: -BLEED },
  slot: { position: "absolute", height: BUTTON },
  press: { flex: 1, flexDirection: "row", alignItems: "center" },
  labelBox: { flexShrink: 1, marginLeft: BUTTON - 4 },
  label: { paddingRight: 16, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "600" },
});
