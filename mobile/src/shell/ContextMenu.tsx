import { createContext, useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import Animated, { Easing, FadeInDown, makeMutable, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Artwork } from "../Artwork";
import { LAND_MS, RIPPLE_MS, rippleScale } from "../ripple";
import type { Track } from "../client";
import { Icon, type IconName } from "../Icons";
import { Sheet, SheetScrollView, useTrail, type SheetMotion } from "../Sheet";
import { colors, fill, fonts, radius, space, springs, textSize } from "../theme";
import { Touchable, type Anchor, type Frame, type RowLeave } from "../Touchable";
import { morphY, squash, squish, useFluid } from "./fluid";

export type MenuAction = {
  label: string; icon: IconName; destructive?: boolean; disabled?: boolean; run: () => unknown; section?: boolean;
  /** Takes the song out of the list it was opened from: its row flies off once the menu has gone. */
  removes?: boolean;
  /** The main thing to do: a full-width button above everything else. */
  primary?: boolean;
};
export type MenuRequest = {
  /** Where the finger was; the menu grows out of that point. Centered when missing. */
  anchor?: Anchor;
  /** A row lifted above the dimmed screen, with the menu beside it (a held song). */
  lifted?: { frame: Frame; node: ReactNode };
  track?: Track;
  title?: string;
  subtitle?: string;
  actions: MenuAction[];
};

let current: (MenuRequest & { id: number }) | null = null;
const listeners = new Set<() => void>();
const publish = (next: typeof current) => { current = next; for (const listener of listeners) listener(); };
let dismiss: (() => void) | null = null;
/** The lifted row was torn away to be carried: its floating copy goes at once. */
const handedOff = makeMutable(0);
/** Where the lifted copy floats on screen (its top), or −1. */
const floatTop = makeMutable(-1);
/** The token of the row whose copy is floating, or 0. Set on the UI thread in the same frame the copy shows or hides. */
const floatToken = makeMutable(0);
let nextToken = 1;

/** Opens a menu sheet over everything (one at a time). */
export function openMenu(request: MenuRequest) {
  if (!request.actions.length) return;
  handedOff.set(0);
  publish({ ...request, id: Date.now() });
}
/** Closes the open menu as a held row starts being dragged: the row leaves with the finger. */
export function closeMenu() { handedOff.set(1); dismiss?.(); }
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
export const menuOpen = () => current !== null;
export function subscribeMenu(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

export function ContextMenuHost() {
  const request = useSyncExternalStore(subscribeMenu, () => current);
  if (!request) return null;
  return <MenuSheet key={request.id} request={request} onClosed={() => { if (current?.id === request.id) publish(null); }} />;
}

/**
 * A song's or collection's options, as a sheet from the bottom like the output picker: what it
 * is at the top (or the held song floating above), then its options as full-width rows in their
 * groups. A long menu scrolls.
 */
function MenuSheet({ request, onClosed }: { request: MenuRequest; onClosed: () => void }) {
  const { track } = request;
  const title = track?.name ?? request.title;
  const subtitle = track ? [track.artist, track.album].filter(Boolean).join("  ·  ") : request.subtitle;
  const { lifted } = request;
  /** A removal chosen from a lifted row: the row goes once the menu has set it back in its place. */
  const removal = useRef<MenuAction | null>(null);
  const leave = lifted?.frame.leave;
  return (
    // A held song floats above its menu, so it is the heading; the sheet keeps room for it.
    <Sheet label={title ? `Options for ${title}` : "Options"} onClose={() => { onClosed(); if (removal.current && leave) leave(removal.current.run); }} recede={!lifted}
      behind={lifted ? motion => <LiftedRow frame={lifted.frame} motion={motion}>{lifted.node}</LiftedRow> : undefined}
      reserve={lifted ? lifted.frame.height + space.lg + space.sm : 0}
      grip={!lifted && title ? <View style={styles.heading}>
        {track ? <Artwork track={track} size={56} /> : null}
        <View style={styles.headingText}>
          <Text numberOfLines={2} style={styles.title}>{title.replace(/\s+/g, " ")}</Text>
          {subtitle ? <Text numberOfLines={1} style={styles.subtitle}>{subtitle}</Text> : null}
        </View>
      </View> : undefined}>
      {close => <MenuOptions actions={request.actions} close={close} onRemove={leave ? action => { removal.current = action; } : undefined} />}
    </Sheet>
  );
}

/**
 * The held row, picked up out of its list: it rises off the page in place, then glides up just
 * far enough to stay clear of the menu, and sinks back into its slot as the menu goes. It moves
 * with the sheet, so dragging the menu down sets it down by the same amount.
 */
function LiftedRow({ frame, motion, children }: { frame: Frame; motion: SheetMotion; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height: screen } = useWindowDimensions();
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
  const top = useDerivedValue(() => {
    const h = motion.height.get();
    // Until the sheet has measured itself, stay put rather than aim for the wrong place.
    if (h >= screen) return frame.y;
    const clear = Math.max(insets.top + space.sm, Math.min(frame.y, screen - h - frame.height - space.lg));
    // Back on its row by the time the row shows again (`covering`), so the frames where both show
    // have them in the same place rather than the copy still a few points above.
    return frame.y + (clear - frame.y) * Math.min(1, Math.max(0, (rise.get() - SETTLE) / (1 - SETTLE)));
  });
  // Carried up and set down, it gives with its motion as the dragged row does (reorder.tsx).
  const speed = useFluid(top);
  // Picked up off the page it draws up and wobbles; set back down it spreads into its slot.
  const give = useSharedValue(0);
  useAnimatedReaction(() => raised.get() > 0.5, (up, before) => {
    if (before !== null && up !== before) {
      squish(give, up ? -1 : 1);
    }
    else if (before === null && up && !frame.raised) squish(give, -1);
  });
  // The row steps out a little after its copy appears and back a little before it goes: the row
  // can lag its copy by a frame, so both show for a moment rather than neither (a black flicker).
  // Below `HANDOFF` the copy looks exactly like the row (`raised` is 0), so the overlap can't be seen.
  const live = useDerivedValue(() => lift.get() > 0.004 && !handedOff.get());
  const covering = useDerivedValue(() => lift.get() > HANDOFF && !handedOff.get());
  /**
   * Set down as a dropped card is: the list's ripple starts as the copy reaches the row, the copy
   * sinking with it, and the row takes over only once both have sunk alike (LAND_MS in), so the
   * swap happens with nothing changing under it.
   */
  const ripple = frame.ripple;
  const holding = useSharedValue(0);
  useAnimatedReaction(() => covering.get(), (shown, before) => {
    if (!before || shown || handedOff.get() || !ripple) return;
    ripple.at.set(ripple.index.get());
    ripple.clock.set(0);
    ripple.clock.set(withTiming(RIPPLE_MS, { duration: RIPPLE_MS, easing: Easing.linear }));
    holding.set(1);
    holding.set(withDelay(LAND_MS, withTiming(0, { duration: 0 })));
  });
  const floating = useDerivedValue(() => covering.get() || holding.get() > 0);
  /** The copy stays a couple of frames after handing back, exactly over the row, which shows a frame after its token clears. */
  const tail = useSharedValue(0);
  useAnimatedReaction(() => floating.get(), (on, before) => {
    if (!before || on || handedOff.get()) return;
    tail.set(1);
    requestAnimationFrame(() => requestAnimationFrame(() => tail.set(0)));
  });
  useAnimatedReaction(() => [top.get(), floating.get()] as const, ([at, floating]) => {
    floatTop.set(at);
    floatToken.set(floating ? frame.token ?? 0 : 0);
  });
  useEffect(() => () => { floatTop.set(-1); floatToken.set(0); }, []);
  const outer = useAnimatedStyle(() => {
    const l = raised.get();
    return {
      // The copy shows exactly while the row is hidden for it: both read the one token, so they
      // swap in the same frame and are never drawn together. A row with no token goes by the lift.
      opacity: frame.token ? (floatToken.get() === frame.token || tail.get() ? 1 : 0) : live.get() ? 1 : 0,
      left: frame.x + 10 * l,
      width: frame.width - 20 * l,
      borderRadius: radius.md * l,
      // Matches the carried row (reorder.tsx GROW and shadow), so either can take over from the other.
      transform: [{ translateY: top.get() }, { scale: (1 + 0.06 * l) * (ripple && (holding.get() > 0 || tail.get()) ? rippleScale(0, 0, ripple.clock.get()) : 1) }, ...morphY(speed.get(), 0.35 * l), ...squash(give.get() * l)],
      shadowOpacity: 0.8 * l,
      elevation: Math.round(20 * l),
      // The card's fill sets down with it, so the row it hands back to never pops out of a box.
      // Rounded: a tiny `l` prints as 1.2e-7, which isn't a valid color and crashes the native side.
      // Opaque for as long as it's away from its slot; it fades only while settling in place.
      backgroundColor: `rgba(18, 18, 18, ${Math.round(1000 * l) / 1000})`,
    };
  });
  const card = useAnimatedStyle(() => ({ borderRadius: radius.md * raised.get(), borderColor: `rgba(255, 255, 255, ${Math.round(140 * raised.get()) / 1000})` }));
  const wash = useAnimatedStyle(() => ({ opacity: raised.get() }));
  return (
    <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[styles.lifted, { height: frame.height }, outer]}>
      <Animated.View style={[styles.liftedCard, card]}>
        {children}
        <Animated.View style={[StyleSheet.absoluteFill, styles.liftedWash, wash]} />
      </Animated.View>
    </Animated.View>
  );
}

/** Options that keep the song somewhere: shown as their own row of tiles. */
const keeping: IconName[] = ["add", "playlistAdd", "duplicate"];
/** Options that come after the rest, in a block of their own (below Go to Album and the like). */
const trailing: IconName[] = ["download"];

type Block = { kind: "hero" | "tiles" | "card"; actions: MenuAction[] };

/**
 * The menu in blocks: its main action as a full-width button, then its first group (playing) as
 * a row of tiles, then the ways to keep it as tiles, then the rest in a rounded card, downloads
 * below that, and anything destructive last.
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
  if (after.length) out.push({ kind: "card", actions: after });
  const destructive = later.filter(action => action.destructive);
  if (destructive.length) out.push({ kind: "card", actions: destructive });
  return out;
}

function MenuOptions({ actions, close, onRemove }: { actions: MenuAction[]; close: () => void; onRemove?: (action: MenuAction) => void }) {
  useEffect(() => {
    dismiss = () => close();
    return () => { dismiss = null; };
  }, [close]);
  // The choice runs as the sheet falls, so its result (a sheet, a page) arrives right after.
  const choose = (action: MenuAction) => {
    if (action.removes && onRemove) { onRemove(action); close(); return; }
    close();
    setTimeout(action.run, 90);
  };
  return (
    <SheetScrollView style={styles.options} contentContainerStyle={styles.blocks} scrollsToTop={false} bounces={false} showsVerticalScrollIndicator={false}>
      {/* Each block follows the sheet up a beat behind the last, so the menu settles rather than appears. */}
      {blocks(actions).map((block, index) => <Trailing key={index} index={index}><Animated.View entering={appear(index)} style={block.kind === "card" ? styles.card : styles.tiles}>
        {block.kind === "hero"
          ? <MenuHero action={block.actions[0]} onPress={() => choose(block.actions[0])} />
          : block.kind === "tiles"
          ? block.actions.map((action, at) => <MenuTile key={action.label} action={action} wide={at === block.actions.length - 1 && block.actions.length % 2 === 1} onPress={() => choose(action)} />)
          : block.actions.map((action, at) => <MenuItem key={action.label} action={action} rule={at > 0} onPress={() => choose(action)} />)}
      </Animated.View></Trailing>)}
    </SheetScrollView>
  );
}

