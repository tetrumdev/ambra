import { useEffect, useMemo, type ReactNode } from "react";
import { Animated, Easing, Pressable, useAnimatedValue, type GestureResponderEvent, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { disabledOpacity, motion, PRESSED_ALPHA, springs, haptic as feedback } from "./theme";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const press = { duration: motion.press.duration, easing: Easing.bezier(...motion.press.curve) };
/** Long enough that a resting thumb doesn't open menus, short enough to feel deliberate. */
export const HOLD_MS = 323;
/**
 * How long a touch waits before it shows as a press, as iOS lists do: one that turns into a
 * scroll or a swipe meanwhile never sinks or buzzes. A quick tap still lands at once.
 */
export const PRESS_DELAY_MS = 119;

/** Where a touch landed on screen, so menus can open from it. */
export type Anchor = { x: number; y: number };
/** Where something sits on screen, in window coordinates. */
export type Frame = { x: number; y: number; width: number; height: number; /** Names the row a lifted menu came from. */ token?: number; /** The row is already lifted (held), so its menu copy starts up off the page. */ raised?: boolean };
export const anchorOf = (event: GestureResponderEvent): Anchor => ({ x: event.nativeEvent.pageX, y: event.nativeEvent.pageY });

type Props = Omit<PressableProps, "style" | "children" | "onLongPress"> & {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  /** How far it sinks under a finger. */
  scale?: number;
  /** Lights up under a finger, for rows. */
  highlight?: boolean;
  haptic?: keyof typeof feedback | null;
  /** Buttons answer on touch; rows wait for the tap, so scrolling a list never buzzes. */
  hapticOnPressIn?: boolean;
  onLongPress?: (event: GestureResponderEvent) => void;
};

/**
 * Touch controls give like something soft: they sink under a finger and flow back on release,
 * with haptic feedback. A hold keeps squeezing until the menu opens.
 */
export function Touchable({ style, children, scale = 0.95, highlight = false, haptic = "tap", hapticOnPressIn = false, disabled, onPressIn, onPressOut, onPress, onLongPress, ...rest }: Props) {
  const down = useAnimatedValue(0);
  const reduceMotion = useReducedMotion();
  // Virtualized rows can disappear during press feedback.
  useEffect(() => () => down.stopAnimation(), [down]);
  // Native Animated keeps press/recycle lifetimes out of the Worklets runtime.
  const animated = useMemo(() => ({
    ...(!reduceMotion && scale !== 1 ? { transform: [{ scale: down.interpolate({ inputRange: [-1, 0, 1, 2], outputRange: [1 + (1 - scale) * 0.4, 1, scale, scale - (1 - scale) * 0.6] }) }] } : {}),
    ...(highlight ? { backgroundColor: down.interpolate({ inputRange: [-1, 0, 1, 2], outputRange: ["rgba(255, 255, 255, 0)", "rgba(255, 255, 255, 0)", `rgba(255, 255, 255, ${PRESSED_ALPHA})`, `rgba(255, 255, 255, ${PRESSED_ALPHA * 1.6})`], extrapolate: "clamp" }) } : {}),
  }), [down, scale, highlight, reduceMotion]);
  const release = () => {
    if (reduceMotion) down.setValue(0);
    // Springs back to rest from wherever the press had got to, without rebounding past it.
    else Animated.spring(down, { toValue: 0, ...springs.release, overshootClamping: true, useNativeDriver: true, isInteraction: false }).start();
  };
  return (
    <AnimatedPressable
      {...rest}
      collapsable={false}
      disabled={disabled}
      // Buttons that answer on touch do so at once; anything that might be scrolled past waits.
      unstable_pressDelay={hapticOnPressIn ? 0 : PRESS_DELAY_MS}
      delayLongPress={HOLD_MS}
      onPressIn={event => {
        if (reduceMotion) down.setValue(1);
        else {
          // A quick dip, then a slow squeeze that builds toward the hold.
          Animated.sequence([
            Animated.timing(down, { toValue: 1, ...press, useNativeDriver: true, isInteraction: false }),
            ...(onLongPress ? [Animated.timing(down, { toValue: 2, duration: HOLD_MS, easing: Easing.in(Easing.quad), useNativeDriver: true, isInteraction: false })] : []),
          ]).start();
        }
        if (hapticOnPressIn && haptic) feedback[haptic]();
        onPressIn?.(event);
      }}
      onPressOut={event => {
        release();
        onPressOut?.(event);
      }}
      onPress={onPress && (event => {
        if (!hapticOnPressIn && haptic) feedback[haptic]();
        onPress(event);
      })}
      onLongPress={onLongPress && (event => {
        feedback.hold();
        release();
        onLongPress(event);
      })}
      style={[style, animated, disabled && { opacity: disabledOpacity }]}
    >
      {children}
    </AnimatedPressable>
  );
}
