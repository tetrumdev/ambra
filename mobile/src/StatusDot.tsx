import { createContext, memo, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { BlurView } from "expo-blur";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Touchable } from "./Touchable";
import { colors, fonts, textSize } from "./theme";

const StatusContext = createContext<{ message: string | null; toggle(): void }>({ message: null, toggle: () => {} });

export function ConnectionStatus({ message, children }: { message: string | null; children: ReactNode }) {
  const { top } = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const status = useMemo(() => ({ message, toggle: () => setOpen(value => !value) }), [message]);
  useEffect(() => {
    if (!message) {
      setOpen(false);
      return;
    }
    if (!open) return;
    const timer = setTimeout(() => setOpen(false), 6000);
    return () => clearTimeout(timer);
  }, [open, message]);
  return <StatusContext.Provider value={status}>
    {children}
    {open && message && <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(140)} style={[styles.panel, { top: top + 76 }]}>
      <Touchable accessibilityRole="button" accessibilityLabel="Dismiss" scale={0.98} onPress={() => setOpen(false)}>
        <BlurView tint="dark" intensity={40} style={StyleSheet.absoluteFill} />
        <Text style={styles.text}>{message}</Text>
      </Touchable>
    </Animated.View>}
  </StatusContext.Provider>;
}

/** A server connection failure beside Settings. Details open when the dot is tapped. */
export const StatusDot = memo(function StatusDot() {
  const { message, toggle } = useContext(StatusContext);
  if (!message) return null;
  return <Animated.View entering={FadeIn.duration(240)}>
    <Touchable accessibilityRole="button" accessibilityLabel={message} accessibilityHint="Shows connection details" haptic="select" scale={0.8} onPress={toggle} style={styles.hit}>
      <View style={styles.dot} />
    </Touchable>
  </Animated.View>;
});

const styles = StyleSheet.create({
  hit: { width: 32, height: 40, alignItems: "center", justifyContent: "center" },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: "rgba(255, 255, 255, 0.4)" },
  panel: {
    position: "absolute", right: 20, maxWidth: 260, zIndex: 20, overflow: "hidden", borderRadius: 14, borderCurve: "continuous",
    backgroundColor: "rgba(28, 28, 28, 0.6)", borderWidth: StyleSheet.hairlineWidth, borderColor: "rgba(255, 255, 255, 0.12)",
  },
  text: { paddingHorizontal: 14, paddingVertical: 11, color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 19 },
});
