import { useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { interpolate, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { Icon, type IconName } from "../Icons";
import { colors, haptic, rubberBand, springs } from "../theme";
import { Touchable } from "../Touchable";
import { usePageGesture } from "./gestures";

export type SwipeAction = { icon: IconName; label: string; run: () => void; tone: keyof typeof tones };
/** Each side's actions, outermost first: the outermost is what a full swipe does. */
export type Swipes = { start?: SwipeAction[]; end?: SwipeAction[] };

/** Muted, distinct fills so each action reads at a glance on black. */
const tones = { next: "#4f437d", queue: "#3b6556", library: "#7a5f2c", remove: "#6e2626" };

const BUTTON = 44;
const GAP = 10;
/** How far a side opens to show `count` buttons. */
const opened = (count: number) => count * BUTTON + (count + 1) * GAP;

/** The row that's swiped open, so opening another (or scrolling into one) closes it. */
let openRow: { token: object; close: () => void } | null = null;

/**
 * A row you swipe to act on, like Qobuz: drag it aside and round buttons show behind it, outermost
 * first. Let go partway and it stays open for a tap; keep pulling past the buttons and the
 * outermost one follows the row's edge, the phone ticks, and letting go does it.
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
  const [width, setWidth] = useState(0);
  const [actions, setActions] = useState<Swipes | null>(null);
  const [isOpen, setOpen] = useState(false);
  const token = useRef({}).current;
  const state = useRef({ armed: null as SwipeAction | null, base: 0, actions: null as Swipes | null });

  const settle = (to: number, velocity = 0) => {
    x.set(withSpring(to, { ...springs.release, velocity }, done => { if (done && to === 0) scheduleOnRN(hide); }));
  };
  const hide = () => { if (x.get() === 0) { setActions(null); setOpen(false); state.current.actions = null; } };
  const close = () => {
    if (openRow?.token === token) openRow = null;
    setOpen(false);
    settle(0);
  };
  const run = (action: SwipeAction) => { haptic.tap(); close(); action.run(); };

  const pan = usePanGesture({
    runOnJS: true,
    enabled: enabled && !!swipes,
    activeOffsetX: [-14, 14],
    failOffsetY: [-10, 10],
    block: page ?? undefined,
    onActivate: () => {
      if (openRow && openRow.token !== token) openRow.close();
      const sides = state.current.actions ?? swipes!();
      state.current.actions = sides;
      state.current.base = x.get();
      setActions(sides);
    },
    onUpdate: event => {
      const sides = state.current.actions!;
      const raw = state.current.base + event.translationX;
      const side = raw > 0 ? sides.start : sides.end;
      const reach = side?.length ? opened(side.length) : 0;
      // Past the buttons the row gives less, and further still arms the outermost.
      const full = Math.max(reach + 64, width * 0.6);
      const travel = !reach ? rubberBand(raw, 40) : Math.abs(raw) <= reach ? raw : Math.sign(raw) * (reach + rubberBand(Math.abs(raw) - reach, width - reach, 0.9));
      x.set(travel);
      const next = side?.length && Math.abs(raw) > full ? side[0] : null;
      if (next !== state.current.armed) {
        state.current.armed = next;
        armed.set(withSpring(next ? 1 : 0, springs.bouncy));
        if (next) haptic.firm(); else haptic.tick();
      }
    },
    onDeactivate: event => {
      const action = state.current.armed;
      state.current.armed = null;
      armed.set(withSpring(0, springs.snappy));
      if (action && !event.canceled) { close(); action.run(); return; }
      const sides = state.current.actions!;
      const now = x.get();
      const side = now > 0 ? sides.start : sides.end;
      const reach = side?.length ? opened(side.length) : 0;
      // Opens when pulled past half its buttons, or flicked open; a flick back closes it.
      const flung = Math.sign(event.velocityX) === Math.sign(now) && Math.abs(event.velocityX) > 400;
      const back = Math.sign(event.velocityX) === -Math.sign(now) && Math.abs(event.velocityX) > 400;
      if (reach && !back && (Math.abs(now) > reach / 2 || flung)) {
        openRow = { token, close };
        setOpen(true);
        settle(Math.sign(now) * reach, event.velocityX);
      } else close();
    },
    onFinalize: () => {
      if (state.current.armed) { state.current.armed = null; armed.set(withSpring(0, springs.snappy)); }
    },
  });

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

  if (!swipes) return <>{children}</>;
  return (
    <GestureDetector gesture={pan}>
      <View collapsable={false} style={styles.frame} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
        {actions?.start && <Side actions={actions.start} side="start" x={x} armed={armed} run={run} />}
        {actions?.end && <Side actions={actions.end} side="end" x={x} armed={armed} run={run} />}
        <Animated.View style={rowStyle}>
          {children}
          {/* While open, touching the row closes it rather than playing the song. */}
          {isOpen && <Pressable accessibilityLabel="Close actions" style={StyleSheet.absoluteFill} onPress={close} />}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** One side's buttons, outermost at the edge, each fading and growing in as the row uncovers it. */
function Side({ actions, side, x, armed, run }: { actions: SwipeAction[]; side: "start" | "end"; x: SharedValue<number>; armed: SharedValue<number>; run: (action: SwipeAction) => void }) {
  const sign = side === "start" ? 1 : -1;
  return <View pointerEvents="box-none" style={[styles.side, side === "start" ? styles.start : styles.end]}>
    {actions.map((action, index) => <Button key={action.label} action={action} index={index} sign={sign} x={x} armed={armed} run={run} />)}
  </View>;
}

function Button({ action, index, sign, x, armed, run }: { action: SwipeAction; index: number; sign: number; x: SharedValue<number>; armed: SharedValue<number>; run: (action: SwipeAction) => void }) {
  // Where this button's far edge sits once fully shown.
  const edge = GAP + index * (BUTTON + GAP) + BUTTON;
  const style = useAnimatedStyle(() => {
    const shown = Math.max(0, sign * x.get());
    const grow = interpolate(shown, [edge - BUTTON, edge], [0, 1], "clamp");
    const outer = index === 0;
    // Armed, the outermost rides the row's edge and the rest step aside.
    const follow = outer ? armed.get() * Math.max(0, shown - edge) : 0;
    return {
      opacity: outer ? grow : grow * (1 - armed.get()),
      transform: [{ translateX: sign * follow }, { scale: 0.4 + grow * 0.6 + (outer ? armed.get() * 0.12 : 0) }],
    };
  });
  return <Animated.View style={style}>
    <Touchable accessibilityRole="button" accessibilityLabel={action.label} haptic={null} scale={0.88} onPress={() => run(action)}
      style={[styles.button, { backgroundColor: tones[action.tone] }]}>
      <Icon name={action.icon} size={18} color={colors.text} optical />
    </Touchable>
  </Animated.View>;
}

const styles = StyleSheet.create({
  frame: { overflow: "hidden" },
  side: { position: "absolute", top: 0, bottom: 0, flexDirection: "row", alignItems: "center", gap: GAP, paddingHorizontal: GAP },
  start: { left: 0 },
  // Outermost first, so the end side lays out from the right edge inward.
  end: { right: 0, flexDirection: "row-reverse" },
  button: { width: BUTTON, height: BUTTON, borderRadius: BUTTON / 2, alignItems: "center", justifyContent: "center" },
});
