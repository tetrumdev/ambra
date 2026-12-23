import { useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { BlurView } from "expo-blur";
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import Animated, { FadeIn, FadeOut, interpolate, interpolateColor, useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { Icon, type IconName } from "../Icons";
import { colors, fill, fonts, glass, haptic, radius, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";
import { useDockBar } from "./dockBar";

/** The open field, and the pill it folds into. */
const HEIGHT = 48;
const PILL_HEIGHT = 36;
/** Between the field and what it floats over. */
export const DOCK_FIELD_GAP = 8;
/** What a list leaves at its end so its last row scrolls clear of the field. */
export const DOCK_FIELD_ROOM = HEIGHT + DOCK_FIELD_GAP;
const PILL_SIDE = 13;
const ICON = 15;
const ICON_GAP = 7;

/**
 * A field floating at the foot of a page, over the slim player (or the queue's switch), whose
 * container carries it and those controls up on the keyboard together. With `pill` it rests as a
 * small button of that name and opens to the full width while it's typed in or holds text.
 * Fills its parent, sitting at its bottom right; `children` stand over its right end (Search's
 * service picker).
 */
export function DockField({ value, onChangeText, placeholder, accessibilityLabel, pill, input: given, onBlur, children }: {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  accessibilityLabel: string;
  pill?: string;
  input?: RefObject<ComponentRef<typeof TextInput> | null>;
  onBlur?(): void;
  children?: ReactNode;
}) {
  const own = useRef<ComponentRef<typeof TextInput>>(null);
  const input = given ?? own;
  const [focused, setFocused] = useState(false);
  const open = !pill || focused || !!value;
  const room = useSharedValue(0);
  /** The pill's name, as wide as the phone's text size makes it. */
  const label = useSharedValue(40);
  const grown = useDerivedValue(() => withSpring(open ? 1 : 0, springs.settle));
  const focus = useDerivedValue(() => withTiming(focused ? 1 : 0, { duration: 180 }));
  const box = useAnimatedStyle(() => {
    const small = label.get() + ICON + ICON_GAP + PILL_SIDE * 2;
    return {
      width: small + (Math.max(small, room.get()) - small) * grown.get(),
      height: PILL_HEIGHT + (HEIGHT - PILL_HEIGHT) * grown.get(),
      borderColor: interpolateColor(focus.get(), [0, 1], [fill.edge, colors.inputFocus]),
    };
  });
  const name = useAnimatedStyle(() => ({ opacity: interpolate(grown.get(), [0, 0.4], [1, 0], "clamp") }));
  const field = useAnimatedStyle(() => ({ opacity: interpolate(grown.get(), [0.3, 0.9], [0, 1], "clamp") }));
  const closable = open && (!!value || !!pill);
  const clear = () => {
    haptic.tick();
    // Already empty, it closes; emptied while typing (or in Search), typing carries on.
    if (!value) { input.current?.blur(); return; }
    onChangeText("");
    if (focused || !pill) input.current?.focus();
  };
  return (
    <View pointerEvents="box-none" style={styles.space} onLayout={event => room.set(event.nativeEvent.layout.width)}>
      <Animated.View style={[styles.box, box]}>
        {Platform.OS === "ios" && <BlurView pointerEvents="none" tint="dark" intensity={55} style={StyleSheet.absoluteFill} />}
        <Icon name="search" size={ICON} color={focused || value ? colors.text : colors.secondary} />
        {pill && <Animated.Text pointerEvents="none" numberOfLines={1} onLayout={event => label.set(Math.ceil(event.nativeEvent.layout.width))} style={[styles.name, name]}>{pill}</Animated.Text>}
        <Animated.View pointerEvents={open ? "auto" : "none"} style={[styles.field, !!children && styles.fieldBesideChildren, field]}>
          <TextInput ref={input} value={value} onChangeText={onChangeText} placeholder={placeholder} accessibilityLabel={accessibilityLabel}
            accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"}
            placeholderTextColor={colors.secondary} selectionColor={colors.accent} keyboardAppearance="dark"
            autoCorrect={false} autoCapitalize="none" returnKeyType="search"
            onFocus={() => { haptic.tick(); setFocused(true); }} onBlur={() => { setFocused(false); onBlur?.(); }} style={styles.input} />
          {closable && <Animated.View entering={FadeIn.duration(120)} exiting={FadeOut.duration(120)}>
            <Touchable accessibilityRole="button" accessibilityLabel={value ? `Clear ${pill?.toLowerCase() ?? "search"}` : `Close ${pill?.toLowerCase()}`} haptic={null} scale={0.8} onPress={clear} style={styles.clear}>
              <Icon name="close" size={10} color={colors.base} />
            </Touchable>
          </Animated.View>}
        </Animated.View>
        {!open && <Touchable accessibilityRole="button" accessibilityLabel={accessibilityLabel} haptic={null} scale={0.95} onPress={() => input.current?.focus()} style={StyleSheet.absoluteFill}><View /></Touchable>}
      </Animated.View>
      {children}
    </View>
  );
}

/**
 * Desktop's service picker, turned over: the chosen service's mark at the field's right end, which
 * unfolds upward into the others. Give it to a `DockField` as its children.
 */
export function DockPicker<Value extends string>({ label, value, options, onChange }: {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string; icon: IconName }[];
  onChange(value: Value): void;
}) {
  const [open, setOpen] = useState(false);
  const chosen = options.find(option => option.value === value) ?? options[0];
  const others = options.filter(option => option !== chosen);
  const count = others.length;
  const unfolded = useDerivedValue(() => withSpring(open ? 1 : 0, springs.settle));
  const column = useAnimatedStyle(() => ({ height: HEIGHT * (1 + count * unfolded.get()) }));
  const surface = useAnimatedStyle(() => ({ opacity: interpolate(unfolded.get(), [0, 0.15], [0, 1], "clamp") }));
  return <>
    {open && <Pressable accessibilityRole="button" accessibilityLabel={`Close ${label.toLowerCase()}`} onPress={() => setOpen(false)} style={StyleSheet.absoluteFill} />}
    <Animated.View style={[styles.column, column]}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.columnSurface, surface]} />
      <View pointerEvents={open ? "auto" : "none"} accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"} style={styles.others}>
        {others.map(option => <Touchable key={option.value} accessibilityRole="button" accessibilityLabel={option.label} haptic="select" scale={0.85}
          onPress={() => { setOpen(false); onChange(option.value); }} style={styles.option}><Icon name={option.icon} size={20} /></Touchable>)}
      </View>
      <Touchable accessibilityRole="button" accessibilityLabel={`${label}: ${chosen.label}`} accessibilityState={{ expanded: open }} disabled={!count} haptic="select" scale={0.85}
        onPress={() => setOpen(value => !value)} style={styles.option}><Icon name={chosen.icon} size={20} /></Touchable>
    </Animated.View>
  </>;
}

