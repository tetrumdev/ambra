import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { StyleSheet, View, type FlatList, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors, fill, haptic, radius, springs } from "./theme";
import { HOLD_MS, PRESS_DELAY_MS, type Frame } from "./Touchable";
import { closeMenu, LiftMark, liftedTop, useLiftSource } from "./shell/ContextMenu";
import { ROW_HEIGHT } from "./TrackRow";

/** Rows are this tall (TrackRow), so a finger's position names the row under it. */
export { ROW_HEIGHT };
/** How close to an edge the finger has to be before the list scrolls by itself. */
const EDGE = 72;
const SCROLL_STEP = 14;
/** A hold that moves less than this is a plain hold: it opens the menu instead. */
const STILL = 8;
/** If the list's data never catches up with a drop (it failed), the rows go back after this. */
const DROP_TIMEOUT_MS = 4000;


type Controller = {
  /** `continued`: the row is already lifted (under its menu), so it doesn't lift again. */
  begin(index: number, absoluteY: number, rowTop: number, continued?: boolean): void;
  move(absoluteY: number): void;
  end(moved: boolean): void;
  cancel(): void;
};

/** What a row needs of its list's reorder; all of it stays the same for the list's life. */
export type RowReorder = Pick<Reorder, "from" | "to" | "controller">;

