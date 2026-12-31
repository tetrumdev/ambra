import { memo, cloneElement, createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentRef, type ReactElement, type ReactNode } from "react";
import { Keyboard, Pressable, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import Animated, { Easing, FadeInDown, makeMutable, type SharedValue, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withDelay, withSequence, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { handedOff } from "./chrome";
import { scrolledBy } from "./scrolling";
import { Artwork, LiftedArtworkContext } from "../Artwork";
import { LAND_MS, RIPPLE_MS, rippleScale } from "../ripple";
import type { Track } from "../client";
import { Icon, type IconName } from "../Icons";
import { Sheet, SheetScrollView, useTrail, type SheetMotion } from "../Sheet";
import { colors, fill, fonts, haptic, radius, raised, raisedStrong, space, springs, textSize } from "../theme";
import { Touchable, type Anchor, type Frame, type RowLeave } from "../Touchable";
import { CARRY_GIVE, morphY, squash, squish, useFluid } from "./fluid";
import { ROW_HEIGHT, RowLift } from "../TrackRow";
import { TOP_BAR_CLEAR, UnderTopBar } from "../navigation";

export type MenuAction = {
  label: string; icon: IconName; destructive?: boolean; disabled?: boolean; run: () => unknown; section?: boolean;
  /** Takes the song out of the list it was opened from: its row flies off once the menu has gone. */
  removes?: boolean;
  /** Opens another page: the held row's copy goes at once instead of settling over the page sliding in. */
  leaves?: boolean;
  /** The main thing to do: a full-width button above everything else. */
  primary?: boolean;
  /** A shorter name for a half-width tile, where the full one would be cut off. On a menu's only destructive action, it gets a tile of its own rather than Remove's popup: it must ask first by itself. */
  short?: string;
};
/** An item picked up out of its list: where it sits, a copy of it to float, and for a card its art (the part that casts the shadow). */
/** How far a held card's sticker (its lifted box, and the highlight that becomes it) reaches past the card. */
export const STICKER_PAD = 10;
/** A held list row's card: lists stand 12 in from the screen's sides, and the card 10 in from its row (reorder.tsx's INSET). */
const ROW_INSET = 12 + 10;
/** Where a row's thumbnail sits (TrackRow, PlaylistLine): 48 points, 8 in from the row's left and top, its corners 6. */
const ROW_ART = 48;
const ROW_ART_AT = 8;
const ROW_ART_RADIUS = 6;
/** Where a row's words start: past its thumbnail and the gap after it (TrackRow's `space.md`). */
const ROW_TEXT_AT = ROW_ART_AT + ROW_ART + space.md;
/** How far a card sinks as it's set back down by its menu: to 95%. */
const SET_DOWN_SINK = 0.05;
export type Lifted = { frame: Frame; node: ReactNode; art?: { height: number; radius: number; /** The card's art alone, filling whatever box it's given: it resizes into the row's thumbnail as the card morphs. */ cover?: ReactNode; /** Its caption alone, which rides under the art as it shrinks, fading. */ caption?: ReactNode }; /** The row it turns into is lit as the song playing: the card's box wears that shade from the start, so its colour never changes. */ shaded?: boolean; /** For a card (`art`): the row it turns into as it rises to its menu, as it looks held in a list, and back into the card as it sets down. */ row?: ReactNode };
export type MenuRequest = {
  /** Where the finger was; the menu grows out of that point. Centered when missing. */
  anchor?: Anchor;
  /** A row lifted above the dimmed screen, with the menu beside it (a held song). */
  lifted?: Lifted;
  track?: Track;
  title?: string;
  subtitle?: string;
  /** Keeps the app in place behind it: stepped back, the open player drew its cover coarse. */
  still?: boolean;
  actions: MenuAction[];
};

let current: (MenuRequest & { id: number }) | null = null;
const listeners = new Set<() => void>();
const publish = (next: typeof current) => { current = next; for (const listener of listeners) listener(); };
let dismiss: (() => void) | null = null;
/** Where the lifted copy floats on screen (its top), or −1. */
const floatTop = makeMutable(-1);
/** The token of the row whose copy is floating, or 0. Set on the UI thread in the same frame the copy shows or hides. */
const floatToken = makeMutable(0);
let nextToken = 1;

/** Opens a menu sheet over everything (one at a time). */
export function openMenu(request: MenuRequest) {
  if (!request.actions.length) return;
  Keyboard.dismiss();
  handedOff.set(0);
  publish({ ...request, id: Date.now() });
}
/** Asks before something hard to take back, in the app's own sheet rather than the phone's alert. */
export function askFirst(title: string, subtitle: string, action: MenuAction) {
  openMenu({ title, subtitle, actions: [action, { label: "Cancel", icon: "close", run: () => {} }] });
}
const settled = () => haptic.settle();
/** Closes the open menu as a held row starts being dragged: the row leaves with the finger. */
export function closeMenu() { handedOff.set(1); dismiss?.(); }
/** Counts touches landing on rows: a menu's copy still setting down gives its row back before the list can move. */
const rowTouches = makeMutable(0);
export const noteRowTouch = () => rowTouches.set(rowTouches.get() + 1);
/** Whether the open menu is the one the item marked `token` was held for: an item with nothing to offer opens none. */
export const menuLifts = (token?: number) => !!token && current?.lifted?.frame.token === token;
/** Where the held row's floating copy is on screen, so a drag can take it from there. */
export function liftedTop() { const top = floatTop.get(); return current?.lifted && top >= 0 ? top : null; }
/** The token of the row whose menu copy is floating, or 0: what stood in for the row hides on it, in the same frame. */
export const floatingToken = floatToken;
/**
 * For a row that can open a lifted menu: `mark` the frame passed to the menu, and the row hides
 * (`hidden` goes to 1) while its copy floats above the menu, so it seems to have been picked up.
 */
export function useLiftSource() {
  const mine = useSharedValue(0);
  // Read on the UI thread, so the row and its copy trade places within one frame: never both, never neither.
  const hidden = useDerivedValue(() => (mine.get() > 0 && floatToken.get() === mine.get() ? 1 : 0));
  const mark = useCallback((frame: Frame) => {
    const token = nextToken++;
    mine.set(token);
    return { ...frame, token };
  }, [mine]);
  return { hidden, mark };
}
/**
 * A row's ⋯ button inside a ReorderRow marks the frame it opens the menu from, so the row can
 * step out of the list while its lifted copy floats above the menu.
 */
export const LiftMark = createContext<((frame: Frame) => Frame) | null>(null);
/** Where a row inside a ReorderRow leaves how to take it away, for menus its hold opens. */
export const RowRemoval = createContext<{ current: RowLeave | null } | null>(null);
/**
 * Wraps a card or row that opens a menu when held: it is picked up out of its spot (`copy` floats
 * above the dimmed screen with the menu beside it) and hides while its copy is up. Its child is
 * the Touchable, which is given the hold (and none when the item has no menu).
 */
export function LiftHold({ copy, art, onHold, style, behind, charge, holdRef, allow, children }: {
  copy: () => ReactNode;
  art?: Lifted["art"];
  onHold?: (lift: Lifted) => void;
  style?: StyleProp<ViewStyle>;
  /** Drawn behind the item and hidden with it (its hold highlight). */
  behind?: ReactNode;
  /** The hold highlight's build, cleared once the copy has taken the item's place, unseen. */
  charge?: SharedValue<number>;
  /** Where it leaves its hold, for picking it up some other way than its Touchable's long press. */
  holdRef?: { current: (() => boolean) | null };
  /** Whether a hold may pick it up now (not when its finger came second, or landed with another). */
  allow?: () => boolean;
  children: ReactElement<{ onLongPress?: () => unknown; restKey?: number }>;
}) {
  const [view, setView] = useState<ComponentRef<typeof Animated.View> | null>(null);
  const { hidden, mark } = useLiftSource();
  // Set back down by its menu, it sinks a touch and eases back, starting the moment its copy lands (see LiftedRow).
  const sink = useSharedValue(0);
  // Never fully transparent (as ReorderRow): iOS drops a fully hidden view's drawing, and its image and text come back
  // redrawn coarse for a frame as it shows again. At 2% it's invisible under its copy.
  const fade = useAnimatedStyle(() => ({ opacity: hidden.get() ? 0.02 : 1, transform: [{ scale: 1 - SET_DOWN_SINK * sink.get() }] }));
  // Under its floating copy it goes straight back to rest (charge, and its Touchable's held size), so it never shows mid-spring.
  const [rests, setRests] = useState(0);
  useAnimatedReaction(() => hidden.get(), (now, before) => {
    if (!now || before) return;
    if (charge) charge.set(0);
    scheduleOnRN(setRests, Date.now());
  });
  // false tells its Touchable the hold didn't take, so it doesn't buzz.
  const hold = useCallback(() => {
    if (!view || !onHold || (allow && !allow())) return false;
    view.measureInWindow((x, y, width, height) => onHold({ frame: { ...mark({ x, y, width, height, raised: true }), sink }, node: copy(), art }));
    return true;
  }, [view, onHold, mark, copy, art, sink, allow]);
  useLayoutEffect(() => { if (holdRef) holdRef.current = onHold ? hold : null; });
  return <Animated.View ref={setView} collapsable={false} style={[style, fade]}>{behind}{cloneElement(children, { onLongPress: onHold ? hold : undefined, restKey: rests })}</Animated.View>;
}
export const menuOpen = () => current !== null;
export function subscribeMenu(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** `under`: how tall the slim player stands at the screen's bottom; a lifted item stays behind it, as it was. */
export const ContextMenuHost = memo(function ContextMenuHost({ under = 0 }: { under?: number }) {
  const request = useSyncExternalStore(subscribeMenu, () => current);
  if (!request) return null;
  return <MenuSheet key={request.id} request={request} under={under} onClosed={() => { if (current?.id === request.id) publish(null); }} />;
});

/**
 * A song's or collection's options, as a sheet from the bottom like the output picker: what it
 * is at the top (or the held song floating above), then its options as full-width rows in their
 * groups. A long menu scrolls.
 */
function MenuSheet({ request, under, onClosed }: { request: MenuRequest; under: number; onClosed: () => void }) {
  const { track } = request;
  const title = track?.name ?? request.title;
  const subtitle = track ? [track.artist, track.album].filter(Boolean).join("  ·  ") : request.subtitle;
  const { lifted } = request;
  /** A removal chosen from a lifted row: the row goes once the menu has set it back in its place. */
  const removal = useRef<MenuAction | null>(null);
  const leave = lifted?.frame.leave;
  const returningCard = !!(lifted?.art && lifted.row);
  return (
    // A held song floats above its menu, so it is the heading; the sheet keeps room for it.
    <Sheet label={title ? `Options for ${title}` : "Options"} onClose={() => { onClosed(); if (removal.current && leave) leave(removal.current.run); }} recede={!lifted && !request.still} returningCard={returningCard}
      // Cut off at the slim player's top: an item held behind it rises out from behind it, rather than popping in front (it never ends up there).
      behind={lifted ? motion => <View pointerEvents="none" style={[StyleSheet.absoluteFill, { bottom: under, overflow: "hidden" }]}>
        {/* Under the page's top bar, as the item was: near the top it stays faded behind it rather than popping in front. */}
        <UnderTopBar>
          <LiftedArtworkContext.Provider value={true}>
            <LiftedRow frame={lifted.frame} art={lifted.art} row={lifted.row} shaded={lifted.shaded} motion={motion}>{lifted.node}</LiftedRow>
          </LiftedArtworkContext.Provider>
        </UnderTopBar>
      </View> : undefined}
      // Room for the held item below the page's top bar, where it can be read, not under the bar's fade.
      reserve={lifted ? (lifted.row ? ROW_HEIGHT : lifted.frame.height) + space.lg + space.sm + TOP_BAR_CLEAR : 0}
      grip={!lifted && title ? <View style={styles.heading}>
        {track ? <Artwork track={track} size={56} /> : null}
        <View style={styles.headingText}>
          <Text numberOfLines={2} style={styles.title}>{title.replace(/\s+/g, " ")}</Text>
          {subtitle ? <Text numberOfLines={track ? 1 : 5} style={styles.subtitle}>{subtitle}</Text> : null}
        </View>
      </View> : undefined}>
      {close => <MenuOptions actions={request.actions} close={close} returningCard={returningCard} onRemove={leave ? action => { removal.current = action; } : undefined} />}
    </Sheet>
  );
}

/**
 * The held row, picked up out of its list: it rises off the page in place, then glides to float
 * just above the menu, and sinks back into its slot as the menu goes. It moves
 * with the sheet, so dragging the menu down sets it down by the same amount.
 */
function LiftedRow({ frame, art, row, shaded = false, motion, children }: { frame: Frame; art?: Lifted["art"]; row?: ReactNode; shaded?: boolean; motion: SheetMotion; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height: screen, width: screenWidth } = useWindowDimensions();
  /** A card that becomes its row on the way up: its box starts as the sticker around it and ends as the row's lifted card. */
  const morphs = !!art && !!row;
  const rowWidth = screenWidth - 2 * ROW_INSET;
  const artHeight = art?.height ?? 1;
  const artRadius = art?.radius ?? 0;
  const rise = useDerivedValue(() => {
    const h = motion.height.get();
    const shown = Math.min(1, Math.max(0, motion.shown.get()));
    return shown * (1 - Math.min(1, Math.max(0, motion.drag.get()) / Math.max(1, h)));
  });
  /** A row held up already starts lifted; once the sheet is up (or leaves early) the sheet alone decides. */
  const held = useSharedValue(frame.raised ? 1 : 0);
  useAnimatedReaction(() => rise.get(), (now, before) => {
    if (held.get() !== 1) return;
    if (now >= 0.98) held.set(0);
    else if (before !== null && now < before) held.set(withTiming(0, { duration: 160 }));
  });
  const lift = useDerivedValue(() => Math.max(rise.get(), held.get()));
  // A carried row arrives already lifted. Other holds start flush with their highlight.
  const pickup = useSharedValue(frame.raised && !frame.ripple ? 0 : 1);
  useLayoutEffect(() => {
    if (frame.raised && !frame.ripple) pickup.set(withSpring(1, springs.lift));
  }, [frame, pickup]);
  /**
   * The last stretch of the sheet's travel sets the row down in its slot; the rest carries it
   * there. Going down it's the rise reversed: carried back still on its card, then set down, so
   * its text never passes over the rows beneath.
   */
  const SETTLE = 0.3;
  /** Below this the row is back and the copy gone, in the same frame. */
  const HANDOFF = 0.05;
  /**
   * How lifted it looks: fully while carried, easing to nothing as it settles, and exactly the
   * row (no scale, inset, fill or sway) before the row takes over, so the two never show doubled.
   */
  const raised = useDerivedValue(() => Math.min(1, Math.max(0, (lift.get() - HANDOFF) / (SETTLE - HANDOFF))));
  /** How far the copy has gone from its slot to its place above the menu (0 to 1). */
  const travel = useDerivedValue(() => Math.min(1, Math.max(0, (rise.get() - SETTLE) / (1 - SETTLE))));
  // Follow the sheet continuously in both directions, including an interrupted open.
  const shape = useDerivedValue(() => {
    const t = travel.get();
    return t * t * (3 - 2 * t);
  });
  const depth = useDerivedValue(() => raised.get() * pickup.get());
  // Taking over from a list's lifted card, which stays up behind it for two frames, the copy eases out of
  // the slot: moving off at once, it left the card showing past its edge.
  const freed = useSharedValue(frame.raised && frame.ripple ? 0 : 1);
  useLayoutEffect(() => { if (freed.get() < 1) freed.set(withDelay(40, withTiming(1, { duration: 120, easing: Easing.inOut(Easing.quad) }))); }, [freed]);
  // The list can be scrolled while the copy is still setting down: it lands where its row is now.
  const scrolledAt = useSharedValue(scrolledBy.get());
  const top = useDerivedValue(() => {
    const h = motion.height.get();
    const slot = frame.y - (scrolledBy.get() - scrolledAt.get());
    if (morphs) {
      // Its box's top: the sticker's around the card at first, the row's above the menu at the end.
      const start = slot - STICKER_PAD;
      if (h >= screen) return start;
      const clear = Math.max(insets.top + TOP_BAR_CLEAR, screen - h - ROW_HEIGHT - space.lg);
      return start + (clear - start) * shape.get();
    }
    // Until the sheet has measured itself, stay put rather than aim for the wrong place.
    if (h >= screen) return slot;
    // A card's sticker reaches past it, so it keeps that much more room above the menu.
    const above = screen - h - frame.height - space.lg - (art ? STICKER_PAD : 0);
    // Wherever it was held, it floats just above the menu, rising or coming down to meet it, and
    // never up under the page's top bar.
    const clear = Math.max(insets.top + TOP_BAR_CLEAR, above);
    // Back on its row by the time the row shows again (`covering`), so the frames where both show
    // have them in the same place rather than the copy still a few points above.
    return slot + (clear - slot) * travel.get() * freed.get();
  });
  // Carried up and set down, it gives with its motion as the dragged row does (reorder.tsx).
  const speed = useFluid(top);
  // Picked up off the page it draws up and wobbles; set back down it spreads into its slot. A held
  // row is already wobbling as its menu opens, so its copy carries that on rather than starting over.
  const own = useSharedValue(0);
  const give = frame.ripple?.give ?? own;
  const ripple = frame.ripple;
  const wobbling = !!(frame.raised && ripple);
  useAnimatedReaction(() => raised.get() > 0.5, (up, before) => { if (up && !before && !(wobbling && before === null)) squish(give, -1); });
  // It spreads into its slot the moment it gets back there as the menu goes, not once the sheet has
  // finished settling; a finger dragging the sheet (which keeps it `shown`) never sets it off.
  useAnimatedReaction(() => motion.shown.get() < 0.999 && (morphs ? shape.get() : travel.get()) <= 0.02, (down, before) => {
    if (!down || before !== false) return;
    // A card sinks a touch as it's placed and eases back up, its card carrying on where the copy leaves off.
    const sink = frame.sink;
    if (sink) sink.set(withSequence(withTiming(1, { duration: 90, easing: Easing.out(Easing.quad) }), withTiming(0, { duration: 320, easing: Easing.inOut(Easing.quad) })));
    else squish(give, 1);
  });
  // Felt on its way into its slot, not once it has eased to a stop there.
  useAnimatedReaction(() => motion.shown.get() < 0.999 && travel.get() < 0.5, (down, before) => {
    if (down && before === false && ripple && !handedOff.get()) scheduleOnRN(settled);
  });
  // The row steps out a little after its copy appears and back a little before it goes: the row
  // can lag its copy by a frame, so both show for a moment rather than neither (a black flicker).
  // Below `HANDOFF` the copy looks exactly like the row (`raised` is 0), so the overlap can't be seen.
  const live = useDerivedValue(() => (lift.get() > 0.004) && !handedOff.get());
  const covering = useDerivedValue(() => (lift.get() > HANDOFF) && !handedOff.get());
  /**
   * Set down as a dropped card is: the list's ripple starts as the copy reaches the row, the copy
   * sinking with it, and the row takes over only once both have sunk alike (LAND_MS in), so the
   * swap happens with nothing changing under it.
   */
  const holding = useSharedValue(0);
  /** The copy stays a couple of frames after handing back, exactly over the row, which shows a frame after its token clears. */
  const tail = useSharedValue(0);
  /**
   * The list touched or scrolled with the copy back in its slot: the row takes over at once. The copy follows
   * a scroll a frame late, so left there it slid out of place and showed beside its own row.
   */
  const returned = useSharedValue(false);
  const scrolled = useSharedValue(false);
  const carried = useSharedValue(false);
  const touchesBefore = useSharedValue(rowTouches.get());
  useAnimatedReaction(() => rowTouches.get() !== touchesBefore.get() && carried.get() && motion.shown.get() < 0.999 && raised.get() < 0.1, touched => { if (touched) returned.set(true); });
  useAnimatedReaction(() => travel.get() > 0.05, up => { if (up) carried.set(true); });
  useAnimatedReaction(() => scrolledBy.get(), (now, before) => {
    if (before !== null && now !== before && carried.get() && motion.shown.get() < 0.999 && travel.get() <= 0.02) { returned.set(true); scrolled.set(true); tail.set(0); }
  });
  useAnimatedReaction(() => covering.get(), (shown, before) => {
    if (!before || shown || handedOff.get() || !ripple || returned.get()) return;
    ripple.at.set(ripple.index.get());
    ripple.clock.set(0);
    ripple.clock.set(withTiming(RIPPLE_MS, { duration: RIPPLE_MS, easing: Easing.linear }));
    ripple.epoch.set(ripple.epoch.get() + 1);
    holding.set(1);
    holding.set(withDelay(LAND_MS, withTiming(0, { duration: 0 })));
  });
  const floating = useDerivedValue(() => !returned.get() && (covering.get() || holding.get() > 0));
  useAnimatedReaction(() => floating.get(), (on, before) => {
    // Under a scroll it goes at once: it is already falling behind its row, and both would show.
    if (!before || on || handedOff.get() || scrolled.get()) return;
    tail.set(1);
    requestAnimationFrame(() => requestAnimationFrame(() => tail.set(0)));
  });
  useAnimatedReaction(() => [top.get(), floating.get()] as const, ([at, floating]) => {
    floatTop.set(at);
    floatToken.set(floating ? frame.token ?? 0 : 0);
  });
  useEffect(() => () => { floatTop.set(-1); floatToken.set(0); }, []);
  // The copy shows exactly while the row is hidden for it: both read the one token, so they
  // swap in the same frame and are never drawn together. A row with no token goes by the lift.
  const visible = useDerivedValue(() => frame.token ? (floatToken.get() === frame.token || tail.get() ? 1 : 0) : live.get() ? 1 : 0);
  // On a view of its own as well: beside the copy's layout changes (`box`) hiding reached the screen a frame after the
  // row was back. Appearing still waits for that layout, so the copy never shows before it is in place.
  const visibility = useAnimatedStyle(() => ({ opacity: visible.get() }));
  // Its layout, apart from the rest: a style sends all it holds whenever any of it changes, and with
  // these in it every frame of the copy's rise and wobble laid the page out again.
  const box = useAnimatedStyle(() => {
    if (morphs) {
      const m = shape.get();
      const lerp = (from: number, to: number) => from + (to - from) * m;
      return {
        left: lerp(frame.x - STICKER_PAD, ROW_INSET),
        width: lerp(frame.width + 2 * STICKER_PAD, rowWidth),
        height: lerp(frame.height + 2 * STICKER_PAD, ROW_HEIGHT),
      };
    }
    // A card keeps its width; its box is the sticker below, reaching `STICKER_PAD` past it.
    const inset = art ? 0 : 10 * depth.get();
    return { left: frame.x + inset, width: frame.width - 2 * inset };
  });
  const outer = useAnimatedStyle(() => {
    const l = raised.get();
    if (morphs) {
      return {
        opacity: visible.get(),
        borderRadius: artRadius + STICKER_PAD + (radius.md - artRadius - STICKER_PAD) * shape.get(),
        transform: [{ translateY: top.get() }, { scale: (1 + 0.06 * depth.get()) * (1 - SET_DOWN_SINK * (frame.sink?.get() ?? 0)) }, ...morphY(speed.get(), CARRY_GIVE * l), ...squash(give.get() * l)],
        shadowOpacity: 0.8 * depth.get(),
        elevation: Math.round(20 * depth.get()),
        backgroundColor: `rgba(18, 18, 18, ${Math.round(1000 * l) / 1000})`,
      };
    }
    return {
      opacity: visible.get(),
      borderRadius: art ? 0 : radius.md * l,
      // Matches the carried row (reorder.tsx GROW and shadow), so either can take over from the other.
      // A card (which can sit anywhere along a row, even half off screen) glides over to the menu's own edge as it rises.
      transform: [{ translateX: art ? (space.lg + STICKER_PAD - frame.x) * travel.get() : 0 }, { translateY: top.get() }, { scale: (1 + 0.06 * depth.get()) * (1 - SET_DOWN_SINK * (frame.sink?.get() ?? 0)) * (ripple && (holding.get() > 0 || tail.get()) ? rippleScale(0, 0, ripple.clock.get()) : 1) }, ...morphY(speed.get(), CARRY_GIVE * l), ...squash(give.get() * l)],
      shadowOpacity: art ? 0 : 0.8 * depth.get(),
      elevation: art ? 0 : Math.round(20 * depth.get()),
      // The card's fill sets down with it, so the row it hands back to never pops out of a box.
      // Rounded: a tiny `l` prints as 1.2e-7, which isn't a valid color and crashes the native side.
      // Opaque for as long as it's away from its slot; it fades only while settling in place.
      backgroundColor: art ? "transparent" : `rgba(18, 18, 18, ${Math.round(1000 * l) / 1000})`,
    };
  });
  const card = useAnimatedStyle(() => morphs
    ? { borderRadius: artRadius + STICKER_PAD + (radius.md - artRadius - STICKER_PAD) * shape.get(), borderColor: `rgba(255, 255, 255, ${Math.round(140 * raised.get()) / 1000})` }
    : art ? {} : ({ borderRadius: radius.md * raised.get(), borderColor: `rgba(255, 255, 255, ${Math.round(140 * raised.get()) / 1000})` }));
  // Keep the image decoded at its grid size throughout. Resizing its native view
  // with the sheet can leave a small thumbnail visible until the next layout commit.
  const coverBox = useAnimatedStyle(() => {
    const m = shape.get();
    const at = STICKER_PAD + (ROW_ART_AT - STICKER_PAD) * m;
    const scale = 1 + (ROW_ART / artHeight - 1) * m;
    return {
      transform: [{ translateX: at }, { translateY: at }, { scale }],
      borderRadius: (artRadius + (ROW_ART_RADIUS - artRadius) * m) / scale,
      // The row's thumbnail takes over once the animated copy reaches its bounds.
      opacity: Math.min(1, (1 - m) / 0.02),
    };
  });
  const smooth = (t: number) => {
    "worklet";
    const c = Math.min(1, Math.max(0, t));
    return c * c * (3 - 2 * c);
  };
  /**
   * How far the row's words have come in (0 to 1), read off the shrinking art itself: they cross
   * over from the caption as the art's edge clears the row's text, so there's always one label
   * and never words crowding the art.
   */
  const words = useDerivedValue(() => {
    const m = shape.get();
    const edge = STICKER_PAD + (ROW_ART_AT - STICKER_PAD) * m + artHeight + (ROW_ART - artHeight) * m;
    return smooth((ROW_TEXT_AT - edge + space.sm) / (space.sm + space.md));
  });
  // The caption hangs under the art wherever it is, handing over to the row's words.
  const captionCopy = useAnimatedStyle(() => {
    const m = shape.get();
    const at = STICKER_PAD + (ROW_ART_AT - STICKER_PAD) * m;
    return { transform: [{ translateX: at }, { translateY: at + artHeight + (ROW_ART - artHeight) * m }], opacity: 1 - words.get() };
  });
  const rowCopy = useAnimatedStyle(() => ({ opacity: words.get() }));
  const wash = useAnimatedStyle(() => ({ opacity: raised.get() }));
  const sticker = useAnimatedStyle(() => ({ opacity: raised.get(), shadowOpacity: 0.8 * depth.get(), elevation: Math.round(20 * depth.get()) }));
  if (morphs) return (
    <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[StyleSheet.absoluteFill, visibility]}><Animated.View style={[styles.lifted, box, outer]}>
      <Animated.View style={[styles.liftedCard, card]}>
        {/* The whole box wears the shade, at one strength from start to end (the row is drawn without its own). */}
        {shaded && <View style={[StyleSheet.absoluteFill, styles.liftedWash]} />}
        <Animated.View style={[styles.morphCaption, { width: frame.width }, captionCopy]}>{art?.caption}</Animated.View>
        <Animated.View style={[styles.morphRow, { width: rowWidth }, rowCopy]}><RowLift.Provider value={raised}>{row}</RowLift.Provider></Animated.View>
        <Animated.View style={[styles.morphCover, { width: artHeight, height: artHeight }, coverBox]}>{art?.cover}</Animated.View>
        <Animated.View style={[StyleSheet.absoluteFill, styles.liftedWash, wash]} />
      </Animated.View>
    </Animated.View></Animated.View>
  );
  return (
    <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[StyleSheet.absoluteFill, visibility]}><Animated.View style={[styles.lifted, { height: frame.height }, box, outer]}>
      {art && <Animated.View style={[styles.sticker, { borderRadius: art.radius + STICKER_PAD }, sticker]}>
        <View style={[StyleSheet.absoluteFill, styles.liftedWash, { borderRadius: art.radius + STICKER_PAD }]} />
      </Animated.View>}
      <Animated.View style={[styles.liftedCard, art && styles.liftedArt, card]}>
        <RowLift.Provider value={raised}>{children}</RowLift.Provider>
        {!art && <Animated.View style={[StyleSheet.absoluteFill, styles.liftedWash, wash]} />}
      </Animated.View>
    </Animated.View></Animated.View>
  );
}

/** Options that keep the song somewhere: shown as their own row of tiles. */
const keeping: IconName[] = ["add", "check", "playlistAdd", "duplicate"];
/** Options that come after the rest, in a block of their own (below Go to Album and the like). */
const trailing: IconName[] = ["download"];

type Block = { kind: "hero" | "tiles" | "card" | "footer"; actions: MenuAction[]; removes?: MenuAction[] };

/**
 * The menu in blocks: its main action as a full-width button, then its first group (playing) as
 * a row of tiles, then the ways to keep it as tiles, then the rest in a rounded card, and last
 * downloads beside a Remove tile holding anything destructive (in a popup of its own), so a
 * long menu still fits a short phone with its song in view above it.
 */
function blocks(actions: MenuAction[]): Block[] {
  const hero = actions.filter(action => action.primary);
  const groups: MenuAction[][] = [];
  for (const action of actions.filter(action => !action.primary)) {
    if (action.section || !groups.length) groups.push([]);
    groups[groups.length - 1].push(action);
  }
  const [first, ...rest] = groups;
  const later = rest.flat();
  const keep = later.filter(action => !action.destructive && keeping.includes(action.icon));
  const out: Block[] = hero.map(action => ({ kind: "hero", actions: [action] }));
  // A menu of one group (a playlist's, say) stays a list; tiles are for the quick choices up top.
  if (rest.length && first.length >= 2 && first.length <= 4) out.push({ kind: "tiles", actions: first });
  else out.push({ kind: "card", actions: first });
  if (keep.length >= 2) out.push({ kind: "tiles", actions: keep });
  const other = later.filter(action => !action.destructive && !(keep.length >= 2 && keep.includes(action)));
  const middle = other.filter(action => !trailing.includes(action.icon));
  const after = other.filter(action => trailing.includes(action.icon));
  if (middle.length) out.push({ kind: "card", actions: middle });
  const destructive = later.filter(action => action.destructive);
  if (destructive.length) out.push({ kind: "footer", actions: after, removes: destructive });
  else if (after.length) out.push({ kind: "card", actions: after });
  return out;
}

function MenuOptions({ actions, close, onRemove, returningCard }: { returningCard: boolean; actions: MenuAction[]; close: () => void; onRemove?: (action: MenuAction) => void }) {
  useEffect(() => {
    dismiss = () => close();
    return () => { dismiss = null; };
  }, [close]);
  // Queue updates rebuild the player. Wait until the card is back in the grid.
  // Unmount also covers a second menu replacing this one during the return.
  const afterReturn = useRef<MenuAction | null>(null);
  useEffect(() => () => {
    const action = afterReturn.current;
    afterReturn.current = null;
    action?.run();
  }, []);
  const choose = (action: MenuAction) => {
    if (afterReturn.current) return;
    if (action.removes && onRemove) { onRemove(action); close(); return; }
    if (returningCard && (action.icon === "playNext" || action.icon === "addToQueue")) {
      afterReturn.current = action;
      close();
      return;
    }
    if (action.leaves) handedOff.set(1);
    close();
    setTimeout(action.run, 90);
  };
  // A short phone gets slimmer options, so more of the menu (and the song above it) fits.
  const compact = useWindowDimensions().height < COMPACT_BELOW;
  const [removing, setRemoving] = useState(false);
  const list = blocks(actions);
  /** How many things arrive ahead of a block: each tile comes in by itself, a card as one. */
  const before = (index: number) => list.slice(0, index).reduce((count, block) => count + (block.kind === "tiles" ? block.actions.length : 1), 0);
  return (
    <SheetScrollView style={[styles.options, styles.trailRoom]} contentContainerStyle={[styles.blocks, styles.trailRoomContent]} scrollsToTop={false} bounces={false} showsVerticalScrollIndicator={false}>
      {/* Each block follows the sheet up a beat behind the last, so the menu settles rather than appears. */}
      {list.map((block, index) => <Trailing key={index} index={index} raised={block.kind === "footer"}><Animated.View entering={block.kind === "tiles" ? undefined : appear(before(index))} style={block.kind === "card" ? styles.card : block.kind === "footer" ? styles.footer : styles.tiles}>
        {block.kind === "hero"
          ? <MenuHero action={block.actions[0]} compact={compact} onPress={() => choose(block.actions[0])} />
          : block.kind === "tiles"
          ? block.actions.map((action, at) => <MenuTile key={action.label} action={action} order={before(index) + at} compact={compact} wide={at === block.actions.length - 1 && block.actions.length % 2 === 1} onPress={() => choose(action)} />)
          : block.kind === "footer"
          ? <>
            {block.actions.length > 0 && <View style={[styles.card, styles.footerCard]}>
              {block.actions.map((action, at) => <MenuItem key={action.label} action={action} compact={compact} shorten rule={at > 0} onPress={() => choose(action)} />)}
            </View>}
            <RemovePill actions={block.removes ?? []} open={removing} compact={compact} onToggle={() => setRemoving(open => !open)} onChoose={action => { setRemoving(false); choose(action); }} />
          </>
          : block.actions.map((action, at) => <MenuItem key={action.label} action={action} compact={compact} rule={at > 0} onPress={() => choose(action)} />)}
      </Animated.View></Trailing>)}
      {/* A tap anywhere else in the menu puts the remove options away, rather than choosing what's under it. */}
      {removing && <Pressable accessibilityLabel="Close remove options" onPress={() => setRemoving(false)} style={[StyleSheet.absoluteFill, styles.dismiss]} />}
    </SheetScrollView>
  );
}

/** A block of the menu, trailing the sheet's edge a little more than the one above it. `raised`: drawn over the rest (its popup). */
function Trailing({ index, raised, children }: { index: number; raised?: boolean; children: ReactNode }) {
  return <Animated.View style={[useTrail(0.5 * (index + 1)), raised && styles.raised]}>{children}</Animated.View>;
}

/**
 * The menu's destructive options behind one Remove tile at its bottom right, like desktop's
 * playback menu: they open in a popup of their own, growing out of the tile, so they take one
 * slim row and are never chosen by a stray tap.
 */
function RemovePill({ actions, open, compact, onToggle, onChoose }: { actions: MenuAction[]; open: boolean; compact: boolean; onToggle: () => void; onChoose: (action: MenuAction) => void }) {
  const only = actions.length === 1 && actions[0].short ? actions[0] : null;
  const shown = useSharedValue(0);
  useEffect(() => { shown.set(withSpring(open ? 1 : 0, open ? springs.bouncy : springs.settle)); }, [open, shown]);
  const popup = useAnimatedStyle(() => {
    const at = shown.get();
    return { opacity: Math.min(1, at * 1.6), transform: [{ translateY: 8 * (1 - at) }, { scale: 0.6 + 0.4 * at }] };
  });
  return (
    <View style={styles.removeAnchor}>
      <Animated.View pointerEvents={open ? "auto" : "none"} accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"} style={[styles.popup, popup]}>
        <View style={[styles.card, styles.popupCard]}>
          {actions.map((action, at) => <MenuItem key={action.label} action={action} compact={compact} rule={at > 0} onPress={() => onChoose(action)} />)}
        </View>
      </Animated.View>
      <Touchable
        accessibilityRole="button"
        accessibilityLabel={only ? only.label : "Remove"}
        accessibilityHint={only ? undefined : "Shows the ways to remove this"}
        accessibilityState={only ? undefined : { expanded: open }}
        haptic={only ? "remove" : "select"}
        scale={0.94}
        onPress={only ? () => onChoose(only) : onToggle}
        style={[styles.pill, compact && styles.pillCompact, open && styles.pillOpen]}
      >
        <Icon name="remove" size={MENU_ICON} color={colors.error} optical />
        <Text style={styles.pillLabel} numberOfLines={1}>{only?.short ?? "Remove"}</Text>
      </Touchable>
    </View>
  );
}

/** The menu's main action, as the page's own Play button: a full-width pill. */
function MenuHero({ action, compact, onPress }: { action: MenuAction; compact: boolean; onPress: () => void }) {
  return (
    <Touchable
      accessibilityRole="menuitem"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      haptic="firm"
      scale={0.96}
      onPress={onPress}
      style={[styles.hero, compact && styles.heroCompact]}
    >
      <Icon name={action.icon} size={16} color={colors.text} optical />
      <Text style={styles.heroLabel} numberOfLines={1}>{action.label}</Text>
    </Touchable>
  );
}

/** A block in a two-column grid: its icon, then its name, for the choices people reach for most. */
function MenuTile({ action, order, wide, compact, onPress }: { action: MenuAction; /** Its place in line as the menu arrives. */ order: number; wide: boolean; compact: boolean; onPress: () => void }) {
  return (
    <Animated.View entering={appear(order)} style={[styles.tileSlot, wide && styles.tileWide]}>
      <Touchable
        accessibilityRole="menuitem"
        accessibilityLabel={action.label}
        accessibilityState={{ disabled: action.disabled }}
        disabled={action.disabled}
        haptic="select"
        scale={0.95}
        onPress={onPress}
        style={[styles.tile, compact && styles.tileCompact]}
      >
        <Icon name={action.icon} size={MENU_ICON} color={colors.text} optical />
        <Text style={styles.tileLabel} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{action.short ?? action.label}</Text>
      </Touchable>
    </Animated.View>
  );
}

/** A row in a card: its icon, then its name, a centred hairline from the one above. */
function MenuItem({ action, rule, compact, shorten, onPress }: { action: MenuAction; rule: boolean; compact: boolean; /** Half as wide. */ shorten?: boolean; onPress: () => void }) {
  const tint = action.destructive ? colors.error : colors.text;
  return (
    <Touchable
      accessibilityRole="menuitem"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      // A long menu scrolls, so a press shows only once it isn't a scroll, as the app's rows do.
      highlight
      haptic={action.destructive ? "remove" : "select"}
      // Not shrunk, so its light on press runs to the card's edges.
      scale={1}
      onPress={onPress}
      style={[styles.item, compact && styles.itemCompact]}
    >
      {rule && <View style={styles.rule} />}
      <Icon name={action.icon} size={MENU_ICON} color={tint} optical />
      <Text style={[styles.label, { color: tint }]} numberOfLines={2}>{shorten ? action.short ?? action.label : action.label}</Text>
    </Touchable>
  );
}

/** Menu icons, a touch larger than a list's: each option is a target of its own. */
const MENU_ICON = 22;
/** Room either side of an option's content. */
const INSET = 18;
/** Between an option's icon and its name, alike in tiles, rows and the Remove pill. */
const ICON_GAP = space.md;
/** Screens shorter than this (every iPhone but the tallest) get the slimmer menu. */
const COMPACT_BELOW = 860;

const appear = (index: number) => FadeInDown.delay(30 + index * 26).springify().damping(springs.bouncy.damping).stiffness(springs.bouncy.stiffness).mass(springs.bouncy.mass);

const styles = StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "center", gap: space.md + space.xs / 2, paddingHorizontal: space.xs, paddingTop: space.xs, paddingBottom: space.md + space.xs / 2 },
  headingText: { flex: 1, gap: 3 },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.title, fontWeight: "600" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 18 },
  options: { flexShrink: 1 },
  // The blocks trail the sheet by up to 40 (useTrail): the list reaches that far into the sheet's bottom padding, so a stretched sheet never clips its last row.
  trailRoom: { marginBottom: -40 },
  trailRoomContent: { paddingBottom: 40 },
  // The same between blocks as between the tiles in one.
  blocks: { gap: space.sm },
  raised: { zIndex: 2 },
  dismiss: { zIndex: 1 },
  // Downloads beside Remove, half and half: one more row of the tile grid above.
  footer: { flexDirection: "row", alignItems: "stretch", justifyContent: "flex-end", gap: space.sm },
  footerCard: { flex: 1 },
  removeAnchor: { flex: 1 },
  pill: { flexDirection: "row", alignItems: "center", gap: ICON_GAP, minHeight: 56, flexGrow: 1, paddingHorizontal: INSET, borderRadius: radius.lg + 2, borderCurve: "continuous", ...raised },
  pillCompact: { minHeight: 48 },
  pillOpen: { backgroundColor: fill.faint },
  pillLabel: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "500" },
  // Grows up out of the pill, its right edge on the pill's.
  popup: { position: "absolute", right: 0, bottom: "100%", marginBottom: space.sm, minWidth: 260, borderRadius: radius.lg + 2, transformOrigin: "bottom right", shadowColor: colors.pure, shadowOpacity: 0.6, shadowRadius: 24, shadowOffset: { width: 0, height: 10 }, elevation: 16 },
  // Solid, a shade up from the sheet: it sits over the options above it.
  popupCard: { backgroundColor: colors.selected },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  // Two to a row; an odd last one takes the whole row.
  heroCompact: { height: 48 },
  hero: { flexBasis: "100%", flexGrow: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, height: 56, borderRadius: radius.pill, ...raisedStrong },
  heroLabel: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "600" },
  // Inset on the icon's side only: a name runs nearly to the edge, so "Add to Queue" stays on one line on a 375 pt phone.
  tileSlot: { flexBasis: "47%", flexGrow: 1 },
  tile: { minHeight: 60, flexDirection: "row", alignItems: "center", gap: ICON_GAP, paddingLeft: INSET, paddingRight: space.xs, borderRadius: radius.lg + 2, borderCurve: "continuous", ...raised },
  tileWide: { flexBasis: "100%" },
  tileCompact: { minHeight: 50 },
  tileLabel: { flex: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "500" },
  card: { borderRadius: radius.lg + 2, borderCurve: "continuous", overflow: "hidden", ...raised },
  // Icon and name sit where the tiles' do, so every block lines up down the sheet.
  item: { flexDirection: "row", alignItems: "center", gap: ICON_GAP, minHeight: 56, paddingHorizontal: INSET },
  itemCompact: { minHeight: 48 },
  // Inset the same from both sides, so it sits centred in the card.
  rule: { position: "absolute", top: 0, left: INSET, right: INSET, height: StyleSheet.hairlineWidth, backgroundColor: fill.hairline },
  label: { flex: 1, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "500" },
  lifted: { position: "absolute", top: 0, borderCurve: "continuous", shadowColor: colors.pure, shadowRadius: 32, shadowOffset: { width: 0, height: 18 } },
  liftedCard: { flex: 1, overflow: "hidden", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: "transparent" },
  // A held card's sticker: the lifted song's card (fill, edge, wash and shadow), around the art and its caption, for contrast.
  sticker: { position: "absolute", top: -STICKER_PAD, left: -STICKER_PAD, right: -STICKER_PAD, bottom: -STICKER_PAD, backgroundColor: "#121212", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: "rgba(255, 255, 255, 0.14)", shadowColor: colors.pure, shadowRadius: 32, shadowOffset: { width: 0, height: 18 } },
  liftedArt: { overflow: "visible", borderWidth: 0 },
  liftedWash: { backgroundColor: fill.faint },
  // A morphing card's two forms, laid over each other in its box.
  morphCaption: { position: "absolute", left: 0, top: 0 },
  morphCover: { position: "absolute", left: 0, top: 0, transformOrigin: "top left", overflow: "hidden", borderCurve: "continuous" },
  morphRow: { position: "absolute", top: 0, left: 0, height: ROW_HEIGHT },
});
