import { useLayoutEffect, useRef, useState } from "react";
import { BlurView } from "expo-blur";
import { Platform, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture, useTapGesture, useExclusiveGestures } from "react-native-gesture-handler";
import Animated, { interpolateColor, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors, fonts, glass, haptic, rubberBand, springs, textSize } from "../theme";
import { morph, useFluid } from "./fluid";

/** Plain JS functions, so the UI-thread scrub can hand them back to JavaScript. */
const tickHaptic = () => haptic.tick();
const softHaptic = () => haptic.soft();
const HEIGHT = 46;
const INSET = 4;

/**
 * The tabs as words on a bar, with a lens behind the chosen one. The lens follows the pages as
 * they're swiped and stretches toward where it's going, like a drop of liquid pulled along.
 * Drag along the bar to scrub through tabs (a tick at each); tap one to jump; tap the chosen
 * one again to go back to its first page.
 */
export function TabBar({ labels, index, page, onSelect, onReselect }: {
  labels: string[];
  index: number;
  page: SharedValue<number>;
  onSelect(index: number): void;
  onReselect(): void;
}) {
  const [width, setWidth] = useState(1);
  const segment = width / labels.length;
  const pressed = useSharedValue(0);
  const latest = useRef({ index, segment, onSelect, onReselect });
  useLayoutEffect(() => { latest.current = { index, segment, onSelect, onReselect }; });

  const slotAt = (x: number) => Math.min(labels.length - 1, Math.max(0, Math.floor(x / latest.current.segment)));
  const tap = useTapGesture({
    runOnJS: true,
    maxDuration: 400,
    onBegin: () => pressed.set(withSpring(1, springs.snappy)),
    onActivate: event => {
      const slot = slotAt(event.x);
      if (slot === latest.current.index) { haptic.tap(); latest.current.onReselect(); return; }
      haptic.tick();
      page.set(withSpring(slot, springs.settle));
      latest.current.onSelect(slot);
    },
    onFinalize: () => pressed.set(withSpring(0, springs.release)),
  });
  // The scrub runs on the UI thread, so the lens and pages follow the finger even while JavaScript is busy.
  const where = useSharedValue({ index, segment, slot: index });
  useLayoutEffect(() => { where.set({ ...where.get(), index, segment }); }, [where, index, segment]);
  const select = (slot: number) => latest.current.onSelect(slot);
  const count = labels.length;
  const pan = usePanGesture({
    activeOffsetX: [-6, 6],
    onBegin: () => { "worklet"; pressed.set(withSpring(1, springs.snappy)); },
    onActivate: () => { "worklet"; where.set({ ...where.get(), slot: where.get().index }); scheduleOnRN(softHaptic); },
    onUpdate: event => {
      "worklet";
      const now = where.get();
      const size = now.segment;
      const raw = event.x / size - 0.5;
      const last = count - 1;
      page.set(raw < 0 ? rubberBand(raw * size, size) / size : raw > last ? last + rubberBand((raw - last) * size, size) / size : raw);
      const slot = Math.min(last, Math.max(0, Math.floor(event.x / size)));
      if (slot !== now.slot) { where.set({ ...now, slot }); scheduleOnRN(tickHaptic); }
    },
    onDeactivate: event => {
      "worklet";
      const { slot, index: current, segment: size } = where.get();
      page.set(withSpring(slot, { ...springs.settle, velocity: event.velocityX / size }));
      if (slot !== current) scheduleOnRN(select, slot);
    },
    onFinalize: () => { "worklet"; pressed.set(withSpring(0, springs.release)); },
  });
  const gesture = useExclusiveGestures(pan, tap);

  // Swept between tabs, the lens leans and draws its tail in like a drop, then settles round.
  const speed = useFluid(page, segment);
  const lensStyle = useAnimatedStyle(() => {
    const value = page.get();
    const nearest = Math.round(value);
    const between = Math.abs(value - nearest);
    // Stretched mid-move, squeezed thinner as it stretches; swollen a little under a finger.
    const stretch = 1 + between * 0.9;
    const squeeze = 1 - between * 0.28;
    const grow = 1 + pressed.get() * 0.06;
    const height = (HEIGHT - INSET * 2) * squeeze * grow;
    const { transform: give, ...corners } = morph(speed.get(), height, 0.6, false);
    return {
      width: (segment - INSET * 2) * stretch * grow,
      height,
      ...corners,
      transform: [{ translateX: value * segment + INSET - (segment - INSET * 2) * (stretch * grow - 1) / 2 }, { translateY: (HEIGHT - INSET * 2) * (1 - squeeze * grow) / 2 }, ...give],
    };
  });
  const barStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 + pressed.get() * 0.02 }] }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View collapsable={false} accessibilityRole="tablist" onLayout={event => setWidth(event.nativeEvent.layout.width)} style={[styles.bar, barStyle]}>
        {Platform.OS === "ios" && <BlurView pointerEvents="none" tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}
        <Animated.View pointerEvents="none" style={[styles.lens, lensStyle]} />
        {labels.map((label, at) => <Label key={label} label={label} at={at} page={page} selected={at === index} />)}
      </Animated.View>
    </GestureDetector>
  );
}

function Label({ label, at, page, selected }: { label: string; at: number; page: SharedValue<number>; selected: boolean }) {
  const style = useAnimatedStyle(() => {
    const near = Math.max(0, 1 - Math.abs(page.get() - at));
    // Colour only: a label scaled even slightly went coarse when the app behind a sheet was transformed.
    return { color: interpolateColor(near, [0, 1], [colors.muted, colors.text]) };
  });
  return (
    <View accessible accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected }} style={styles.slot}>
      <Animated.Text style={[styles.label, selected && styles.selected, style]}>{label}</Animated.Text>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { height: HEIGHT, flexDirection: "row", borderRadius: HEIGHT / 2, borderCurve: "continuous", backgroundColor: glass.dock, borderWidth: StyleSheet.hairlineWidth, borderColor: glass.border, overflow: "hidden" },
  lens: { position: "absolute", left: 0, top: INSET, borderRadius: HEIGHT, borderCurve: "continuous", backgroundColor: glass.lens },
  slot: { flex: 1, alignItems: "center", justifyContent: "center" },
  label: { fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "500" },
  selected: { fontWeight: "600" },
});