/** Draws the front page's bar; one page's fades into the next's. */
export function DockBarHost() {
  const bar = useDockBar();
  return bar && <Animated.View key={bar.owner} entering={FadeIn.duration(180)} exiting={FadeOut.duration(120)} pointerEvents="box-none" style={StyleSheet.absoluteFill}>{bar.node}</Animated.View>;
}

const styles = StyleSheet.create({
  space: { ...StyleSheet.absoluteFill, justifyContent: "flex-end", alignItems: "flex-end" },
  // iOS frosts what's under it; elsewhere it's solid.
  box: { flexDirection: "row", alignItems: "center", paddingHorizontal: PILL_SIDE - 1, borderRadius: radius.pill, borderCurve: "continuous", borderWidth: 1, backgroundColor: Platform.OS === "ios" ? glass.dock : "#1c1c1c", overflow: "hidden" },
  name: { position: "absolute", left: PILL_SIDE - 1 + ICON + ICON_GAP, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "500" },
  field: { flex: 1, flexDirection: "row", alignItems: "center", marginLeft: 10 },
  fieldBesideChildren: { marginRight: HEIGHT - PILL_SIDE },
  input: { flex: 1, height: HEIGHT, paddingVertical: 0, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  clear: { width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.muted },
  column: { position: "absolute", right: 0, bottom: 0, width: HEIGHT, overflow: "hidden", borderRadius: HEIGHT / 2, borderCurve: "continuous", justifyContent: "flex-end" },
  columnSurface: { borderRadius: HEIGHT / 2, borderCurve: "continuous", borderWidth: 1, borderColor: fill.edge, backgroundColor: "#1c1c1c" },
  others: { position: "absolute", left: 0, right: 0, bottom: HEIGHT },
  option: { width: HEIGHT, height: HEIGHT, alignItems: "center", justifyContent: "center" },
});
