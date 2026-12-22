import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Animated, Easing, Pressable, StyleSheet, useAnimatedValue, type GestureResponderEvent, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { useReducedMotion, type SharedValue } from "react-native-reanimated";
import { colors, disabledOpacity, motion, PRESSED_ALPHA, radius, springs, haptic as feedback } from "./theme";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const press = { duration: motion.press.duration, easing: Easing.bezier(...motion.press.curve) };
/** Long enough that a resting thumb doesn't open menus, short enough to feel deliberate. */
export const HOLD_MS = 323;
/** Draggable rows can be picked up 100 ms before the common menu deadline. */
export const MENU_HOLD_MS = HOLD_MS + 100;
/**
 * How long a touch waits before it shows as a press, as iOS lists do: one that turns into a
 * scroll or a swipe meanwhile never sinks or buzzes. A quick tap still lands at once.
 */
export const PRESS_DELAY_MS = 119;
/** The least a control's touch area spans each way: a smaller one reaches past its edges to this, so a thumb doesn't miss it. */
const MIN_TARGET = 48;

/** Where a touch landed on screen, so menus can open from it. */
export type Anchor = { x: number; y: number };
/** Where something sits on screen, in window coordinates. */
export type Frame = { x: number; y: number; width: number; height: number; /** Names the row a lifted menu came from. */ token?: number; /** The row is already lifted (held), so its menu copy starts up off the page. */ raised?: boolean; /** Takes the row out of its list as `run` removes it (see SwipeRow). */ leave?: RowLeave; /** The row's list's set-down ripple (see ripple.ts): set back down by its menu, the row starts it, as a drop does. */ ripple?: { at: SharedValue<number>; clock: SharedValue<number>; epoch: SharedValue<number>; index: SharedValue<number>; /** The row's pickup wobble, carried on by its menu copy. */ give: SharedValue<number> }; /** A card set back down by its menu sinks a touch and eases back (0 to 1 and back): its copy starts it as it lands, the card itself finishes it. */ sink?: SharedValue<number> };
/**
 * Animates a row away, then runs the removal; a removal that resolves to `false` or fails brings
 * it back. `fold` closes its gap as it goes (the default); `delay` holds it a moment first.
 */
export type RowLeave = (run: () => unknown, options?: { fold?: boolean; delay?: number }) => void;
export const anchorOf = (event: GestureResponderEvent): Anchor => ({ x: event.nativeEvent.pageX, y: event.nativeEvent.pageY });

type Props = Omit<PressableProps, "style" | "children" | "onLongPress"> & {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  /** How far it sinks under a finger. */
  scale?: number;
  /** Lights up under a finger, for rows. */
  highlight?: boolean;
  /** The light reaches past the row's sides to the phone's edges (a full-width list row). */
  bleed?: boolean;
  haptic?: keyof typeof feedback | null;
  /** Returning false says the hold didn't take: no buzz. */
  onLongPress?: (event: GestureResponderEvent) => unknown;
  /**
   * The part that lifts when held, for its shadow: `height` from the top and its corner radius
   * (a card's art, not its caption). The whole control otherwise.
   */
  liftShape?: { height: number; radius: number };
  /** Casts no shadow as it rises toward a hold (something with its own hold highlight, like a card). */
  liftShadow?: boolean;
  /** Changing it puts the control straight back at rest, mid-spring or not (it's hidden under a lifted copy of itself). */
  restKey?: number;
  /** false: it doesn't sink while pressed or held (something around it pops it up); a tap sinks it as a quick pulse once it lands. */
  sinkOnHold?: boolean;
};

/**
 * Touch controls give like something soft: they sink under a finger and flow back on release,
 * with haptic feedback. One you can hold dips, then rises off the page as the hold builds,
 * bigger and casting a shadow, and stays up until the finger lets go.
 */
