import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture, type PanGestureConfig } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { Icon } from "../Icons";
import { colors, haptic, rubberBand, springs } from "../theme";
import { feelGrab, feelMove, SLIDER_STEP_PERCENT, type SliderFeel } from "./sliderFeel";

const HEIGHT = 30;
/** The thin bar's height, as the player's progress bar: it doubles while held. */
const THIN = 7;

/**
 * A volume bar you squeeze: it swells under the finger and moves by how far the finger travels
 * (so touching it never jumps the level). Pulled past either end it stretches and the phone
 * bumps; it springs back on release. The drag runs on the UI thread, so the bar keeps up with the
 * finger however busy JavaScript is; only the level itself goes back to it.
 */
export function VolumeSlider({ value, disabled = false, label, thin = false, onChange }: {
  value: number;
  disabled?: boolean;
  label: string;
  /** The player's look: a bar like its progress bar, a speaker at either end. */
  thin?: boolean;
  /** Called as the level moves (0 to 100). */
  onChange(value: number): void;
}) {
  const width = useSharedValue(1);
  const level = useSharedValue(value / 100);
  const over = useSharedValue(0);
  const held = useSharedValue(0);
  const start = useSharedValue(0);
  const holding = useSharedValue(false);
  const feel = useSharedValue<SliderFeel>({ edge: 0, detent: 0 });
  const lastSent = useSharedValue(Math.round(value));
  useEffect(() => { if (!holding.get()) level.set(withSpring(value / 100, springs.snappy)); }, [value, level, holding]);
  // Through a ref, so the gesture's settings stay the same object between renders (a new one is
  // sent to the native side again) while still calling the latest handler.
  const changed = useRef(onChange);
  useLayoutEffect(() => { changed.current = onChange; });
  const send = useMemo(() => (next: number) => changed.current(next), []);

  const panConfig = useMemo<PanGestureConfig>(() => ({
    enabled: !disabled,
    activeOffsetX: [-4, 4],
    failOffsetY: [-14, 14],
    onBegin: () => {
      "worklet";
      feelGrab(feel, level.get());
      held.set(withSpring(1, springs.snappy));
    },
    onActivate: () => {
      "worklet";
      holding.set(true);
      start.set(level.get());
      lastSent.set(Math.round(level.get() * 100));
    },
    onUpdate: event => {
      "worklet";
      const w = width.get();
      const raw = start.get() + event.translationX / w;
      const clamped = Math.min(1, Math.max(0, raw));
      level.set(clamped);
      over.set(raw < 0 ? rubberBand(raw * w, 24) : raw > 1 ? rubberBand((raw - 1) * w, 24) : 0);
      feelMove(feel, raw);
      const next = Math.round(clamped * 100);
      if (next !== lastSent.get()) { lastSent.set(next); scheduleOnRN(send, next); }
    },
    onFinalize: () => {
      "worklet";
      holding.set(false);
      held.set(withSpring(0, springs.release));
      over.set(withSpring(0, springs.release));
    },
  }), [disabled]); // eslint-disable-line react-hooks/exhaustive-deps
  const pan = usePanGesture(panConfig);

  const trackStyle = useAnimatedStyle(() => {
    const stretch = over.get();
    // Squeezed thinner as it stretches, thicker while held.
    const squeeze = 1 - Math.min(0.3, Math.abs(stretch) / 60);
    const pull = [{ translateX: stretch * 0.5 }, { scaleX: 1 + Math.abs(stretch) / Math.max(1, width.get()) }];
    if (thin) {
      // A height, as the progress bar's, so its ends stay round as it grows.
      const height = THIN * (1 + held.get()) * squeeze;
      return { height, borderRadius: height / 2, backgroundColor: `rgba(255, 255, 255, ${Math.round(350 + 150 * held.get()) / 1000})`, transform: pull };
    }
    return { transform: [...pull, { scaleY: (1 + held.get() * 0.35) * squeeze }] };
  });
  // Rounded, so a value springing toward 0 never prints as an exponent like "1e-9%".
  // A transform, not a width, so dragging never lays the sheet out again.
  const fillStyle = useAnimatedStyle(() => ({ transform: [{ scaleX: level.get() }] }));
  return (
    <GestureDetector gesture={pan}>
      <View collapsable={false} accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityValue={{ min: 0, max: 100, now: Math.round(value) }}
        accessibilityState={{ disabled }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={event => {
          if (disabled) return;
          const step = event.nativeEvent.actionName === "increment" ? SLIDER_STEP_PERCENT : -SLIDER_STEP_PERCENT;
          const next = Math.min(100, Math.max(0, value + step));
          if (next === value) return;
          haptic.tick();
          onChange(next);
        }}
        onLayout={thin ? undefined : event => width.set(Math.max(1, event.nativeEvent.layout.width))}
        style={[styles.frame, thin && styles.thinFrame, disabled && styles.disabled]}>
        {thin ? <>
          <Icon name="volumeMuted" size={12} color={colors.secondary} />
          <View style={styles.thinSlot} onLayout={event => width.set(Math.max(1, event.nativeEvent.layout.width))}>
            <Animated.View style={[styles.thinTrack, trackStyle]}>
              <Animated.View style={[styles.fill, fillStyle]} />
            </Animated.View>
          </View>
          <Icon name="output" size={12} color={colors.secondary} />
        </> : <Animated.View style={[styles.track, trackStyle]}>
          <Animated.View style={[styles.fill, fillStyle]} />
          <View pointerEvents="none" style={styles.icon}><Icon name={value <= 0 ? "volumeMuted" : value < 50 ? "volumeMid" : "output"} size={13} color="#6a6a6a" /></View>
        </Animated.View>}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  frame: { height: 44, justifyContent: "center" },
  disabled: { opacity: 0.4 },
  track: { height: HEIGHT, borderRadius: HEIGHT / 2, overflow: "hidden", backgroundColor: "#1a1a1a", borderCurve: "continuous" },
  fill: { width: "100%", height: "100%", transformOrigin: "left", backgroundColor: colors.text },
  icon: { position: "absolute", left: 10, top: 0, bottom: 0, justifyContent: "center" },
  thinFrame: { height: 30, flexDirection: "row", alignItems: "center", gap: 12 },
  thinSlot: { flex: 1, height: THIN * 2, justifyContent: "center" },
  thinTrack: { overflow: "hidden", borderCurve: "continuous" },
});
