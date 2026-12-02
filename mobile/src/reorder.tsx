import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { LinearGradient } from "expo-linear-gradient";
import { StyleSheet, View, useWindowDimensions, type FlatList, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { cancelAnimation, Easing, interpolate, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors, fill, haptic, radius, springs } from "./theme";
import { HOLD_MS, PRESS_DELAY_MS, type Frame, type RowLeave } from "./Touchable";
import { morphY, squash, squish, useFluid } from "./shell/fluid";
import { listMoving } from "./shell/scrolling";
import { LAND_MS, RIPPLE_MS, rippleScale, SettleWash, WASH_RETURN_MS } from "./ripple";
import { closeMenu, floatingToken, LiftMark, liftedTop, RowRemoval, useLiftSource } from "./shell/ContextMenu";
import { ROW_HEIGHT } from "./TrackRow";

/** Rows are this tall (TrackRow), so a finger's position names the row under it. */
export { ROW_HEIGHT };
/** How close to an edge the finger has to be before the list scrolls by itself. */
const EDGE = 72;
/** How far a held row has to move before it counts as dragged, not held for its menu. */
const MOVED = 10;
const SCROLL_STEP = 14;
/** A hold that moves less than this is a plain hold: it opens the menu instead. */
const STILL = 8;
/** If the list's data never catches up with a drop (it failed), the rows go back after this. */
const DROP_TIMEOUT_MS = 4000;
/** After a hold lifts a row, how long it waits for a drag before its menu opens over the screen. */
const MENU_DELAY_MS = 260;
/** How far in a lifted row's card stands from its row's sides, and how much it grows. */
const INSET = 10;
const GROW = 0.06;


type Controller = {
  /**
   * `row`: where the row sits across the screen. `continued`: the row is already lifted (under
   * its menu), so it doesn't lift again. `view` is the row's own view.
   */
  begin(index: number, absoluteY: number, rowTop: number, row: { x: number; y: number; width: number }, view: ComponentRef<typeof View> | null, continued?: boolean): void;
  move(absoluteY: number): void;
  /** The lifted row's menu is opening: its floating copy (marked `token`) takes the row's place. */
  handOff(token: number): void;
  end(moved: boolean): void;
  cancel(): void;
};

/** What a row needs of its list's reorder; all of it stays the same for the list's life. */
export type RowReorder = Pick<Reorder, "from" | "to" | "controller" | "ripple"> & {
  /** How far the rows sit below their places, easing to 0: a song leaving the top lets them rise. */
  settle?: SharedValue<number>;
  /** A song just moved from `from` to `to` outside a drag (Play Next): `left` eases 1 to 0 as rows glide there. */
  shift?: { moved: SharedValue<{ from: number; to: number }>; left: SharedValue<number> };
};

export type Reorder = {
  /** Which row is lifted, or null. */
  dragging: number | null;
  controller: RefObject<Controller>;
  from: SharedValue<number>;
  to: SharedValue<number>;
  /** Where the last drop set down (a row index, or −1), and how far its ripple has run, in ms. */
  ripple: { at: SharedValue<number>; clock: SharedValue<number>; landing: SharedValue<number> };
  /** Props for the FlatList whose rows move. */
  listProps: {
    onScroll(event: NativeSyntheticEvent<NativeScrollEvent>): void;
    scrollEventThrottle: number;
    scrollEnabled: boolean;
  };
  /** For the View that holds the list, so the lifted row can float over it. */
  containerProps: { ref: RefObject<ComponentRef<typeof View> | null>; onLayout(event: LayoutChangeEvent): void; collapsable: false };
  /** Where the rows start in the list's content (after its header). */
  onRowsLayout(top: number): void;
  overlay: ReactNode;
};

/**
 * Hold a song, then drag it: like rearranging an iPhone home screen, the row lifts after the
 * hold, the others slide out of its way, and the list scrolls when it nears an edge. A hold
 * let go without moving opens the song's menu, as before.
 */
export function useReorder({ list, data, count, onMove, renderLifted }: {
  list: RefObject<FlatList<never> | FlatList<unknown> | null>;
  /** The rows' data: a dropped row holds its new place until this changes to match. */
  data: unknown;
  count: number;
  onMove(from: number, to: number): void;
  renderLifted(index: number): ReactNode;
}): Reorder {
  const from = useSharedValue(-1);
  const to = useSharedValue(-1);
  const liftedY = useSharedValue(0);
  /** Eases the lifted row from where the menu held it to under the finger. */
  const catchUp = useSharedValue(0);
  const lift = useSharedValue(0);
  /** Picked up it draws up, set down it spreads, and wobbles back: see `squish`. */
  const give = useSharedValue(0);
  const rippleAt = useSharedValue(-1);
  const rippleClock = useSharedValue(RIPPLE_MS);
  /** The row (in the list's new order) that the dropped card is still flying into, kept hidden until it lands, or −1. */
  const landing = useSharedValue(-1);
  /** A drop is setting down: the card sinks with the ripple it starts. */
  const settling = useSharedValue(0);
  const ripple = useMemo(() => ({ at: rippleAt, clock: rippleClock, landing }), [rippleAt, rippleClock, landing]);
  /** The card is still flying into its slot; `landingAt` is the slot. */
  const flying = useRef(false);
  const landingAt = useRef(-1);
  /** The row's sides in the list, so the lifted card sets down exactly over it. */
  const rowLeft = useSharedValue(0);
  const rowWidth = useSharedValue(0);
  /** The menu copy that takes over from the lifted row, or 0. */
  const handedTo = useSharedValue(0);
  /** The card is drawn; cleared with the row's return, so the two swap on the same frame. */
  const carding = useSharedValue(0);
  /** The row lifted, but not yet carried: the first move eases it under the finger. */
  const following = useRef(false);
  /** A drop waiting for the list's data to reorder. */
  const dropped = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const container = useRef<ComponentRef<typeof View> | null>(null);
  const frame = useRef({ top: 0, height: 0 });
  const scroll = useRef(0);
  const rowsTop = useRef(0);
  const touch = useRef({ grab: 0, y: 0, index: -1 });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const scrollArmed = useRef(false);
  const heldAt = useRef(0);
  const latest = useRef({ count, onMove });
  useEffect(() => { latest.current = { count, onMove }; });

  const target = useCallback((absoluteY: number) => {
    const inContent = absoluteY - frame.current.top + scroll.current - rowsTop.current;
    return Math.max(0, Math.min(latest.current.count - 1, Math.floor(inContent / ROW_HEIGHT)));
  }, []);
  const place = useCallback(() => {
    liftedY.set(touch.current.y - frame.current.top - touch.current.grab);
    const next = target(touch.current.y);
    if (next !== to.get()) { to.set(next); haptic.tick(); }
  }, [liftedY, target, to]);
  const stopScrolling = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);
  const finish = useCallback(() => {
    stopScrolling();
    if (dropped.current) clearTimeout(dropped.current);
    dropped.current = null;
    cancelAnimation(liftedY);
    cancelAnimation(lift);
    flying.current = false;
    landing.set(-1);
    settling.set(0);
    carding.set(0);
    lift.set(0);
    catchUp.set(0);
    from.set(-1);
    to.set(-1);
    touch.current.index = -1;
    setDragging(null);
  }, [from, lift, liftedY, catchUp, stopScrolling, to, landing, settling, carding]);
  // Once the menu's copy floats where the lifted row is, the row is the menu's to put back.
  useAnimatedReaction(() => handedTo.get() > 0 && floatingToken.get() === handedTo.get(), (taken, before) => { if (taken && !before) scheduleOnRN(finish); });
  useLayoutEffect(() => { if (dragging !== null && !flying.current) from.set(dragging); }, [dragging, from]);
  // The rows come back to rest in the same commit as the reordered data, so nothing jumps; a card
  // still flying keeps its new row hidden until it lands there.
  useLayoutEffect(() => {
    if (!dropped.current) return;
    clearTimeout(dropped.current);
    dropped.current = null;
    if (!flying.current) { finish(); return; }
    landing.set(landingAt.current);
    from.set(-1);
    to.set(-1);
    // The card shows the same song at its place in the new order.
    setDragging(landingAt.current);
  }, [data, finish, from, to, landing]);
  /** The card is down: the row takes its place (once the list has the new order). */
  const landed = useCallback(() => {
    flying.current = false;
    if (!dropped.current) finish();
  }, [finish]);

  const controller = useRef<Controller>({
    begin: () => {},
    move: () => {},
    handOff: () => {},
    end: () => {},
    cancel: () => {},
  });
  useLayoutEffect(() => {
    controller.current = {
      begin(index, absoluteY, rowTop, row, view, continued = false) {
        // A drop still landing is done at once: a new hold starts from the list as it now is.
        if (dropped.current || flying.current) finish();
        handedTo.set(0);
        following.current = !continued;
        // Where the list is on screen, from the held row: touches report where views really are, but
        // measureInWindow reads the shadow tree, which misses the transforms Reanimated sets straight
        // on views (the app receding behind a sheet), and the card would land off its slot.
        frame.current.top = row.y - (rowsTop.current + index * ROW_HEIGHT - scroll.current);
        touch.current = { grab: Math.max(0, Math.min(ROW_HEIGHT, rowTop)), y: absoluteY, index };
        // The row's side within the list, both measured in the shadow tree so what it misses cancels out.
        let left = 0;
        view?.measureInWindow(x => { left = x; });
        container.current?.measureInWindow(x => { left -= x; });
        rowLeft.set(left);
        rowWidth.set(row.width);
        // The row steps out once its lifted card is drawn (below), so there's never a frame of neither.
        to.set(index);
        const y = absoluteY - frame.current.top - touch.current.grab;
        cancelAnimation(liftedY);
        cancelAnimation(lift);
        liftedY.set(y);
        // Torn from the menu, the row glides from where it floated to under the finger.
        const floated = continued ? liftedTop() : null;
        catchUp.set(0);
        if (floated !== null) {
          catchUp.set(floated - frame.current.top - y);
          catchUp.set(withSpring(0, springs.lift));
        }
        lift.set(continued ? 1 : withSpring(1, springs.lift));
        if (!continued) squish(give, -1);
        carding.set(1);
        setDragging(index);
        if (continued) haptic.drag();
        // Near an edge the list scrolls under the finger, and the row under it follows; only once
        // the row has been moved (no menu will open), so a row held still by the edge stays put.
        stopScrolling();
        scrollArmed.current = continued;
        heldAt.current = absoluteY;
        timer.current = setInterval(() => {
          if (!scrollArmed.current) return;
          const y = touch.current.y - frame.current.top;
          const speed = y < EDGE ? -SCROLL_STEP * (1 - y / EDGE) : y > frame.current.height - EDGE ? SCROLL_STEP * (1 - (frame.current.height - y) / EDGE) : 0;
          if (!speed) return;
          const offset = Math.max(0, scroll.current + speed);
          if (offset === scroll.current) return;
          scroll.current = offset;
          list.current?.scrollToOffset({ offset, animated: false });
          place();
        }, 16);
      },
      move(absoluteY) {
        if (touch.current.index < 0) return;
        if (Math.abs(absoluteY - heldAt.current) > MOVED) scrollArmed.current = true;
        touch.current.y = absoluteY;
        const before = liftedY.get() + catchUp.get();
        place();
        if (!following.current) return;
        // Lifted in place, it glides the few points to under the finger rather than snapping there.
        following.current = false;
        catchUp.set(before - liftedY.get());
        catchUp.set(withSpring(0, springs.lift));
      },
      handOff(token) {
        stopScrolling();
        touch.current.index = -1;
        handedTo.set(token);
      },
      end(moved) {
        const start = from.get();
        const end = moved ? to.get() : start;
        stopScrolling();
        touch.current.index = -1;
        if (start < 0) { finish(); return; }
        if (!moved) to.set(start);
        // The row flies into its slot and settles there, rather than vanishing where it was let go.
        const slot = rowsTop.current + Math.max(0, end) * ROW_HEIGHT - scroll.current;
        // The move goes to the list at once, so the drop registers instantly; the card shrinks back
        // into its slot over the top, and the row takes its place when it's down.
        // Felt as the card bottoms out in its slot, where the ripple starts.
        setTimeout(haptic.settle, LAND_MS);
        flying.current = true;
        landingAt.current = end;
        if (start !== end) {
          dropped.current = setTimeout(finish, DROP_TIMEOUT_MS);
          latest.current.onMove(start, end);
        }
        // The ripple starts as the card is set down, not after: it sinks into its slot with the drop.
        rippleAt.set(end);
        rippleClock.set(0);
        rippleClock.set(withTiming(RIPPLE_MS, { duration: RIPPLE_MS, easing: Easing.linear }));
        settling.set(1);
        const land = { duration: LAND_MS, easing: Easing.out(Easing.cubic) };
        catchUp.set(withTiming(0, land));
        lift.set(withTiming(0, land));
        squish(give, 1);
        liftedY.set(withTiming(slot, land, done => { if (done) scheduleOnRN(landed); }));
      },
      cancel() { controller.current.end(false); },
    };
  });
  useEffect(() => () => { stopScrolling(); if (dropped.current) clearTimeout(dropped.current); }, [stopScrolling]);

  // The same card the menu lifts (ContextMenu's LiftedRow), so either can take over from the other.
  // Carried quickly, the card draws out along its path a touch, and firms up when it stops.
  const carried = useFluid(liftedY);
  const liftedStyle = useAnimatedStyle(() => {
    const l = Math.min(1, Math.max(0, lift.get()));
    const handed = handedTo.get() > 0 && floatingToken.get() === handedTo.get();
    return {
      // Gone with the row's return, not a render later, so the two never show at once.
      opacity: handed || !carding.get() ? 0 : 1,
      transform: [{ translateY: liftedY.get() + catchUp.get() }, { scale: (1 + GROW * l) * (settling.get() ? rippleScale(rippleAt.get(), rippleAt.get(), rippleClock.get()) : 1) }, ...morphY(carried.get(), 0.35 * l), ...squash(give.get() * l)],
      shadowOpacity: 0.8 * l,
      elevation: Math.round(20 * l),
      // The card's fill fades as it lands, so the row it hands back to never pops out of a box.
      // Rounded: a tiny `l` prints as 1.2e-7, which isn't a valid color and crashes the native side.
      backgroundColor: `rgba(18, 18, 18, ${Math.round(1000 * l) / 1000})`,
      borderRadius: radius.md * l,
      left: rowLeft.get() + INSET * l,
      width: rowWidth.get() - 2 * INSET * l,
    };
  });
  // The shadow lives on the outer view; this one clips the row to the lifted card's corners.
  const cardStyle = useAnimatedStyle(() => {
    const l = Math.min(1, Math.max(0, lift.get()));
    return { borderRadius: radius.md * l, borderColor: `rgba(255, 255, 255, ${Math.round(140 * l) / 1000})` };
  });
  const washStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, lift.get())) }));
  const listProps = useMemo(() => ({
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => { scroll.current = event.nativeEvent.contentOffset.y; },
    scrollEventThrottle: 16,
    scrollEnabled: dragging === null,
  }), [dragging]);
  return {
    dragging,
    controller,
    from,
    to,
    ripple,
    listProps,
    containerProps: {
      ref: container,
      onLayout: event => { frame.current.height = event.nativeEvent.layout.height; },
      collapsable: false,
    },
    onRowsLayout: top => { rowsTop.current = top; },
    overlay: dragging !== null ? <Animated.View pointerEvents="none" style={[styles.lifted, liftedStyle]}><Animated.View style={[styles.card, cardStyle]}>{renderLifted(dragging)}<Animated.View style={[StyleSheet.absoluteFill, styles.wash, washStyle]} /></Animated.View></Animated.View> : null,
  };
}

