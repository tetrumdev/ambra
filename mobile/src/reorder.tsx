import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { BlurMask, Canvas, Group, RoundedRect, rect, rrect } from "@shopify/react-native-skia";
import { StyleSheet, View, type FlatList, type GestureResponderEvent, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture, type PanGesture } from "react-native-gesture-handler";
import Animated, { cancelAnimation, Easing, interpolate, makeMutable, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withDelay, withSequence, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { colors, fill, haptic, radius, springs } from "./theme";
import { HOLD_MS, type Frame, type RowLeave } from "./Touchable";
import { morphY, squash, squish, useFluid } from "./shell/fluid";
import { listMoving, onListScroll } from "./shell/scrolling";
import { LAND_MS, RIPPLE_MS, rippleScale, SettleWash, WASH_RETURN_MS } from "./ripple";
import { closeMenu, floatingToken, LiftMark, liftedTop, RowRemoval, useLiftSource } from "./shell/ContextMenu";
import { PressShown, ROW_HEIGHT, rowAt, type LivePlace, type RowIndex } from "./TrackRow";
import { swipeWarmup } from "./shell/SwipeRow";
import { addCarrier, claimTouch, noClaim, type TouchClaim } from "./shell/touches";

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
/** After a hold lifts a row, how long it waits for a drag before its menu opens over the screen (a card, never dragged, opens at once). */
const MENU_DELAY_MS = 260;
/** The least the hold's highlight takes to draw in, however late the row shows its press. */
const MIN_CHARGE_MS = 90;
/**
 * How long a touch waits before a hold's glow starts building (and its lifted card is drawn
 * ahead). Past a plain tap's length, so a tap never shows the hold or re-renders its list.
 */
const CHARGE_DELAY_MS = 180;
/** How far in a lifted row's card stands from its row's sides, and how much it grows. */
const INSET = 10;
const GROW = 0.06;
/**
 * How far a hold's glow draws in on its own, still a touch soft: it goes solid only as the hold
 * actually takes (`settleCharge`), in the same moment the item pops up, however late that comes.
 */
const CHARGE_WAIT = 0.88;
/** How quickly the glow goes solid as the hold takes: together with the pop, not after it. */
const SOLID_MS = 70;
const settleCharge = () => withTiming(1, { duration: SOLID_MS, easing: Easing.out(Easing.quad) });
/** How far past a held row (above and below) its highlight starts, before it draws in to the row. */
const REACH = 26;
/** A binding's other songs drawing in under its carried first one (desktop's drawIn): each one's length, and the stagger between them. */
const DRAW_IN_MS = 230;
const DRAW_IN_STAGGER_MS = 35;
/** Once drawn in, their slots close together: after this long, over this long. */
const CLOSE_DELAY_MS = 170;
const CLOSE_MS = 320;
/** How long a drag's clock runs (the moments songs are picked up are read off it): longer than any drag. */
const GATHER_MS = 600_000;
/** Set down, each of a binding's songs unfolds under the one before it, gathering pace (desktop's expandGroup). */
const UNFOLD_STAGGER_MS = 70;
const UNFOLD_DECAY = 0.72;
const UNFOLD_MS = 300;
/** How far past a binding's ends (in rows) a list scrolls while one of its songs moves within it. */
const PAST_ENDS = 1.5;
const drawEase = Easing.bezierFn(0.55, 0, 0.75, 0.45);
const closeEase = Easing.bezierFn(0.45, 0, 0.2, 1);
const unfoldEase = Easing.out(Easing.cubic);
/** When (ms into the drag) the `k`th song (from 0) under the carried one starts drawing in: nearest first, gathering speed. */
function drawInAt(k: number) {
  "worklet";
  return DRAW_IN_STAGGER_MS * (1 - 0.7 ** k) / 0.3;
}
/** When (ms after the drop) the `k`th song (from 0) under a set-down binding's first starts unfolding. */
function unfoldAt(k: number) {
  "worklet";
  return LAND_MS * 0.5 + UNFOLD_STAGGER_MS * (1 - UNFOLD_DECAY ** k) / (1 - UNFOLD_DECAY);
}
const progress = (value: number) => {
  "worklet";
  return Math.min(1, Math.max(0, value));
};


type Controller = {
  /** A row is being held: its lifted card is drawn ahead (unseen), so the lift shows the moment the hold takes. */
  prepare(index: number, width: number, view: ComponentRef<typeof View> | null): void;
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
  /** A row is lifted and following its finger (not yet handed to its menu). */
  carrying(): boolean;
  /** A second finger scrolls the list under the carried row: content follows it by `dy`. */
  scrollBy(dy: number): void;
  /** A second finger tapped the list at `absoluteY` while a row is carried: the song there is picked up too. */
  pick(absoluteY: number): void;
};

/** What a row needs of its list's reorder; all of it stays the same for the list's life. */
export type RowReorder = Pick<Reorder, "from" | "to" | "controller" | "ripple"> & {
  /** What the drag carries beyond its own row, for lists with bindings (`Reorder.carry`). */
  carry?: Carry;
  /** The list's second-finger scroll (`Reorder.scrollsWith`), which a carried row lets run alongside it. */
  scrollsWith?: PanGesture;
  /** How far the rows sit below their places, easing to 0: a song leaving the top lets them rise. */
  settle?: SharedValue<number>;
  /** A song just moved from `from` to `to` outside a drag (Play Next): `left` eases 1 to 0 as rows glide there. */
  shift?: { moved: SharedValue<{ from: number; to: number }>; left: SharedValue<number> };
};

/** A row drawn in under the carried card: which, when (ms on the drag's clock), how far it had to go to reach the card, and how far aside it stood for the card as it went. */
type Picked = { index: number; at: number; toward: number; aside: number };

/**
 * What a drag carries beyond its own row: the songs picked up with it, drawn in under its card
 * (a binding's first song brings its binding, and a second finger tapping a song adds it, as on the
 * home screen), or the rows a lifted song is kept among (any other bound song, within its binding).
 */
export type Carry = {
  /** The rows drawn in under the card, in the order they were picked up. */
  picks: SharedValue<Picked[]>;
  /** How long since the first song was picked up (ms), or −1: songs are only drawn in once a row is dragged, never for a hold. */
  gather: SharedValue<number>;
  /** The card's stack of songs behind it, 0 to 1. */
  stacked: SharedValue<number>;
  /** The rows a lifted song may move among (−1 when any), and how far the rest have stepped back (0 to 1). */
  within: SharedValue<{ first: number; last: number }>;
  dim: SharedValue<number>;
  /** Rows unfolding back out after a drop, in the order they come out, `clock` ms in. */
  unfold: SharedValue<number[]>;
  clock: SharedValue<number>;
};

export type Reorder = {
  /** Which row is lifted, or null. */
  dragging: number | null;
  controller: RefObject<Controller>;
  from: SharedValue<number>;
  to: SharedValue<number>;
  /** Where the last drop set down (a row index, or −1), and how far its ripple has run, in ms. */
  ripple: { at: SharedValue<number>; clock: SharedValue<number>; landing: SharedValue<number> };
  carry: Carry;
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
  /** For a GestureDetector around the View with `containerProps`: a second finger scrolls the list while a row is carried. */
  scroller: PanGesture;
  /** Stable, for the rows (`RowReorder.scrollsWith`); undefined for a list that doesn't scroll itself. */
  scrollsWith: PanGesture | undefined;
};

/**
 * Hold a song, then drag it: like rearranging an iPhone home screen, the row lifts after the
 * hold, the others slide out of its way, and the list scrolls when it nears an edge. A hold
 * let go without moving opens the song's menu, as before.
 */
export function useReorder({ list, data, count, onMove, renderLifted, scrolls = true, rowOffset = index => index * ROW_HEIGHT, span, pickable, within, resolve, chrome }: {
  list: RefObject<FlatList<never> | FlatList<unknown> | null>;
  /** The rows' data: a dropped row holds its new place until this changes to match. */
  data: unknown;
  count: number;
  /** false turns the drop down: the row goes back to its place. */
  renderLifted(index: number): ReactNode;
  /** The list scrolls itself when a held row nears its edge; a short group inside a page that scrolls doesn't. */
  scrolls?: boolean;
  /** Where a row sits below the rows' top, for a fixed list with something between its rows (Search's sections). Dragging assumes even rows. */
  rowOffset?(index: number): number;
  /** `onMove` gets, after the carried row, the rows picked up with it (in the order they were), which land right after it, in that order. */
  onMove(from: number, to: number, picked: number[]): boolean | void;
  /** How many rows the one at `index` carries, counting itself (a binding's first song carries its binding, which follows it down). Dragging only. */
  span?(index: number): number;
  /**
   * The rows a second finger tapping the row at `index` picks up while `carried` is dragged (a bound
   * song brings its binding), or none. Leave out for a list whose rows can't be picked up together.
   */
  pickable?(carried: number, index: number): number[];
  /** The first and last row the one at `index` may move among (a bound song within its binding); the rest of the list steps back. */
  within?(index: number): readonly [number, number] | undefined;
  /**
   * Where a row carried from `from` toward `to` really lands (a song can't split a binding). `to`
   * counts rows with the ones picked up with it (`picked`) left out, as the list shows them meanwhile.
   */
  resolve?(from: number, to: number, picked: number[]): number;
  /** How much of the list's top and bottom its bars cover, so a scroll kept to a binding still shows past its ends. */
  chrome?: { top: number; bottom: number };
}): Reorder {
  const from = useSharedValue(-1);
  const to = useSharedValue(-1);
  const liftedY = useSharedValue(0);
  /** Eases the lifted row from where the menu held it to under the finger. */
  const catchUp = useSharedValue(0);
  const lift = useSharedValue(0);
  /**
   * Picked up from its hold, the card already looks like the glow it takes over from (its fill,
   * corners and edge), rather than starting see-through as its lift grows; it lets go of that look
   * only as it's set down.
   */
  const solid = useSharedValue(0);
  /** Picked up it draws up, set down it spreads, and wobbles back: see `squish`. */
  const give = useSharedValue(0);
  const rippleAt = useSharedValue(-1);
  const rippleClock = useSharedValue(RIPPLE_MS);
  /** The row (in the list's new order) that the dropped card is still flying into, kept hidden until it lands, or −1. */
  const landing = useSharedValue(-1);
  /** A drop is setting down: the card sinks with the ripple it starts. */
  const settling = useSharedValue(0);
  const ripple = useMemo(() => ({ at: rippleAt, clock: rippleClock, landing }), [rippleAt, rippleClock, landing]);
  const picks = useSharedValue<Picked[]>([]);
  const gather = useSharedValue(-1);
  const stacked = useSharedValue(0);
  const withinRows = useSharedValue({ first: -1, last: -1 });
  const dim = useSharedValue(0);
  const unfold = useSharedValue<number[]>([]);
  const unfoldClock = useSharedValue(0);
  const carry = useMemo<Carry>(() => ({ picks, gather, stacked, within: withinRows, dim, unfold, clock: unfoldClock }),
    [picks, gather, stacked, withinRows, dim, unfold, unfoldClock]);
  /** The rows picked up with the carried one (as `picks`), whether it has moved yet, and when the first was picked up. */
  const picked = useRef<Picked[]>([]);
  const moving = useRef(false);
  const movedAt = useRef(0);
  /** The swallows the card gives as each picked-up song disappears under it. */
  const gulps = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** How far the list may scroll while a song moves within its binding, or null. */
  const scrollRange = useRef<{ min: number; max: number } | null>(null);
  /** The last row the finger was over, before `resolve`. */
  const over = useRef(-1);
  /** The card is still flying into its slot; `landingAt` is the slot. */
  const flying = useRef(false);
  const landingAt = useRef(-1);
  /** The row's sides in the list, so the lifted card sets down exactly over it. */
  const rowLeft = useSharedValue(0);
  const rowWidth = useSharedValue(0);
  /** The menu copy that takes over from the lifted row, or 0. */
  const handedTo = useSharedValue(0);
  /** The menu copy that has taken over (by its token), two frames after it floats; the card hides on it. */
  const handedOver = useSharedValue(0);
  /**
   * The card is drawn (which one, counted in `cards`). Cleared two frames after the row's return:
   * set down, the card looks just like the row under it, and the row sometimes showed a frame late,
   * which left its slot empty for that frame.
   */
  const carding = useSharedValue(0);
  const cards = useRef(0);
  /**
   * The row the card took, for the JS side: `from` follows it on the UI thread two frames after
   * the card is drawn (`stepOut`), so the row never steps out in a frame its card doesn't show.
   */
  const cardRow = useRef(-1);
  const stepping = useSharedValue(0);
  const steps = useRef(0);
  const stepOut = useCallback((row: number) => {
    cardRow.current = row;
    scheduleOnUI((row: number, step: number) => {
      "worklet";
      stepping.set(step);
      requestAnimationFrame(() => requestAnimationFrame(() => { if (stepping.get() === step) from.set(row); }));
    }, row, ++steps.current);
  }, [from, stepping]);
  /** The row is back in the list, and any step out still on its way is called off. */
  const putBack = useCallback(() => {
    cardRow.current = -1;
    stepping.set(0);
    from.set(-1);
  }, [from, stepping]);
  /** The row lifted, but not yet carried: the first move eases it under the finger. */
  const following = useRef(false);
  /** A drop waiting for the list's data to reorder. */
  const dropped = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  /** The row whose lifted card is drawn ahead, unseen, while it's held; `ready` once that's on screen. */
  const [armed, setArmed] = useState<number | null>(null);
  const ready = useRef<number | null>(null);
  useLayoutEffect(() => { ready.current = armed; }, [armed]);
  /**
   * What the card shows, drawn when it takes a row: kept as the list reorders under a drop, which
   * would otherwise show the song now at the old row for the frames until the card follows it, and
   * kept once it's down (`at` −1), so it never changes while it might still be on screen.
   */
  const shownAt = dragging ?? armed;
  const [card, setCard] = useState<{ at: number; node: ReactNode }>({ at: -1, node: null });
  if (shownAt !== null && card.at !== shownAt) setCard({ at: shownAt, node: renderLifted(shownAt) });
  const container = useRef<ComponentRef<typeof View> | null>(null);
  const frame = useRef({ top: 0, height: 0 });
  const scroll = useRef(0);
  /** How far the list can scroll, from its last scroll event (0 until there is one). */
  const scrollEnd = useRef(0);
  const rowsTop = useRef(0);
  const touch = useRef({ grab: 0, y: 0, index: -1 });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const scrollArmed = useRef(false);
  const heldAt = useRef(0);
  const latest = useRef({ count, onMove, rowOffset, span, pickable, within, resolve, chrome });
  useEffect(() => { latest.current = { count, onMove, rowOffset, span, pickable, within, resolve, chrome }; });
  const pickedRows = () => picked.current.map(pick => pick.index);
  /** Where the carried row's own slot is, counted with the picked-up rows' slots closed. */
  const carriedAt = (start: number) => start - picked.current.filter(pick => pick.index < start).length;

  const place = useCallback(() => {
    liftedY.set(touch.current.y - frame.current.top - touch.current.grab);
    // Rows counted with the carried ones closed up, kept to the binding a song moves within.
    const inContent = touch.current.y - frame.current.top + scroll.current - rowsTop.current;
    const { first, last } = withinRows.get();
    const lowest = first >= 0 ? first : 0;
    const highest = first >= 0 ? last : latest.current.count - 1 - picked.current.length;
    const at = Math.max(lowest, Math.min(highest, Math.floor(inContent / ROW_HEIGHT)));
    if (at === over.current) return;
    over.current = at;
    const start = touch.current.index;
    const next = latest.current.resolve && start >= 0 ? latest.current.resolve(start, at, pickedRows()) : at;
    if (next !== to.get()) { to.set(next); haptic.tick(); }
  }, [liftedY, to, withinRows]);
  /** Scrolls the list to `offset` (not past its ends, once a scroll has told how far they are) and moves the carried row's place with it. */
  const scrollTo = useCallback((offset: number) => {
    const end = scrollEnd.current > 0 ? Math.max(scroll.current, scrollEnd.current) : Infinity;
    const range = scrollRange.current;
    const next = Math.max(0, Math.min(end, range ? Math.max(range.min, Math.min(range.max, offset)) : offset));
    if (next === scroll.current) return;
    scroll.current = next;
    list.current?.scrollToOffset({ offset: next, animated: false });
    place();
  }, [list, place]);
  const stopScrolling = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);
  /** The picked-up songs come back out at `rows` (in the order they were picked up), as the card sets down. */
  const unfoldRows = useCallback((rows: number[]) => {
    picked.current = [];
    picks.set([]);
    cancelAnimation(gather);
    gather.set(-1);
    if (!rows.length) return;
    unfold.set(rows);
    const total = unfoldAt(rows.length - 1) + UNFOLD_MS;
    unfoldClock.set(0);
    unfoldClock.set(withTiming(total, { duration: total, easing: Easing.linear }, done => { if (done) unfold.set([]); }));
  }, [gather, picks, unfold, unfoldClock]);
  /** Draws `rows` in under the card, one after another, nearest first; the card swallows each, the last with a bigger gulp. */
  const pickUp = useCallback((rows: number[]) => {
    // The drag's clock runs only once something is picked up, so a plain drag redraws no more rows than it moves.
    if (gather.get() < 0) {
      movedAt.current = Date.now();
      gather.set(0);
      gather.set(withTiming(GATHER_MS, { duration: GATHER_MS, easing: Easing.linear }));
    }
    const now = Date.now() - movedAt.current;
    const start = touch.current.index;
    const card = liftedY.get() + catchUp.get();
    const startC = carriedAt(start);
    const end = to.get();
    const before = picked.current;
    const added = rows.map((index, k) => {
      // Where the row shows now: its slot, less the picked-up rows' slots closed above it, and stood aside for the card.
      const closedAbove = before.reduce((sum, pick) => pick.index < index ? sum + closeEase(progress((now - pick.at - CLOSE_DELAY_MS) / CLOSE_MS)) : sum, 0);
      const at = index - before.filter(pick => pick.index < index).length;
      const aside = startC < end && at > startC && at <= end ? -ROW_HEIGHT : startC > end && at >= end && at < startC ? ROW_HEIGHT : 0;
      const shown = rowsTop.current + latest.current.rowOffset(index) - scroll.current - closedAbove * ROW_HEIGHT + aside;
      return { index, at: now + drawInAt(k), aside, toward: card - shown + 0.3 * ROW_HEIGHT };
    });
    picked.current = [...before, ...added];
    picks.set(picked.current);
    stacked.set(withTiming(1, { duration: 160 }));
    added.forEach((pick, k) => {
      const size = k === added.length - 1 ? 0.8 : 0.3;
      gulps.current.push(setTimeout(() => give.set(withSequence(withTiming(size, { duration: 60 }), withSpring(0, springs.lift))), drawInAt(k) + DRAW_IN_MS * 0.7));
    });
    // The rows close up around the card: where the finger is counts again.
    over.current = -1;
    place();
  }, [catchUp, gather, give, liftedY, picks, place, stacked, to]);
  /** Lets go of what the drag carried: the list scrolls freely, and the rest of it comes back. */
  const letGo = useCallback(() => {
    for (const gulp of gulps.current) clearTimeout(gulp);
    gulps.current = [];
    scrollRange.current = null;
    moving.current = false;
    if (dim.get() > 0) dim.set(withTiming(0, { duration: 180 }));
  }, [dim]);
  const finish = useCallback(() => {
    stopScrolling();
    letGo();
    // Never set down (its list never took the drop): the picked-up songs unfold where they were.
    unfoldRows(cardRow.current >= 0 ? pickedRows() : []);
    stacked.set(0);
    withinRows.set({ first: -1, last: -1 });
    if (dropped.current) clearTimeout(dropped.current);
    dropped.current = null;
    cancelAnimation(liftedY);
    cancelAnimation(lift);
    flying.current = false;
    landing.set(-1);
    settling.set(0);
    scheduleOnUI((card: number) => {
      "worklet";
      requestAnimationFrame(() => requestAnimationFrame(() => { if (carding.get() === card) carding.set(0); }));
    }, cards.current);
    lift.set(0);
    solid.set(0);
    catchUp.set(0);
    putBack();
    to.set(-1);
    touch.current.index = -1;
    setDragging(null);
    setArmed(null);
    setCard(shown => ({ ...shown, at: -1 }));
  }, [lift, liftedY, catchUp, stopScrolling, to, landing, settling, carding, solid, letGo, unfoldRows, stacked, withinRows, putBack]);
  // Once the menu's copy floats where the lifted row is, the row is the menu's to put back: two
  // frames on, as the copy's first frame can come up empty, and the card has stood in until then.
  useAnimatedReaction(() => handedTo.get() > 0 && floatingToken.get() === handedTo.get(), (taken, before) => {
    if (!taken || before) return;
    const token = handedTo.get();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (handedTo.get() !== token) return;
      handedOver.set(token);
      scheduleOnRN(finish);
    }));
  });
  useLayoutEffect(() => { if (dragging !== null && !flying.current) stepOut(dragging); }, [dragging, stepOut]);
  // The rows come back to rest in the same commit as the reordered data, so nothing jumps; a card
  // still flying keeps its new row hidden until it lands there.
  useLayoutEffect(() => {
    if (!dropped.current) return;
    clearTimeout(dropped.current);
    dropped.current = null;
    // The picked-up songs unfold under the carried one, at its new place, as the list takes it.
    unfoldRows(picked.current.map((_, k) => landingAt.current + 1 + k));
    if (!flying.current) { finish(); return; }
    landing.set(landingAt.current);
    putBack();
    to.set(-1);
  }, [data, finish, putBack, to, landing, unfoldRows]);
  /** The card is down: the row takes its place (once the list has the new order). */
  const landed = useCallback(() => {
    flying.current = false;
    if (!dropped.current) finish();
  }, [finish]);

  const controller = useRef<Controller>({
    prepare: () => {},
    begin: () => {},
    move: () => {},
    handOff: () => {},
    end: () => {},
    cancel: () => {},
    carrying: () => false,
    scrollBy: () => {},
    pick: () => {},
  });
  useLayoutEffect(() => {
    const layoutCard = (width: number, view: ComponentRef<typeof View> | null) => {
      // The row's side within the list, both measured in the shadow tree so what it misses cancels out.
      let left = 0;
      view?.measureInWindow(x => { left = x; });
      container.current?.measureInWindow(x => { left -= x; });
      rowLeft.set(left);
      rowWidth.set(width);
    };
    controller.current = {
      prepare(index, width, view) {
        // Lay out the hidden copy during the glow. A zero-width card can't replace the row on the first frame.
        if (dragging === null) {
          layoutCard(width, view);
          liftedY.set(rowsTop.current + latest.current.rowOffset(index) - scroll.current);
        }
        setArmed(index);
      },
      begin(index, absoluteY, rowTop, row, view, continued = false) {
        // A drop still landing is done at once: a new hold starts from the list as it now is.
        if (dropped.current || flying.current) finish();
        letGo();
        // A binding still unfolding from the last drop is open at once.
        cancelAnimation(unfoldClock);
        unfold.set([]);
        handedTo.set(0);
        following.current = !continued;
        // Where the list is on screen, from the held row: touches report where views really are, but
        // measureInWindow reads the shadow tree, which misses the transforms Reanimated sets straight
        // on views (the app receding behind a sheet), and the card would land off its slot.
        frame.current.top = row.y - (rowsTop.current + latest.current.rowOffset(index) - scroll.current);
        touch.current = { grab: Math.max(0, Math.min(ROW_HEIGHT, rowTop)), y: absoluteY, index };
        layoutCard(row.width, view);
        // The row steps out once its lifted card is drawn (below), so there's never a frame of neither.
        to.set(index);
        over.current = index;
        picked.current = [];
        picks.set([]);
        const range = latest.current.within?.(index);
        withinRows.set(range ? { first: range[0], last: range[1] } : { first: -1, last: -1 });
        if (range) {
          // The list scrolls only toward the binding's songs out of sight, and only a little past its ends.
          const { rowOffset, chrome } = latest.current;
          const past = PAST_ENDS * ROW_HEIGHT;
          const top = rowsTop.current + rowOffset(range[0]) - (chrome?.top ?? 0) - past;
          const bottom = rowsTop.current + rowOffset(range[1]) + ROW_HEIGHT - frame.current.height + (chrome?.bottom ?? 0) + past;
          scrollRange.current = { min: Math.min(scroll.current, top), max: Math.max(scroll.current, bottom) };
        }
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
        solid.set(1);
        if (!continued) squish(give, -1);
        carding.set(++cards.current);
        // Its card is already drawn: the row steps out now, not a render later (a busy moment made that a visible wait).
        if (ready.current === index) stepOut(index);
        setDragging(index);
        if (continued) haptic.drag();
        // Near an edge the list scrolls under the finger, and the row under it follows; only once
        // the row has been moved (no menu will open), so a row held still by the edge stays put.
        stopScrolling();
        scrollArmed.current = continued;
        heldAt.current = absoluteY;
        if (scrolls) timer.current = setInterval(() => {
          if (!scrollArmed.current) return;
          const y = touch.current.y - frame.current.top;
          const speed = y < EDGE ? -SCROLL_STEP * (1 - y / EDGE) : y > frame.current.height - EDGE ? SCROLL_STEP * (1 - (frame.current.height - y) / EDGE) : 0;
          if (speed) scrollTo(scroll.current + speed);
        }, 16);
      },
      move(absoluteY) {
        if (touch.current.index < 0) return;
        if (Math.abs(absoluteY - heldAt.current) > MOVED) scrollArmed.current = true;
        touch.current.y = absoluteY;
        const before = liftedY.get() + catchUp.get();
        // Dragged, not just held: the rest of the list steps back from a song moving within its
        // binding, and a binding's songs are drawn in under its first, their slots closing after.
        if (!moving.current) {
          moving.current = true;
          if (withinRows.get().first >= 0) dim.set(withTiming(1, { duration: 180 }));
          place();
          const start = touch.current.index;
          const span = latest.current.span?.(start) ?? 1;
          if (span > 1) pickUp(Array.from({ length: span - 1 }, (_, k) => start + 1 + k));
        } else place();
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
        const start = cardRow.current;
        stopScrolling();
        touch.current.index = -1;
        letGo();
        if (start < 0) { finish(); return; }
        const rows = pickedRows();
        const startC = carriedAt(start);
        // Songs picked up from elsewhere gather after the carried one even where it started.
        const gathers = rows.some((index, k) => index !== start + 1 + k);
        // A list can turn a drop down (a bound song outside its binding): the card flies home instead.
        const taken = moved && (to.get() !== startC || gathers) && latest.current.onMove(start, to.get(), rows) !== false;
        // Taken, the carried row lands at `to` in the new order; turned down, back at its own row.
        const end = taken ? to.get() : start;
        if (!taken) to.set(startC);
        // The row flies into its slot and settles there, rather than vanishing where it was let go.
        const slot = rowsTop.current + latest.current.rowOffset(Math.max(0, end)) - scroll.current;
        // The move goes to the list at once, so the drop registers instantly; the card shrinks back
        // into its slot over the top, and the row takes its place when it's down.
        // Felt as the card bottoms out in its slot, where the ripple starts.
        setTimeout(haptic.settle, LAND_MS);
        flying.current = true;
        landingAt.current = end;
        if (taken) dropped.current = setTimeout(finish, DROP_TIMEOUT_MS);
        else if (rows.length) {
          // Nothing for the list to redraw: the picked-up songs unfold back where they were as the card sets down over its slot.
          landing.set(start);
          putBack();
          to.set(-1);
          unfoldRows(rows);
        }
        // The ripple starts as the card is set down, not after: it sinks into its slot with the drop.
        rippleAt.set(end);
        rippleClock.set(0);
        rippleClock.set(withTiming(RIPPLE_MS, { duration: RIPPLE_MS, easing: Easing.linear }));
        settling.set(1);
        const land = { duration: LAND_MS, easing: Easing.out(Easing.cubic) };
        catchUp.set(withTiming(0, land));
        lift.set(withTiming(0, land));
        solid.set(0);
        squish(give, 1);
        liftedY.set(withTiming(slot, land, done => { if (done) scheduleOnRN(landed); }));
      },
      cancel() { controller.current.end(false); },
      carrying: () => touch.current.index >= 0,
      scrollBy(dy) { if (scrolls && touch.current.index >= 0) scrollTo(scroll.current - dy); },
      pick(absoluteY) {
        const start = touch.current.index;
        const { pickable, count } = latest.current;
        if (start < 0 || !moving.current || !pickable) return;
        // The row shown under the finger: counted with the picked-up rows' slots closed, and the rows
        // between the carried row's slot and where it would land standing aside for it.
        const shown = Math.floor((absoluteY - frame.current.top + scroll.current - rowsTop.current) / ROW_HEIGHT);
        const startC = carriedAt(start);
        const end = to.get();
        if (shown === end) return;
        const at = startC < end && shown >= startC && shown < end ? shown + 1 : startC > end && shown > end && shown <= startC ? shown - 1 : shown;
        const taken = new Set(pickedRows());
        let index = -1;
        for (let row = 0, place = 0; row < count && index < 0; row++) {
          if (taken.has(row)) continue;
          if (place === at) index = row;
          place++;
        }
        if (index < 0 || index === start) return;
        const rows = pickable(start, index);
        if (!rows.length || rows.some(row => row === start || taken.has(row))) return;
        haptic.drag();
        pickUp(rows);
      },
    };
  });
  useEffect(() => () => { stopScrolling(); if (dropped.current) clearTimeout(dropped.current); }, [stopScrolling]);
  useEffect(() => addCarrier(() => controller.current.carrying()), []);

  // A second finger anywhere on the list scrolls it under the carried row. One gesture on the list's
  // container sees both fingers; it must run alongside the carried row's own (see ReorderRow's
  // `simultaneousWith`), or the gesture system won't let it start while the row's is active.
  // A tap with it instead picks up the song tapped, as tapping other apps does on the home screen.
  const second = useRef<{ id: number; y: number; from: number; scrolling: boolean } | null>(null);
  const scroller = usePanGesture({
    runOnJS: true,
    enabled: scrolls,
    manualActivation: true,
    // One finger never recognizes, so a single-finger swipe isn't held waiting on activation (that blocked the sheet's drag).
    minPointers: 2,
    cancelsJSResponder: false,
    onTouchesDown: event => {
      const point = event.changedTouches[0];
      if (second.current || !point || event.numberOfTouches < 2 || !controller.current.carrying()) return;
      second.current = { id: point.id, y: point.absoluteY, from: point.absoluteY, scrolling: false };
      GestureStateManager.activate(event.handlerTag);
    },
    onTouchesMove: event => {
      const held = second.current;
      const point = held && event.allTouches.find(other => other.id === held.id);
      if (!held || !point) return;
      if (!held.scrolling) {
        if (Math.abs(point.absoluteY - held.from) <= STILL) return;
        held.scrolling = true;
        held.y = point.absoluteY;
      }
      controller.current.scrollBy(point.absoluteY - held.y);
      held.y = point.absoluteY;
    },
    onTouchesUp: event => {
      const held = second.current;
      const point = held && event.changedTouches.find(other => other.id === held.id);
      if (!held || !point) return;
      second.current = null;
      if (!held.scrolling) controller.current.pick(point.absoluteY);
    },
    onTouchesCancel: event => { if (event.changedTouches.some(point => point.id === second.current?.id)) second.current = null; },
    onFinalize: () => { second.current = null; },
  });
  // Rows only need its handler tag, which never changes: the first object keeps them from re-rendering.
  const [scrollsWith] = useState(scroller);

  // The same card the menu lifts (ContextMenu's LiftedRow), so either can take over from the other.
  // Carried quickly, the card draws out along its path a touch, and firms up when it stops.
  const carried = useFluid(liftedY);
  // Keep visibility on the same fast path as the source row, independent of the card's layout updates.
  const visibility = useAnimatedStyle(() => {
    const handed = handedTo.get() > 0 && handedOver.get() === handedTo.get();
    // Gone just after the row's return (see `carding`), so there's never a frame of neither.
    return { opacity: handed || !carding.get() ? 0 : 1 };
  });
  const liftedStyle = useAnimatedStyle(() => {
    const l = Math.min(1, Math.max(0, lift.get()));
    return {
      transform: [{ translateY: liftedY.get() + catchUp.get() }, { scale: (1 + GROW * l) * (settling.get() ? rippleScale(rippleAt.get(), rippleAt.get(), rippleClock.get()) : 1) }, ...morphY(carried.get(), 0.35 * l), ...squash(give.get() * l)],
      shadowOpacity: 0.8 * l,
      elevation: Math.round(20 * l),
      // The card's fill fades as it lands, so the row it hands back to never pops out of a box.
      // Rounded: a tiny `l` prints as 1.2e-7, which isn't a valid color and crashes the native side.
      backgroundColor: `rgba(18, 18, 18, ${Math.round(1000 * Math.max(l, solid.get())) / 1000})`,
      borderRadius: radius.md * Math.max(l, solid.get()),
      left: rowLeft.get() + INSET * l,
      width: rowWidth.get() - 2 * INSET * l,
    };
  });
  // The shadow lives on the outer view; this one clips the row to the lifted card's corners.
  const cardStyle = useAnimatedStyle(() => {
    const l = Math.max(solid.get(), Math.min(1, Math.max(0, lift.get())));
    return { borderRadius: radius.md * l, borderColor: `rgba(255, 255, 255, ${Math.round(140 * l) / 1000})` };
  });
  const washStyle = useAnimatedStyle(() => ({ opacity: Math.max(solid.get(), Math.min(1, Math.max(0, lift.get()))) }));
  // A carried binding's songs stack up behind its card (desktop's stacked ghost), and settle with it.
  const stackStyle = useAnimatedStyle(() => ({ opacity: stacked.get() * progress(lift.get()) }));
  // One element for as long as the card shows the same song, so taking a row or setting it down (a
  // render) never redraws the card's views: redrawn, the card vanished for a frame or two as it lifted.
  const overlay = useMemo(() => card.node !== null ? <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, visibility]}>
    <Animated.View style={[styles.lifted, liftedStyle]}>
      <Animated.View style={[styles.stack, stackStyle]} />
      <Animated.View style={[styles.card, cardStyle]}>{card.node}<Animated.View style={[StyleSheet.absoluteFill, styles.wash, washStyle]} /></Animated.View>
    </Animated.View>
  </Animated.View> : null, [card.node, visibility, liftedStyle, stackStyle, cardStyle, washStyle]);
  const listProps = useMemo(() => ({
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      // The list's ListScrollbar reports the scroll (noteScroll); reporting it here too counted it twice.
      scroll.current = contentOffset.y;
      scrollEnd.current = Math.max(0, contentSize.height - layoutMeasurement.height);
    },
    scrollEventThrottle: 16,
    scrollEnabled: dragging === null,
  }), [dragging]);
  return {
    dragging,
    controller,
    from,
    to,
    ripple,
    carry,
    listProps,
    containerProps: {
      ref: container,
      onLayout: event => { frame.current.height = event.nativeEvent.layout.height; },
      collapsable: false,
    },
    onRowsLayout: top => { rowsTop.current = top; },
    scroller,
    scrollsWith: scrolls ? scrollsWith : undefined,
    overlay,
  };
}

