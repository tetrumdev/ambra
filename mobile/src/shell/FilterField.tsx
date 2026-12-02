import { useRef, useState, type ComponentRef } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import Animated, { interpolateColor, useAnimatedStyle, useDerivedValue, withSpring, withTiming } from "react-native-reanimated";
import { Icon } from "../Icons";
import { colors, fill, fonts, haptic, radius, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";

const HEIGHT = 40;

/**
 * A page's filter: a soft pill with the search mark, which brightens a little while typing in it.
 * Clear grows in once there's something to clear.
 */
export function FilterField({ value, onChangeText, placeholder, accessibilityLabel }: {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  accessibilityLabel: string;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [focused, setFocused] = useState(false);
  const focus = useDerivedValue(() => withTiming(focused ? 1 : 0, { duration: 180 }));
  const filled = useDerivedValue(() => withSpring(value ? 1 : 0, springs.bouncy));
  const box = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(focus.get(), [0, 1], [fill.faint, fill.card]),
    borderColor: interpolateColor(focus.get(), [0, 1], [fill.hairline, "rgba(230, 211, 177, 0.45)"]),
  }));
  const clear = useAnimatedStyle(() => ({ opacity: filled.get(), transform: [{ scale: 0.4 + filled.get() * 0.6 }] }));
  return (
    <Animated.View style={[styles.box, box]}>
      <Icon name="search" size={15} color={focused || value ? colors.text : colors.faint} />
      <TextInput ref={input} value={value} onChangeText={onChangeText} placeholder={placeholder} accessibilityLabel={accessibilityLabel}
        placeholderTextColor={colors.faint} selectionColor={colors.accent} keyboardAppearance="dark"
        autoCorrect={false} autoCapitalize="none" returnKeyType="search"
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} style={styles.input} />
      <View style={styles.clearSlot} pointerEvents={value ? "auto" : "none"}>
        <Animated.View style={clear}>
          <Touchable accessibilityRole="button" accessibilityLabel="Clear filter" haptic={null} scale={0.8} hitSlop={10}
            onPress={() => { haptic.tick(); onChangeText(""); input.current?.focus(); }} style={styles.clear}>
            <Icon name="close" size={9} color={colors.base} />
          </Touchable>
        </Animated.View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box: { flexDirection: "row", alignItems: "center", gap: 10, height: HEIGHT, paddingLeft: 14, paddingRight: 10, borderRadius: radius.pill, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, height: HEIGHT, paddingVertical: 0, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small },
  clearSlot: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  clear: { width: 18, height: 18, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.muted },
});
