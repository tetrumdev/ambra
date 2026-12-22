import { startTransition, useEffect, useOptimistic, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { morph, useFluid } from "./fluid";
import { colors, fonts, haptic, radius, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";
import { usePageGesture } from "./gestures";

type Item<T extends string> = { value: T; label: string };

/**
 * A row of choices with a white pill behind the chosen one. Picking another sends the pill
 * there with a stretch: its leading edge leaves first and the trailing edge catches up.
 */
export function Segmented<T extends string>({ items, value, onChange, label, wide = false }: { items: Item<T>[]; value: T; onChange(value: T): void; label: string; /** Fills its room with equal, taller choices, for switching a whole view. */ wide?: boolean }) {
  const page = usePageGesture();
  // The pill goes to a choice the moment it's tapped, however long what it changes takes to
  // build; a change the page turns down puts it back.
  const [chosen, choose] = useOptimistic(value);
  const [frames, setFrames] = useState<Record<string, { x: number; width: number }>>({});
  const left = useSharedValue(0);
  const right = useSharedValue(0);
  const ready = useRef(false);
  const frame = frames[chosen];
  useEffect(() => {
    if (!frame) return;
    const end = frame.x + frame.width;
    if (!ready.current) { ready.current = true; left.set(frame.x); right.set(end); return; }
    // The edge in the direction of travel moves first and faster.
    const forward = frame.x > left.get();
    left.set(withSpring(frame.x, forward ? springs.settle : springs.snappy));
    right.set(withSpring(end, forward ? springs.snappy : springs.settle));
  }, [frame, left, right]);
  // Its edges already travel apart; it also leans into the move and settles round once there.
  const speed = useFluid(left);
  const pill = useAnimatedStyle(() => ({ left: left.get(), width: Math.max(0, right.get() - left.get()), ...morph(speed.get(), 36, 0.5, false) }));
  return (
    <ScrollView horizontal scrollsToTop={false} block={page ?? undefined} showsHorizontalScrollIndicator={false} scrollEnabled={!wide} contentContainerStyle={wide ? styles.wideRow : styles.row} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <View style={wide && styles.wide}>
        <Animated.View pointerEvents="none" style={[styles.pill, pill, !frame && styles.hidden]} />
        <View style={styles.items}>
          {items.map(item => {
            const on = item.value === chosen;
            return <Touchable key={item.value} accessibilityRole="radio" accessibilityState={{ checked: on }} haptic={null} scale={0.9}
              onPress={() => { if (!on) { haptic.tick(); startTransition(() => { choose(item.value); onChange(item.value); }); } }}
              onLayout={event => { const { x, width } = event.nativeEvent.layout; setFrames(current => current[item.value]?.x === x && current[item.value]?.width === width ? current : { ...current, [item.value]: { x, width } }); }}
              style={[styles.item, wide && styles.wideItem]}>
              <Text numberOfLines={1} style={[styles.text, on && styles.textOn]}>{item.label}</Text>
            </Touchable>;
          })}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 20, paddingVertical: 4 },
  items: { flexDirection: "row", gap: 6 },
  wideRow: { flexGrow: 1 },
  wide: { flex: 1 },
  wideItem: { flex: 1, minHeight: 48 },
  item: { minHeight: 36, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  pill: { position: "absolute", top: 0, bottom: 0, borderRadius: radius.pill, backgroundColor: colors.text },
  hidden: { opacity: 0 },
  text: { fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "600", color: colors.muted },
  textOn: { color: colors.base },
});