/**
 * A row you hold: a highlight spans the screen, then draws in to the row with a glow, and the
 * row lifts with one firm tap. In a list that can be reordered, the menu waits a beat so a drag
 * can start first; letting go, or holding still, opens it beside the row (`onHold`, with where the
 * row is). Moving the finger while the menu is up closes it and carries the row.
 */
export function ReorderRow({ index, reorder, enabled = true, onHold, children }: {
  index: number;
  /** Leave out for lists whose order can't change. */
  reorder?: RowReorder;
  enabled?: boolean;
  onHold?: (index: number, frame: Frame) => void;
  children: ReactNode;
}) {
  const unused = useSharedValue(-1);
  const from = reorder?.from ?? unused;
  const to = reorder?.to ?? unused;
  // Read as plain shared values, so the row's style follows them.
  const rippleAt = reorder?.ripple.at ?? unused;
  const resting = useSharedValue(0);
  const still = useSharedValue({ from: -1, to: -1 });
  const settle = reorder?.settle ?? resting;
  const shiftMoved = reorder?.shift?.moved ?? still;
  const shiftLeft = reorder?.shift?.left ?? resting;
  const rippleClock = reorder?.ripple.clock ?? unused;
  const landing = reorder?.ripple.landing ?? unused;
  /** The hold's highlight is built on a row's first touch, not for every row in the list. */
  const [touched, setTouched] = useState(false);
  const size = useRef({ width: 0, height: ROW_HEIGHT });
  const touch = useRef({ x: 0, y: 0, grab: 0, frame: { x: 0, y: 0, width: 0, height: ROW_HEIGHT } as Frame, held: false, dragging: false, waiting: false });
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** This touch landed on a moving list: it only stops it. */
  const catching = useRef(false);
  const lifting = useLiftSource();
  /** How the song inside takes itself away, for a removal chosen from its menu. */
  const removal = useRef<RowLeave | null>(null);
  const liftMark = lifting.mark;
  const view = useRef<ComponentRef<typeof View> | null>(null);
  // The row's place, for its style: a drop renumbers the rows in the same commit that hides the
  // landing one, but a style's own copy of `index` only catches up after paint, which let the moved
  // row show under the card still flying in.
  const place = useSharedValue(index);
  useLayoutEffect(() => { place.set(index); }, [index, place]);
  // Set back down by its menu, the row ripples its list as a drop does (started on the UI thread, with the copy's sink).
  const mark = useCallback((frame: Frame) => ({
    ...liftMark(frame),
    leave: removal.current ?? undefined,
    ripple: reorder ? { at: rippleAt, clock: rippleClock, index: place } : undefined,
  }), [liftMark, reorder, rippleAt, rippleClock, place]);
  // Set down here, the row's wash stays off until it has landed, then comes back with the ripple.
  const wash = useDerivedValue(() => place.get() === rippleAt.get() ? interpolate(rippleClock.get(), [LAND_MS, LAND_MS + WASH_RETURN_MS], [0, 1], "clamp") : 1);
  /** The hold building, 0 to 1: the highlight draws in from the screen's edges to the row's. */
  const charge = useSharedValue(0);
  /** Where the row's left edge is on screen, and how wide it is. */
  const edge = useSharedValue(0);
  const width = useSharedValue(0);
  const clearTimers = () => { for (const timer of timers.current) clearTimeout(timer); timers.current = []; };
  useEffect(() => clearTimers, []);
  /** The menu opens over the lifted row, its copy taking the row's place. */
  const openHeld = () => {
    clearTimers();
    if (!touch.current.waiting) return;
    touch.current.waiting = false;
    const frame = mark({ ...touch.current.frame, raised: true });
    reorder?.controller.current.handOff(frame.token ?? 0);
    onHold?.(index, frame);
  };
  const pan = usePanGesture({
    runOnJS: true,
    enabled: enabled && (!!onHold || !!reorder),
    activateAfterLongPress: HOLD_MS,
    onBegin: event => {
      catching.current = listMoving();
      if (catching.current) return;
      setTouched(true);
      touch.current.held = false;
      edge.set(event.absoluteX - event.x);
      // Waits as a press does, so a touch that turns into a scroll never lights up.
      charge.set(withDelay(PRESS_DELAY_MS, withTiming(1, { duration: HOLD_MS - PRESS_DELAY_MS, easing: Easing.inOut(Easing.quad) })));
      clearTimers();
    },
    onActivate: event => {
      clearTimers();
      if (catching.current) return;
      const frame = { x: event.absoluteX - event.x, y: event.absoluteY - event.y, width: size.current.width, height: size.current.height };
      touch.current = { x: event.absoluteX, y: event.absoluteY, grab: event.y, frame, held: true, dragging: false, waiting: false };
      haptic.hold();
      // The lifted card (or the menu's copy) covers the row by now; the highlight goes unseen.
      charge.set(withDelay(150, withTiming(0, { duration: 0 })));
      if (!reorder) { onHold?.(index, mark(frame)); return; }
      reorder.controller.current.begin(index, event.absoluteY, event.y, frame, view.current);
      if (!onHold) return;
      touch.current.waiting = true;
      timers.current.push(setTimeout(openHeld, MENU_DELAY_MS));
    },
    onUpdate: event => {
      if (catching.current) return;
      if (!reorder || touch.current.dragging) { if (touch.current.dragging) reorder?.controller.current.move(event.absoluteY); return; }
      if (Math.hypot(event.absoluteX - touch.current.x, event.absoluteY - touch.current.y) <= STILL) return;
      touch.current.dragging = true;
      if (touch.current.waiting) {
        // Moved before the menu came: the lifted row just goes with the finger.
        clearTimers();
        touch.current.waiting = false;
      } else {
        closeMenu();
        reorder.controller.current.begin(index, event.absoluteY, touch.current.grab, touch.current.frame, view.current, true);
      }
      reorder.controller.current.move(event.absoluteY);
    },
    onDeactivate: event => {
      if (touch.current.dragging) reorder?.controller.current.end(!event.canceled);
      else if (touch.current.waiting) {
        // Let go without moving: the menu needn't wait any longer.
        if (event.canceled) { clearTimers(); touch.current.waiting = false; reorder?.controller.current.end(false); }
        else openHeld();
      }
      touch.current.dragging = false;
    },
    onFinalize: event => {
      if (event.canceled && touch.current.dragging) reorder?.controller.current.cancel();
      touch.current.dragging = false;
      if (touch.current.held) return;
      // Let go (or scrolled) before it lifted: the highlight lets go too.
      clearTimers();
      charge.set(withSpring(0, springs.release));
    },
  });
  const style = useAnimatedStyle(() => {
    const index = place.get();
    const start = from.get();
    const end = to.get();
    // Never fully transparent: iOS drops a fully hidden image's drawing, and it comes back black
    // for a frame when the row shows again. At 2% it's invisible against the page.
    const hidden = lifting.hidden.get() * 0.98;
    if (start < 0) return { opacity: index === landing.get() ? 0 : 1 - hidden, transform: [{ translateY: withTiming(settle.get() + glide(index, shiftMoved.get(), shiftLeft.get()), { duration: 0 }) }, { scale: rippleScale(index, rippleAt.get(), rippleClock.get()) }] };
    const shift = index === start ? 0
      : start < end && index > start && index <= end ? -ROW_HEIGHT
      : start > end && index >= end && index < start ? ROW_HEIGHT : 0;
    // A drop's ripple goes by where rows stand now, before the list has taken the new order.
    const swell = rippleScale(index === start ? end : index + shift / ROW_HEIGHT, rippleAt.get(), rippleClock.get());
    // Rows part like water around the carried one: a spring, so a quick sweep never queues up steps.
    return { opacity: index === start ? 0 : 1 - hidden, transform: [{ translateY: withSpring(shift, springs.snappy) }, { scale: swell }] };
  });
  return (
    <GestureDetector gesture={pan}>
      <Animated.View ref={view} collapsable={false} onLayout={event => { size.current = { width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height }; width.set(event.nativeEvent.layout.width); }} style={style}>
        {touched && <HoldHighlight charge={charge} edge={edge} width={width} />}
        <RowRemoval.Provider value={removal}><LiftMark.Provider value={mark}><SettleWash.Provider value={wash}>{children}</SettleWash.Provider></LiftMark.Provider></RowRemoval.Provider>
      </Animated.View>
    </GestureDetector>
  );
}