/** A block of the menu, trailing the sheet's edge a little more than the one above it. */
function Trailing({ index, children }: { index: number; children: ReactNode }) {
  return <Animated.View style={useTrail(0.5 * (index + 1))}>{children}</Animated.View>;
}

/** The menu's main action, as the page's own Play button: a full-width pill in ink. */
function MenuHero({ action, onPress }: { action: MenuAction; onPress: () => void }) {
  return (
    <Touchable
      accessibilityRole="menuitem"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      haptic="firm"
      scale={0.96}
      onPress={onPress}
      style={styles.hero}
    >
      <Icon name={action.icon} size={16} color={colors.base} optical />
      <Text style={styles.heroLabel} numberOfLines={1}>{action.label}</Text>
    </Touchable>
  );
}

/** A block in a two-column grid: its icon, then its name, for the choices people reach for most. */
function MenuTile({ action, wide, onPress }: { action: MenuAction; wide: boolean; onPress: () => void }) {
  return (
    <Touchable
      accessibilityRole="menuitem"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      haptic="select"
      scale={0.95}
      onPress={onPress}
      style={[styles.tile, wide && styles.tileWide]}
    >
      <Icon name={action.icon} size={MENU_ICON} color={colors.text} optical />
      <Text style={styles.tileLabel} numberOfLines={1}>{action.label}</Text>
    </Touchable>
  );
}