/**
 * A row you hold: a highlight spans the screen, then draws in to the row with a glow, and the
 * row lifts with one firm tap. In a list that can be reordered, the menu waits a beat so a drag
 * can start first; letting go, or holding still, opens it beside the row (`onHold`, with where the
 * row is). Moving the finger while the menu is up closes it and carries the row.
 */
export function ReorderRow({ index, held = 0, reorder, enabled = true, drag = true, onHold, children }: {
  index: RowIndex;
  /** With a `LivePlace`: how far its list's order has moved the row back against its `lead`, drawn with that order. */
  held?: number;
  /** Leave out for lists whose order can't change. */
  reorder?: RowReorder;
  enabled?: boolean;
  /** false: held, it lifts and sets back down as a reorderable row does, but doesn't follow the finger (a list whose order is fixed). */
  drag?: boolean;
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
  const nothing = useSharedValue<Picked[]>([]);
  const none = useSharedValue({ first: -1, last: -1 });
  const closed = useSharedValue<number[]>([]);
  const picks = reorder?.carry?.picks ?? nothing;
  const gather = reorder?.carry?.gather ?? unused;
  const within = reorder?.carry?.within ?? none;
  const dim = reorder?.carry?.dim ?? resting;
  const unfold = reorder?.carry?.unfold ?? closed;
  const unfoldClock = reorder?.carry?.clock ?? resting;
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
  // A list can keep it current itself (see `LivePlace`), so the row isn't redrawn when only its place changes.
  const own = useSharedValue(rowAt(index));
  const place = typeof index === "number" ? own : index.shared;
  const lead = typeof index === "number" ? resting : index.lead;
  useLayoutEffect(() => { if (typeof index === "number") own.set(index); }, [index, own]);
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
  /** How wide the row is. */
  const width = useSharedValue(0);
  /** When the touch landed, and whether it is still down. */
  const began = useRef(0);
  const down = useRef(false);
  /**
   * The row showed the touch as a press, which waits out the list's own touch delay and the press
   * delay, so a slow start of a scroll is already the list's by now and never reaches here. The
   * highlight takes what is left of the hold to build.
   */
  /** The highlight has started building for this touch. */
  const charging = useRef(false);
  /** Where the touch landed, so a finger that starts to move (a scroll) never lights the row. */
  const landed = useRef({ x: 0, y: 0 });
  const pressShown = useCallback(() => {
    // Also reached from the row's own press-in, which a quick tap fires on release: too early for a hold.
    if (!down.current || catching.current || touch.current.held || charging.current || Date.now() - began.current < CHARGE_DELAY_MS - 10) return;
    charging.current = true;
    reorder?.controller.current.prepare(rowAt(index), size.current.width, view.current);
    charge.set(withTiming(CHARGE_WAIT, { duration: Math.max(MIN_CHARGE_MS, HOLD_MS - (Date.now() - began.current)), easing: Easing.inOut(Easing.sin) }));
  }, [charge, reorder, index]);
  const clearTimers = () => { for (const timer of timers.current) clearTimeout(timer); timers.current = []; };
  /** Stops listening for the list moving under this touch. */
  const unwatch = useRef<(() => void) | null>(null);
  const stopWatching = () => { unwatch.current?.(); unwatch.current = null; };
  useEffect(() => stopWatching, []);
  /** This touch's finger (see touches.ts): a second finger, or two landing together, never lifts a row. */
  const claim = useRef<TouchClaim>(noClaim);
  useEffect(() => () => claim.current.release(), []);
  /** The touch is no longer a hold (a scroll started under it, or another finger called it off): the highlight lets go, and nothing lifts. */
  const drop = () => {
    stopWatching();
    if (touch.current.held) return;
    catching.current = true;
    down.current = false;
    clearTimers();
    if (charging.current) charge.set(withSpring(0, springs.release));
  };
  useEffect(() => clearTimers, []);
  /** The menu opens over the lifted row, its copy taking the row's place. */
  const openHeld = () => {
    clearTimers();
    if (!touch.current.waiting) return;
    touch.current.waiting = false;
    const frame = mark({ ...touch.current.frame, raised: true });
    reorder?.controller.current.handOff(frame.token ?? 0);
    onHold?.(rowAt(index), frame);
  };
  const pan = usePanGesture({
    runOnJS: true,
    enabled: enabled && (!!onHold || !!reorder),
    activateAfterLongPress: HOLD_MS,
    simultaneousWith: reorder?.scrollsWith,
    onBegin: event => {
      claim.current.release();
      claim.current = claimTouch(event.absoluteX, event.absoluteY, drop);
      catching.current = listMoving() || !claim.current.ok;
      if (catching.current) return;
      touch.current.held = false;
      // Lights up only once the row itself shows the touch as a press (`pressShown`), as scrolling past it never does.
      began.current = Date.now();
      down.current = true;
      charge.set(0);
      charging.current = false;
      landed.current = { x: event.absoluteX, y: event.absoluteY };
      clearTimers();
      // Any list moving under the touch ends it as a scroll, all at once: no glow left half built, and no lift after.
      stopWatching();
      unwatch.current = onListScroll(drop);
      // Built from the touch itself, after the press delay, rather than when the row shows the press:
      // inside a scroll view that comes late, which left the highlight a frame or two to draw in.
      timers.current.push(setTimeout(pressShown, CHARGE_DELAY_MS));
    },
    onTouchesMove: event => {
      const point = event.allTouches[0];
      if (!point || touch.current.held || !down.current) return;
      if (Math.hypot(point.absoluteX - landed.current.x, point.absoluteY - landed.current.y) <= STILL) return;
      // The finger is moving off before the hold: a scroll starting, so the highlight lets go.
      down.current = false;
      clearTimers();
      if (charging.current) charge.set(withSpring(0, springs.release));
    },
    onActivate: event => {
      clearTimers();
      stopWatching();
      if (catching.current) return;
      const frame = { x: event.absoluteX - event.x, y: event.absoluteY - event.y, width: size.current.width, height: size.current.height };
      touch.current = { x: event.absoluteX, y: event.absoluteY, grab: event.y, frame, held: true, dragging: false, waiting: false };
      haptic.hold();
      // The lifted card (or the menu's copy) covers the row by now; the highlight goes unseen.
      charge.set(withSequence(settleCharge(), withDelay(150, withTiming(0, { duration: 0 }))));
      if (!reorder) { onHold?.(rowAt(index), mark(frame)); return; }
      reorder.controller.current.begin(rowAt(index), event.absoluteY, event.y, frame, view.current);
      if (!onHold) return;
      touch.current.waiting = true;
      timers.current.push(setTimeout(openHeld, MENU_DELAY_MS));
    },
    onUpdate: event => {
      if (catching.current) return;
      if (!reorder || !drag || touch.current.dragging) { if (touch.current.dragging) reorder?.controller.current.move(event.absoluteY); return; }
      if (Math.hypot(event.absoluteX - touch.current.x, event.absoluteY - touch.current.y) <= STILL) return;
      touch.current.dragging = true;
      if (touch.current.waiting) {
        // Moved before the menu came: the lifted row just goes with the finger.
        clearTimers();
        touch.current.waiting = false;
      } else {
        closeMenu();
        reorder.controller.current.begin(rowAt(index), event.absoluteY, touch.current.grab, touch.current.frame, view.current, true);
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
      down.current = false;
      stopWatching();
      claim.current.release();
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
    // Outside the binding a song moves within, the row steps back.
    const { first, last } = within.get();
    const shown = (first >= 0 && (index < first || index > last) ? 1 - 0.7 * dim.get() : 1) * (1 - hidden);
    if (start < 0) {
      // Set down, the picked-up songs unfold one after another, and the rows below make room as they do.
      const rows = unfold.get();
      let open = 0;
      let reveal = 1;
      if (rows.length) {
        const clock = unfoldClock.get();
        for (let k = 0; k < rows.length; k++) {
          const out = unfoldEase(progress((clock - unfoldAt(k)) / UNFOLD_MS));
          if (rows[k] < index) open -= (1 - out) * ROW_HEIGHT;
          else if (rows[k] === index) { reveal = out; open -= (1 - out) * ROW_HEIGHT / 2; }
        }
      }
      return {
        opacity: index === landing.get() ? 0 : shown * reveal,
        transform: [{ translateY: withTiming(settle.get() + glide(index, shiftMoved.get(), shiftLeft.get()), { duration: 0 }) }, { translateY: open + lead.get() * ROW_HEIGHT }, { scale: rippleScale(index, rippleAt.get(), rippleClock.get()) }, { scaleY: 0.4 + 0.6 * reveal }],
      };
    }
    // The picked-up rows' slots close behind the card; the rest count places without them.
    const clock = gather.get();
    let closedAbove = 0;
    let above = 0;
    let carriedAbove = 0;
    let mine: Picked | null = null;
    for (const pick of picks.get()) {
      if (pick.index === index) mine = pick;
      else if (pick.index < index) {
        closedAbove += closeEase(progress((clock - pick.at - CLOSE_DELAY_MS) / CLOSE_MS));
        above++;
      }
      if (pick.index < start) carriedAbove++;
    }
    if (mine) {
      // Picked up: drawn in under the card, from where it stood.
      const t = progress((clock - mine.at) / DRAW_IN_MS);
      const drawn = drawEase(t);
      return {
        opacity: interpolate(t, [0.15, 0.7], [1, 0], "clamp") * (1 - hidden),
        transform: [{ translateY: mine.aside }, { translateY: (lead.get() - closedAbove) * ROW_HEIGHT + mine.toward * drawn }, { scale: 1 - 0.65 * drawn }, { scaleY: 1 }],
      };
    }
    const at = index - above;
    const startAt = start - carriedAbove;
    const shift = index === start ? 0
      : startAt < end && at > startAt && at <= end ? -ROW_HEIGHT
      : startAt > end && at >= end && at < startAt ? ROW_HEIGHT : 0;
    // A drop's ripple goes by where rows stand now, before the list has taken the new order.
    const swell = rippleScale(index === start ? end : at + shift / ROW_HEIGHT, rippleAt.get(), rippleClock.get());
    // Rows part like water around the carried one: a spring, so a quick sweep never queues up steps.
    return { opacity: index === start ? 0 : shown, transform: [{ translateY: withSpring(shift, springs.snappy) }, { translateY: (lead.get() - closedAbove) * ROW_HEIGHT }, { scale: swell }, { scaleY: 1 }] };
  });
  return (
    <GestureDetector gesture={pan}>
      <Animated.View ref={view} collapsable={false} onLayout={event => { size.current = { width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height }; width.set(event.nativeEvent.layout.width); }} style={[held ? { top: -held * ROW_HEIGHT } : null, style]}>
        <HoldHighlight charge={charge} width={width} />
        <RowRemoval.Provider value={removal}><LiftMark.Provider value={mark}><SettleWash.Provider value={wash}><PressShown.Provider value={enabled && (!!onHold || !!reorder) ? pressShown : null}>{children}</PressShown.Provider></SettleWash.Provider></LiftMark.Provider></RowRemoval.Provider>
      </Animated.View>
    </GestureDetector>
  );
}

/** How blurred the highlight is at its widest; the blur shrinks with it, to a crisp edge as it becomes the card. */
const PULL_BLUR = 40;
/** How far past its rect the highlight's canvas runs, so the widest, blurriest glow is never cut off. */
const PULL_ROOM = 160;
/**
 * Where a held row's glow starts: in from its sides (the blur carries it out nearly to the screen's
 * edges, fading before them, so it reads as a pool of light) and well past its top and bottom.
 */
const ROW_REACH_X = -20;
const ROW_REACH_Y = 34;
/** The card the glow becomes: the lifted card's fill with its wash (see `lifted` and `wash`), so the two hand over unseen. */
const HELD_FILL = "#1c1c1c";

/**
 * A hold's highlight, a glow pulled in to a card: it starts as a wide, faint, heavily blurred glow
 * reaching `reachX`/`reachY` past every side, and as the hold builds (`charge` 0 to 1) it draws in,
 * brightens and sharpens all at once, one shape throughout, until it is the crisp card itself.
 */
type PulledProps = { charge: SharedValue<number>; width: SharedValue<number> | number; height: number; corner: number; reachX: number; reachY: number; /** The blur at its widest. */ spread?: number };
function PulledHighlight(props: PulledProps) {
  // Made only while a hold builds: every row and card kept a Skia canvas (its own renderer and
  // native surface) mounted, and building a list's worth of them held up every page that opened.
  // HoldWarmup has Skia's blur ready, so one made as the charge starts shows within its first frames.
  const [live, setLive] = useState(false);
  const { charge } = props;
  useAnimatedReaction(() => charge.get() > 0, (now, before) => { if (now !== before && (now || before !== null)) scheduleOnRN(setLive, now); });
  return live ? <PulledGlow {...props} /> : null;
}

function PulledGlow({ charge, width, height, corner, reachX, reachY, spread = PULL_BLUR }: PulledProps) {
  const shape = useDerivedValue(() => {
    const open = 1 - Math.min(1, Math.max(0, charge.get()));
    const w = typeof width === "number" ? width : width.get();
    const x = open * reachX;
    const y = open * reachY;
    // Rounder while spread, so the widest glow reads as a soft pool rather than a box.
    const r = corner + open * Math.max(reachX, reachY);
    return rrect(rect(PULL_ROOM - x, PULL_ROOM - y, Math.max(1, w) + 2 * x, height + 2 * y), r, r);
  });
  // Never quite 0: Skia makes no blur at all for a zero sigma, and 0.5 already reads as a crisp edge.
  const blur = useDerivedValue(() => Math.max(0.5, spread * (1 - Math.min(1, Math.max(0, charge.get())))));
  // Faint while it's a wide pool, coming up to full as it draws in.
  const opacity = useDerivedValue(() => {
    const c = Math.min(1, Math.max(0, charge.get()));
    return Math.min(1, c * 4) * (0.45 + 0.55 * c);
  });
  // The card's hairline edge only comes in over the last of the draw-in, once the blur has nearly gone.
  const edgeOpacity = useDerivedValue(() => {
    const late = Math.max(0, Math.min(1, charge.get()) * 2 - 1);
    return late * late * (3 - 2 * late);
  });
  // Sized to nothing once the glow has gone, in the moment before it's taken down.
  const frame = useAnimatedStyle(() => {
    const showing = charge.get() > 0;
    const w = typeof width === "number" ? width : width.get();
    return { width: showing ? Math.max(1, w) + PULL_ROOM * 2 : 0, height: showing ? height + PULL_ROOM * 2 : 0 };
  });
  return (
    <Animated.View pointerEvents="none" style={[styles.pulled, frame]}>
      <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Group opacity={opacity}>
          <RoundedRect rect={shape} color={HELD_FILL}><BlurMask blur={blur} style="normal" /></RoundedRect>
        </Group>
        <RoundedRect rect={shape} color={fill.edge} style="stroke" strokeWidth={StyleSheet.hairlineWidth} opacity={edgeOpacity} />
      </Canvas>
    </Animated.View>
  );
}

/**
 * Draws one blurred shape, unseen, as the app starts: Skia sets up its blur on first use, which
 * otherwise takes the first hold's whole draw-in and the glow shows only at the very end.
 */
export const HoldWarmup = memo(function HoldWarmup() {
  return <Canvas pointerEvents="none" style={styles.warmup}><RoundedRect x={4} y={4} width={8} height={8} r={2} color={HELD_FILL}><BlurMask blur={6} style="normal" /></RoundedRect>{swipeWarmup}</Canvas>;
});

/** The held row's highlight: a glow past the row's sides, top and bottom, pulled in to the row's own card as the hold builds. */
export function HoldHighlight({ charge, width }: { charge: SharedValue<number>; width: SharedValue<number> }) {
  return <PulledHighlight charge={charge} width={width} height={ROW_HEIGHT} corner={radius.md} reachX={ROW_REACH_X} reachY={ROW_REACH_Y} />;
}

/**
 * The hold's highlight for something that isn't a list row (a card): it builds from the touch
 * after the press delay, as a row's does, and lets go if the finger moves off (a scroll starting).
 * Spread `handlers` on the view around it; call `held` once the hold has lifted it.
 */
let raisedOrder = 0;
/** A stacking order above everything raised before: the last thing touched draws over its neighbours, so its highlight isn't covered. */
export const raiseOrder = () => ++raisedOrder;

/** A touch that caught a moving row has to hold this much longer to count, so stopping the row never opens a menu. */
const CATCH_EXTRA_MS = 250;

export function useHoldCharge({ moving, onCatch }: {
  /** Whether the row it's in is still moving (gliding or settling into place) as the touch lands. */
  moving?: () => boolean;
  /** Called after a longer hold on a touch that caught the row moving: the press itself never registers then, as the row takes it. */
  onCatch?: () => void;
} = {}) {
  const charge = useSharedValue(0);
  const order = useSharedValue(0);
  /**
   * The card (and its glow with it) pops up as the hold takes, the moment a held row lifts, to the
   * size its menu copy floats at; it stays still while the hold builds, so its glow never shifts on it.
   */
  const pop = useSharedValue(0);
  /** Its wobble as it pops up, the same one a held row gives as it lifts. */
  const give = useSharedValue(0);
  // Back down once its glow is gone: under its menu copy by then, or let go before the hold took.
  useAnimatedReaction(() => charge.get() === 0, gone => { if (gone) pop.set(0); });
  /** For the view around it: over its neighbours from the moment it's touched. */
  const lift = useAnimatedStyle(() => ({ zIndex: order.get(), transform: [{ scale: 1 + GROW * pop.get() }, ...squash(give.get())] }));
  const touch = useSharedValue({ x: 0, y: 0, down: false, held: false, timer: 0, caught: 0 });
  /** Stops listening for the list moving under this touch. */
  const unwatch = useRef<(() => void) | null>(null);
  const stop = () => {
    const { timer, caught } = touch.get();
    if (timer) clearTimeout(timer);
    if (caught) clearTimeout(caught);
    unwatch.current?.();
    unwatch.current = null;
  };
  useEffect(() => () => unwatch.current?.(), []);
  const letGo = () => {
    stop();
    touch.set({ ...touch.get(), down: false, timer: 0, caught: 0 });
    // Held, the card is hidden under its floating copy by now, so this goes unseen.
    charge.set(withSpring(0, springs.release));
  };
  const handlers = {
    onTouchStart: (event: GestureResponderEvent) => {
      stop();
      order.set(raiseOrder());
      charge.set(0);
      const catching = !!onCatch && !!moving?.();
      // A list moving under the touch makes it a scroll: the glow goes at once rather than staying half built.
      // (Not when the touch is catching a moving row: the row's last moves would end the catch.)
      if (!catching) unwatch.current = onListScroll(letGo);
      const hold = HOLD_MS + (catching ? CATCH_EXTRA_MS : 0);
      const timer = setTimeout(() => {
        if (!touch.get().down) return;
        charge.set(withTiming(CHARGE_WAIT, { duration: hold - CHARGE_DELAY_MS, easing: Easing.inOut(Easing.sin) }));
      }, CHARGE_DELAY_MS) as unknown as number;
      const caught = catching ? setTimeout(() => {
        const now = touch.get();
        if (!now.down || now.held) return;
        haptic.hold();
        onCatch?.();
      }, hold) as unknown as number : 0;
      touch.set({ x: event.nativeEvent.pageX, y: event.nativeEvent.pageY, down: true, held: false, timer, caught });
    },
    onTouchMove: (event: GestureResponderEvent) => {
      const now = touch.get();
      if (!now.down || now.held) return;
      if (Math.hypot(event.nativeEvent.pageX - now.x, event.nativeEvent.pageY - now.y) > STILL) letGo();
    },
    onTouchEnd: letGo,
    onTouchCancel: letGo,
  };
  const held = () => {
    stop();
    // It stays up until the floating copy takes the card's place (see LiftHold's `charge`), so there's no gap between them.
    touch.set({ ...touch.get(), held: true, timer: 0, caught: 0 });
    charge.set(settleCharge());
    pop.set(withSpring(1, springs.lift));
    squish(give, -1);
  };
  return { charge, handlers, held, lift };
}

/** `HoldHighlight` for a shape of its own (a card): the glow reaches `reach` past every side, blurred in proportion, and is pulled in to it. */
export function ShapeHighlight({ charge, width, height, corner, reach = REACH }: { charge: SharedValue<number>; width: number; height: number; corner: number; reach?: number }) {
  // Its own frame: the view it's set in has no size of its own.
  return <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, width, height }}><PulledHighlight charge={charge} width={width} height={height} corner={corner} reachX={reach} reachY={reach} spread={reach * 1.2} /></View>;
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

/**
 * Each row's place by key (`LivePlace`), kept current here so a row isn't redrawn when only its
 * place changes, and how far reorders have moved it (`held`, a prop for its `ReorderRow`). A reorder
 * (the same keys in a new order) adds each row's move to `held`, drawn with the new order, and to
 * its `lead`, written with the drag's reset: a drop's rows stay in their new slots whichever of the
 * two reaches the screen first. Other changes leave both alone, and rows move by layout as before.
 */
export function useLivePlaces(keys: string[]) {
  const [last, setLast] = useState(() => ({ keys, held: new Map<string, number>() }));
  let held = last.held;
  if (last.keys !== keys) {
    const was = new Map(last.keys.map((key, index) => [key, index]));
    const reordered = keys.length === was.size && keys.every(key => was.has(key));
    held = new Map(keys.map((key, index) => [key, (last.held.get(key) ?? 0) + (reordered ? index - was.get(key)! : 0)]));
    setLast({ keys, held });
  }
  const places = useRef(new Map<string, LivePlace>());
  // In the same commit as the reorder's own effects, so a drop's places and `lead` go out in the same
  // UI-thread batch as the drag's reset.
  useLayoutEffect(() => {
    const at = new Map(keys.map((key, index) => [key, index]));
    for (const [key, place] of places.current) {
      const index = at.get(key);
      if (index === undefined) { places.current.delete(key); continue; }
      if (place.current !== index) { place.current = index; place.shared.set(index); }
      const ahead = held.get(key) ?? 0;
      if (place.ahead !== ahead) { place.ahead = ahead; place.lead.set(ahead); }
    }
  }, [keys, held]);
  return useCallback((key: string, index: number) => {
    const ahead = held.get(key) ?? 0;
    let place = places.current.get(key);
    if (!place) places.current.set(key, place = { current: index, shared: makeMutable(index), ahead, lead: makeMutable(ahead) });
    return { index: place, held: ahead };
  }, [held]);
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

/**
 * `ids` with the item at `from` moved to `to`, and the items at `picked` (picked up with it, in that
 * order) right after it. `to` counts places with the picked items left out.
 */
export function movedMany<T>(ids: T[], from: number, picked: number[], to: number): T[] {
  const taken = new Set([from, ...picked]);
  const rest = ids.filter((_, index) => !taken.has(index));
  return [...rest.slice(0, to), ...[from, ...picked].map(index => ids[index]), ...rest.slice(to)];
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
    shadowColor: colors.pure,
    shadowRadius: 32,
    shadowOffset: { width: 0, height: 18 },
  },
  wash: { backgroundColor: fill.faint },
  stack: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: "#0e0e0e", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge, transform: [{ translateY: 9 }, { scale: 0.95 }] },
  // Behind the row, reaching past its sides to the screen's edges at first.
  // Drawn, so Skia does the work, but too faint and small to see.
  warmup: { position: "absolute", top: 0, left: 0, width: 16, height: 16, opacity: 0.01 },
  // Behind the row or card, with room past every side for the glow at its widest.
  pulled: { position: "absolute", top: -PULL_ROOM, left: -PULL_ROOM },
  card: { flex: 1, overflow: "hidden", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge },
});

