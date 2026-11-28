import { useEffect, useRef } from "react";
import { Animated, Easing, StyleSheet, useAnimatedValue } from "react-native";

const MIN_THUMB = 36;
const INSET = 3;
const HIDE_AFTER_MS = 900;

/** The thumb's length and travel for a list of `content` points seen through `viewport`. */
export function scrollbarGeometry(content: number, viewport: number, track: number) {
  if (content <= viewport || track <= 0) return null;
  const thumb = Math.min(track, Math.max(MIN_THUMB, track * viewport / content));
  return { thumb, travel: track - thumb, range: content - viewport };
}

/**
 * The app's own scrollbar, as on desktop. It's sized from the whole list, not the rows drawn
 * so far, so it doesn't shrink as a long playlist renders while scrolling. It follows the scroll
 * on the native driver, shows while scrolling and fades once it stops.
 */
export function ListScrollbar({ scroll, content, viewport, top = 0, bottom = 0 }: {
  scroll: Animated.Value; content: number; viewport: number; top?: number; bottom?: number;
}) {
  const opacity = useAnimatedValue(0);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    const fade = (to: number, duration: number) => Animated.timing(opacity, { toValue: to, duration, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    const listener = scroll.addListener(() => {
      if (!shown.current) { shown.current = true; fade(1, 120); }
      if (hide.current) clearTimeout(hide.current);
      hide.current = setTimeout(() => { shown.current = false; fade(0, 400); }, HIDE_AFTER_MS);
    });
    return () => { scroll.removeListener(listener); if (hide.current) clearTimeout(hide.current); };
  }, [scroll, opacity]);
  const geometry = scrollbarGeometry(content, viewport, viewport - top - bottom - INSET * 2);
  if (!geometry) return null;
  const translateY = scroll.interpolate({ inputRange: [0, geometry.range], outputRange: [0, geometry.travel], extrapolate: "clamp" });
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={[styles.thumb, { top: top + INSET, height: geometry.thumb, opacity, transform: [{ translateY }] }]} />;
}

const styles = StyleSheet.create({
  thumb: { position: "absolute", right: 3, width: 4, borderRadius: 2, backgroundColor: "rgba(255, 255, 255, 0.45)" },
});