/** A row in a card: its icon, then its name, a hairline from the one above. */
function MenuItem({ action, rule, onPress }: { action: MenuAction; rule: boolean; onPress: () => void }) {
  const tint = action.destructive ? colors.error : colors.text;
  return (
    <Touchable
      accessibilityRole="menuitem"
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      // A long menu scrolls, so a press shows only once it isn't a scroll, as the app's rows do.
      highlight
      haptic={action.destructive ? "remove" : "select"}
      scale={0.985}
      onPress={onPress}
      style={styles.item}
    >
      {rule && <View style={styles.rule} />}
      <Icon name={action.icon} size={MENU_ICON} color={tint} optical />
      <Text style={[styles.label, { color: tint }]} numberOfLines={1}>{action.label}</Text>
    </Touchable>
  );
}

/** Menu icons, a touch larger than a list's: each option is a target of its own. */
const MENU_ICON = 22;
/** Room either side of an option's content. */
const INSET = 18;

const appear = (index: number) => FadeInDown.delay(40 + index * 45).springify().damping(springs.settle.damping).stiffness(springs.settle.stiffness).mass(springs.settle.mass);

const styles = StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "center", gap: space.md + space.xs / 2, paddingHorizontal: space.xs, paddingTop: space.xs, paddingBottom: space.md + space.xs / 2 },
  headingText: { flex: 1, gap: 3 },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.title, fontWeight: "600" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  options: { flexShrink: 1 },
  blocks: { gap: space.md, paddingBottom: space.xs },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  // Two to a row; an odd last one takes the whole row.
  hero: { flexBasis: "100%", flexGrow: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, height: 56, borderRadius: radius.pill, backgroundColor: colors.text },
  heroLabel: { color: colors.base, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "600" },
  // Raised a tone above the sheet, with a hairline edge catching the light along the top: surfaces
  // that sit on the sheet rather than shapes printed on it.
  tile: { flexBasis: "47%", flexGrow: 1, minHeight: 60, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: INSET, borderRadius: radius.lg + 2, borderCurve: "continuous", backgroundColor: fill.card, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge },
  tileWide: { flexBasis: "100%" },
  tileLabel: { flex: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "500" },
  card: { borderRadius: radius.lg + 2, borderCurve: "continuous", overflow: "hidden", backgroundColor: fill.card, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge },
  // Icon and name sit where the tiles' do, so every block lines up down the sheet.
  item: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 56, paddingHorizontal: INSET },
  // From the name's edge, as a grouped list insets its separators.
  rule: { position: "absolute", top: 0, left: INSET + MENU_ICON + 14, right: 0, height: StyleSheet.hairlineWidth, backgroundColor: fill.hairline },
  label: { flex: 1, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "500" },
  lifted: { position: "absolute", top: 0, borderCurve: "continuous", shadowColor: colors.pure, shadowRadius: 32, shadowOffset: { width: 0, height: 18 } },
  liftedCard: { flex: 1, overflow: "hidden", borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: "transparent" },
  liftedWash: { backgroundColor: fill.faint },
});