export function Touchable({ style, children, scale = 0.95, highlight = false, bleed = false, haptic = "tap", disabled, onPressIn, onPressOut, onPress, onLongPress, liftShape, liftShadow = true, restKey, sinkOnHold = true, delayLongPress = HOLD_MS - PRESS_DELAY_MS, ...rest }: Props) {
  const down = useAnimatedValue(0);
  /** A tap's sink, for a control that doesn't sink while pressed (`sinkOnHold` false). */
  const tap = useAnimatedValue(0);
  const reduceMotion = useReducedMotion();
  // Virtualized rows can disappear during press feedback.
  useEffect(() => () => { down.stopAnimation(); tap.stopAnimation(); }, [down, tap]);
  // Scaled views draw their text and images as a stretched bitmap on iOS, so it must be at rest by the time it shows again.
  useEffect(() => { if (restKey) { down.stopAnimation(); down.setValue(0); } }, [restKey, down]);
  // Native Animated keeps press/recycle lifetimes out of the Worklets runtime.
  const animated = useMemo(() => ({
    ...(!reduceMotion && scale !== 1 ? { transform: [
      ...(sinkOnHold ? [{ scale: down.interpolate({ inputRange: [-1, 0, 1, 2], outputRange: [1 + (1 - scale) * 0.4, 1, scale, onLongPress ? (highlight ? HELD_SCALE_ROW : HELD_SCALE) : scale - (1 - scale) * 0.6] }) }] : []),
      { scale: tap.interpolate({ inputRange: [0, 1], outputRange: [1, scale] }) },
    ] } : {}),
    ...(highlight && !bleed ? { backgroundColor: down.interpolate({ inputRange: [-1, 0, 1, 2], outputRange: ["rgba(255, 255, 255, 0)", "rgba(255, 255, 255, 0)", `rgba(255, 255, 255, ${PRESSED_ALPHA})`, `rgba(255, 255, 255, ${PRESSED_ALPHA * 1.6})`], extrapolate: "clamp" }) } : {}),
  }), [down, tap, scale, highlight, bleed, reduceMotion, onLongPress, sinkOnHold]);
  const lit = useMemo(() => ({ backgroundColor: down.interpolate({ inputRange: [-1, 0, 1, 2], outputRange: ["rgba(255, 255, 255, 0)", "rgba(255, 255, 255, 0)", `rgba(255, 255, 255, ${PRESSED_ALPHA})`, `rgba(255, 255, 255, ${PRESSED_ALPHA * 1.6})`], extrapolate: "clamp" }) }), [down]);
  /** How far the row's sides are from the phone's, taken where the finger lands. */
  const [sides, setSides] = useState({ left: 0, right: 0 });
  /** How far its touch area reaches past its edges to be at least MIN_TARGET across, once it has laid out. */
  const [slop, setSlop] = useState<{ top: number; bottom: number; left: number; right: number } | undefined>(undefined);
  // Only the rise toward a hold casts it, and it fades with the element coming back down.
  const shadow = useMemo(() => ({ opacity: down.interpolate({ inputRange: [-1, 1, 2], outputRange: [0, 0, 1], extrapolate: "clamp" }) }), [down]);
  const liftable = !!onLongPress && scale !== 1 && liftShadow;
  const corner = liftShape?.radius ?? (StyleSheet.flatten(style)?.borderRadius as number | undefined) ?? radius.md;
  const release = () => {
    if (reduceMotion) down.setValue(0);
    // A button springs back like something soft, swelling a touch past rest and settling; a row
    // (which only lights up) comes back without rebounding.
    else Animated.spring(down, { toValue: 0, ...(scale !== 1 ? { damping: 12, stiffness: 320, mass: 0.6 } : { ...springs.release, overshootClamping: true }), useNativeDriver: true, isInteraction: false }).start();
  };
  return (
    <AnimatedPressable
      {...rest}
      hitSlop={rest.hitSlop ?? slop}
      onLayout={event => {
        rest.onLayout?.(event);
        if (rest.hitSlop !== undefined) return;
        const { width, height } = event.nativeEvent.layout;
        const x = Math.max(0, Math.ceil((MIN_TARGET - width) / 2));
        const y = Math.max(0, Math.ceil((MIN_TARGET - height) / 2));
        const next = x || y ? { top: y, bottom: y, left: x, right: x } : undefined;
        if (next?.top !== slop?.top || next?.left !== slop?.left) setSlop(next);
      }}
      collapsable={false}
      disabled={disabled}
      // Anything that might be scrolled past waits, so a touch that turns into a scroll never sinks or buzzes.
      unstable_pressDelay={PRESS_DELAY_MS}
      // A hold counts from the touch, as a held row's does (ReorderRow), not from when the press shows.
      delayLongPress={delayLongPress}
      onPressIn={event => {
        if (bleed) {
          const { pageX, locationX } = event.nativeEvent;
          const left = Math.max(0, pageX - locationX);
          // The row's own width isn't in the event; a full-width row sits as far from either side.
          const next = { left, right: left };
          if (next.left !== sides.left) setSides(next);
        }
        if (reduceMotion) down.setValue(1);
        else {
          // A quick dip, then a slow squeeze that builds toward the hold.
          Animated.sequence([
            Animated.timing(down, { toValue: 1, ...press, useNativeDriver: true, isInteraction: false }),
            ...(onLongPress ? [Animated.timing(down, { toValue: 2, duration: Math.max(0, delayLongPress - motion.press.duration), easing: Easing.in(Easing.quad), useNativeDriver: true, isInteraction: false })] : []),
          ]).start();
        }
        onPressIn?.(event);
      }}
      onPressOut={event => {
        release();
        onPressOut?.(event);
      }}
      onPress={onPress && (event => {
        if (haptic) feedback[haptic]();
        if (!sinkOnHold && !reduceMotion && scale !== 1) Animated.sequence([
          Animated.timing(tap, { toValue: 1, ...press, useNativeDriver: true, isInteraction: false }),
          Animated.spring(tap, { toValue: 0, damping: 12, stiffness: 320, mass: 0.6, useNativeDriver: true, isInteraction: false }),
        ]).start();
        onPress(event);
      })}
      onLongPress={onLongPress && (event => {
        // Held up until the finger lets go (onPressOut), not dropped as the menu opens.
        if (onLongPress(event) !== false) feedback.hold();
      })}
      style={[style, animated, disabled && { opacity: disabledOpacity }]}
    >
      {bleed && <Animated.View pointerEvents="none" style={[styles.bleed, { left: -sides.left, right: -sides.right }, lit]} />}
      {liftable && <Animated.View pointerEvents="none" style={[styles.shadow, liftShape ? { height: liftShape.height, bottom: undefined } : null, { borderRadius: corner }, highlight && styles.raised, shadow]} />}
      {children}
    </AnimatedPressable>
  );
}

/** How much bigger something held is, risen off the page; a full-width row less, to stay on screen. */
const HELD_SCALE = 1.06;
const HELD_SCALE_ROW = 1.03;

const styles = StyleSheet.create({
  // Black on black, so only its shadow shows, and only past the element's own edge.
  shadow: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.base, borderCurve: "continuous", shadowColor: "#000", shadowOpacity: 0.85, shadowRadius: 22, shadowOffset: { width: 0, height: 14 }, elevation: 16 },
  bleed: { position: "absolute", top: 0, bottom: 0 },
  // A held row reads as a raised card, where its pressed shade would otherwise go.
  raised: { backgroundColor: colors.raised },
});