export type Reorder = {
  /** Which row is lifted, or null. */
  dragging: number | null;
  controller: RefObject<Controller>;
  from: SharedValue<number>;
  to: SharedValue<number>;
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
  /** A drop waiting for the list's data to reorder. */
  const dropped = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const container = useRef<ComponentRef<typeof View> | null>(null);
  const frame = useRef({ top: 0, height: 0 });
  const scroll = useRef(0);
  const rowsTop = useRef(0);
  const touch = useRef({ grab: 0, y: 0, index: -1 });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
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
    lift.set(0);
    catchUp.set(0);
    from.set(-1);
    to.set(-1);
    touch.current.index = -1;
    setDragging(null);
  }, [from, lift, liftedY, catchUp, stopScrolling, to]);
  // The rows come back to rest in the same commit as the reordered data, so nothing jumps.
  useLayoutEffect(() => { if (dropped.current) finish(); }, [data, finish]);
  /** Landed: hand the move to the list, holding the rows where they are until its data catches up. */
  const landed = useCallback((start: number, end: number) => {
    if (start === end) { finish(); return; }
    haptic.soft();
    dropped.current = setTimeout(finish, DROP_TIMEOUT_MS);
    latest.current.onMove(start, end);
  }, [finish]);

  const controller = useRef<Controller>({
    begin: () => {},
    move: () => {},
    end: () => {},
    cancel: () => {},
  });
  useLayoutEffect(() => {
    controller.current = {
      begin(index, absoluteY, rowTop, continued = false) {
        if (dropped.current) finish();
        container.current?.measureInWindow((_, top, __, height) => { frame.current = { top, height }; });
        touch.current = { grab: Math.max(0, Math.min(ROW_HEIGHT, rowTop)), y: absoluteY, index };
        from.set(index);
        to.set(index);
        const y = absoluteY - frame.current.top - touch.current.grab;
        liftedY.set(y);
        // Torn from the menu, the row glides from where it floated to under the finger.
        const floated = continued ? liftedTop() : null;
        catchUp.set(0);
        if (floated !== null) {
          catchUp.set(floated - frame.current.top - y);
          catchUp.set(withSpring(0, springs.lift));
        }
        lift.set(continued ? 1 : withSpring(1, springs.lift));
        setDragging(index);
        if (continued) haptic.drag(); else haptic.hold();
        // Near an edge the list scrolls under the finger, and the row under it follows.
        stopScrolling();
        timer.current = setInterval(() => {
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
        touch.current.y = absoluteY;
        place();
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
        catchUp.set(withSpring(0, springs.land));
        lift.set(withSpring(0, springs.land));
        liftedY.set(withSpring(slot, springs.land, done => { if (done) scheduleOnRN(landed, start, end); }));
      },
      cancel() { controller.current.end(false); },
    };
  });
  useEffect(() => () => { stopScrolling(); if (dropped.current) clearTimeout(dropped.current); }, [stopScrolling]);

  const liftedStyle = useAnimatedStyle(() => {
    const l = Math.max(0, lift.get());
    return {
      transform: [{ translateY: liftedY.get() + catchUp.get() }, { scale: 1 + 0.035 * lift.get() }],
      shadowOpacity: 0.55 * l,
      elevation: Math.round(14 * Math.min(1, l)),
      borderRadius: radius.md * Math.min(1, l),
      left: 10 * Math.min(1, l),
      right: 10 * Math.min(1, l),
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
    listProps,
    containerProps: {
      ref: container,
      onLayout: () => container.current?.measureInWindow((_, top, __, height) => { frame.current = { top, height }; }),
      collapsable: false,
    },
    onRowsLayout: top => { rowsTop.current = top; },
    overlay: dragging !== null ? <Animated.View pointerEvents="none" style={[styles.lifted, liftedStyle]}><Animated.View style={[styles.card, cardStyle]}>{renderLifted(dragging)}<Animated.View style={[StyleSheet.absoluteFill, styles.wash, washStyle]} /></Animated.View></Animated.View> : null,
  };
}

/**
 * A row you hold: it lifts and its menu opens beside it (`onHold`, with where the row is).
 * Letting go keeps the menu. In a list that can be reordered, moving the finger instead closes
 * the menu and carries the row: the others slide out of its way.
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
  const size = useRef({ width: 0, height: ROW_HEIGHT });
  const touch = useRef({ x: 0, y: 0, grab: 0, dragging: false });
  const lifting = useLiftSource();
  /** Pressure building through the hold, so the lift it ends in feels earned. */
  const squeeze = useSharedValue(0);
  const pan = usePanGesture({
    runOnJS: true,
    enabled: enabled && (!!onHold || !!reorder),
    activateAfterLongPress: HOLD_MS,
    // Waits as a press does, so a touch that turns into a scroll never squeezes.
    onBegin: () => { squeeze.set(withDelay(PRESS_DELAY_MS, withTiming(1, { duration: HOLD_MS - PRESS_DELAY_MS, easing: Easing.in(Easing.quad) }))); },
    onActivate: event => {
      touch.current = { x: event.absoluteX, y: event.absoluteY, grab: event.y, dragging: false };
      squeeze.set(withSpring(0, springs.lift));
      haptic.hold();
      onHold?.(index, lifting.mark({ x: event.absoluteX - event.x, y: event.absoluteY - event.y, width: size.current.width, height: size.current.height }));
    },
    onUpdate: event => {
      if (!reorder) return;
      if (!touch.current.dragging) {
        if (Math.hypot(event.absoluteX - touch.current.x, event.absoluteY - touch.current.y) <= STILL) return;
        touch.current.dragging = true;
        closeMenu();
        reorder.controller.current.begin(index, event.absoluteY, touch.current.grab, true);
      }
      reorder.controller.current.move(event.absoluteY);
    },
    onDeactivate: event => {
      if (touch.current.dragging) reorder?.controller.current.end(!event.canceled);
      touch.current.dragging = false;
    },
    onFinalize: event => {
      if (event.canceled && touch.current.dragging) reorder?.controller.current.cancel();
      touch.current.dragging = false;
      // Always: a squeeze still waiting out its delay reads as 0 here, and would otherwise stick.
      squeeze.set(withSpring(0, springs.release));
    },
  });
  const style = useAnimatedStyle(() => {
    const start = from.get();
    const end = to.get();
    const hidden = lifting.hidden.get();
    const pressure = 1 - 0.018 * squeeze.get();
    if (start < 0) return { opacity: 1 - hidden, transform: [{ translateY: withTiming(0, { duration: 0 }) }, { scale: pressure }] };
    const shift = index === start ? 0
      : start < end && index > start && index <= end ? -ROW_HEIGHT
      : start > end && index >= end && index < start ? ROW_HEIGHT : 0;
    // Rows part like water around the carried one: a spring, so a quick sweep never queues up steps.
    return { opacity: index === start ? 0 : 1 - hidden, transform: [{ translateY: withSpring(shift, springs.snappy) }, { scale: pressure }] };
  });
  return (
    <GestureDetector gesture={pan}>
      <Animated.View collapsable={false} onLayout={event => { size.current = { width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height }; }} style={style}>
        <LiftMark.Provider value={lifting.mark}>{children}</LiftMark.Provider>
      </Animated.View>
    </GestureDetector>
  );
}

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
    backgroundColor: colors.raised,
    shadowColor: colors.pure,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 10 },
  },
  wash: { backgroundColor: fill.faint },
  card: { flex: 1, overflow: "hidden", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge },
});