/** Full width when the hold starts, drawn in to the row as it builds; it shows early, then firms up and glows. */
function HoldHighlight({ charge, edge, width }: { charge: SharedValue<number>; edge: SharedValue<number>; width: SharedValue<number> }) {
  const { width: screen } = useWindowDimensions();
  // Stretched by a transform from the row's own bounds, so the hold never lays the list out again each frame.
  const highlight = useAnimatedStyle(() => {
    const c = Math.min(1, Math.max(0, charge.get()));
    const open = 1 - c;
    const row = Math.max(1, width.get());
    return {
      opacity: Math.min(1, c * 4),
      transform: [{ translateX: open * ((screen - row) / 2 - edge.get()) }, { scaleX: 1 + open * (screen - row) / row }],
    };
  });
  const corners = useAnimatedStyle(() => ({ borderRadius: radius.md * Math.min(1, Math.max(0, charge.get())) }));
  const firm = useAnimatedStyle(() => {
    const c = Math.min(1, Math.max(0, charge.get()));
    return { opacity: c * c, shadowOpacity: 0.22 * c, borderRadius: radius.md * c };
  });
  return <Animated.View pointerEvents="none" style={[styles.highlight, highlight]}>
    <Animated.View style={[StyleSheet.absoluteFill, styles.glow, firm]} />
    <Animated.View style={[StyleSheet.absoluteFill, styles.band, corners]}>
      <LinearGradient colors={["transparent", colors.raised, colors.raised, "transparent"]} locations={[0, 0.25, 0.75, 1]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
    </Animated.View>
  </Animated.View>;
}

/** How long a drop is shown before its list confirms it; past this the list's own order shows again. */
const OPTIMISTIC_MS = 10000;

/**
 * `items` in the order last dropped, until the list itself catches up, so a drop shows at once and
 * the next drag starts from it even while the edit is still being saved (desktop's useTrackReorder).
 */
export function useOptimisticOrder<T>(items: T[], idOf: (item: T) => string) {
  const [pending, setPending] = useState<string[] | null>(null);
  const ordered = useMemo(() => {
    if (!pending) return items;
    const byId = new Map(items.map(item => [idOf(item), item]));
    const held = pending.flatMap(id => byId.get(id) ?? []);
    // Songs added or removed meanwhile: the list's own order wins.
    return held.length === items.length && pending.length === items.length ? held : items;
  }, [items, pending, idOf]);
  // Caught up (or overtaken): let go, so later changes from elsewhere show.
  if (pending && ordered.every((item, index) => item === items[index])) setPending(null);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setPending(null), OPTIMISTIC_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  return [ordered, setPending] as const;
}

/**
 * Row keys that follow a song, not its place: a reordered row moves rather than being drawn
 * anew, so its artwork never blinks. A song listed twice is told apart by which copy it is.
 */
export function rowKeys(ids: string[]) {
  const seen = new Map<string, number>();
  return ids.map(id => {
    const copy = seen.get(id) ?? 0;
    seen.set(id, copy + 1);
    return `${id}#${copy}`;
  });
}

/** Where a row at `index` still sits relative to its place, `left` (1 to 0) of the way back from before `moved`. */
function glide(index: number, moved: { from: number; to: number }, left: number) {
  "worklet";
  const { from, to } = moved;
  if (from < 0 || left <= 0) return 0;
  if (index === to) return (from - to) * ROW_HEIGHT * left;
  if (from > to && index > to && index <= from) return -ROW_HEIGHT * left;
  if (from < to && index >= from && index < to) return ROW_HEIGHT * left;
  return 0;
}

let freshKey = 0;
/**
 * Keys for `after` that carry on those of `before`, so each song keeps its row (and the row its
 * state) as others are added, removed or played; `gone` names rows taken out, so a copy of the same
 * song never inherits one. A song new to the list gets a key that says when it arrived.
 */
export function followKeys(before: string[], beforeKeys: string[], after: string[], gone: ReadonlySet<string>) {
  const pools = new Map<string, string[]>();
  before.forEach((id, index) => {
    if (gone.has(beforeKeys[index])) return;
    const pool = pools.get(id);
    if (pool) pool.push(beforeKeys[index]); else pools.set(id, [beforeKeys[index]]);
  });
  return after.map(id => pools.get(id)?.shift() ?? `${id}~${freshKey++}@${Date.now()}`);
}
/** Whether a key from `followKeys` is for a song that joined the list just now. */
export const arrivedNow = (key: string) => {
  const at = key.lastIndexOf("@");
  return at > 0 && key.includes("~") && Date.now() - Number(key.slice(at + 1)) < 700;
};

/** `ids` with the item at `from` moved to `to`. */
export function moved<T>(ids: T[], from: number, to: number): T[] {
  const next = [...ids];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

const styles = StyleSheet.create({
  lifted: {
    position: "absolute",
    top: 0,
    height: ROW_HEIGHT,
    borderCurve: "continuous",
    shadowColor: colors.pure,
    shadowRadius: 32,
    shadowOffset: { width: 0, height: 18 },
  },
  wash: { backgroundColor: fill.faint },
  // Behind the row, reaching past its sides to the screen's edges at first.
  highlight: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  glow: { backgroundColor: colors.raised, borderCurve: "continuous", shadowColor: colors.text, shadowRadius: 14, shadowOffset: { width: 0, height: 0 } },
  band: { overflow: "hidden", borderCurve: "continuous" },
  card: { flex: 1, overflow: "hidden", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge },
});

