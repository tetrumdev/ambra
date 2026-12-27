import { useRef, useState, type ComponentRef, type RefObject } from "react";
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { Animated as RNAnimated, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import Animated, { Easing, FadeIn, FadeOut, interpolate, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";
import { Icon, type IconName } from "../Icons";
import { colors, fill, fonts, glass, haptic, radius, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";
import { TYPING_CONTROLS, useKeyboardHeight } from "./keyboard";

/** The open field, and the pill it folds into. */
const HEIGHT = 48;
const PILL_HEIGHT = 36;
/** Between the field and what it floats over. */
const DOCK_FIELD_GAP = 8;
/** What a list leaves at its end so its last row scrolls clear of the field. */
export const DOCK_FIELD_ROOM = HEIGHT + DOCK_FIELD_GAP;
/** A list at least this much taller than the screen takes the pill away at its end; a shorter one couldn't be scrolled to bring it back. */
const TUCK_FROM = 160;
const PILL_SIDE = 13;
/** An option's mark. The services' logos stand smaller in their padded squares than the app's own icons. */
const markSize = (icon: IconName) => icon.startsWith("service:") ? 26 : 24;
const ICON = 15;
const ICON_GAP = 7;
/** Over the field, how far the rows under it take to fade out while typing. */
const FADE = 32;

/** Whether a pill goes away at the end of a list that scrolls to `end`, so the list needn't leave it `DOCK_FIELD_ROOM`. */
export const pillTucks = (end: number) => end > TUCK_FROM;

/**
 * A field floating at the foot of its page, over the slim player (or the queue's switch). Typed in,
 * it alone rides up on the keyboard, which covers those. With `pill` it rests as a small button of
 * that name and opens to the full width while it's typed in or holds text. `picker` puts the chosen
 * option's mark at its right end, which unrolls along the field into the others.
 */
export function DockField<Value extends string>({ value, onChangeText, placeholder, accessibilityLabel, rest, sheet = false, pill, input: given, onBlur, picker, tuck }: {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  accessibilityLabel: string;
  /** How far up the screen what it floats over reaches. */
  rest: number;
  /** In a sheet, whose rows fade out by themselves. */
  sheet?: boolean;
  pill?: string;
  input?: RefObject<ComponentRef<typeof TextInput> | null>;
  onBlur?(): void;
  /** The list's scroll and how far it goes: at its end the resting pill slips away behind what it floats over (see `pillTucks`). */
  tuck?: { scroll: RNAnimated.Value; end: number };
  picker?: { label: string; value: Value; options: readonly { value: Value; label: string; icon: IconName }[]; onChange(value: Value): void };
}) {
  const own = useRef<ComponentRef<typeof TextInput>>(null);
  const input = given ?? own;
  const [focused, setFocused] = useState(false);
  const open = !pill || focused || !!value;
  const room = useSharedValue(0);
  /** The pill's name, as wide as the phone's text size makes it. */
  const label = useSharedValue(40);
  const grown = useDerivedValue(() => withSpring(open ? 1 : 0, springs.settle));
  const keyboard = useKeyboardHeight();
  /** From taking focus until the keyboard is down again: one raised for another field leaves this one be. */
  const typing = useSharedValue(0);
  useAnimatedReaction(() => keyboard.get() === 0, (down, before) => { if (down && before === false) typing.set(0); });
  const ride = () => scheduleOnUI(() => {
    "worklet";
    // The first focus can be heard of after the keyboard has started up: it then catches up rather than jumping there.
    typing.set(keyboard.get() > 0 ? withTiming(1, { duration: 160, easing: Easing.out(Easing.cubic) }) : 1);
  });
  const lift = useDerivedValue(() => typing.get() * Math.max(0, keyboard.get() - rest));
  const riding = useAnimatedStyle(() => ({ transform: [{ translateY: -lift.get() }] }));
  const shade = useAnimatedStyle(() => ({ opacity: interpolate(lift.get(), [0, 80], [0, 1], "clamp") }));
  const [picking, setPicking] = useState(false);
  const chosen = picker && (picker.options.find(option => option.value === picker.value) ?? picker.options[0]);
  const others = picker?.options.filter(option => option !== chosen) ?? [];
  const count = others.length;
  const unrolled = useDerivedValue(() => withSpring(picking ? 1 : 0, springs.settle));
  const marks = useAnimatedStyle(() => ({ width: HEIGHT * (1 + count * unrolled.get()) }));
  const picked = useAnimatedStyle(() => ({ opacity: interpolate(unrolled.get(), [0.4, 1], [0, 1], "clamp") }));
  const box = useAnimatedStyle(() => {
    const small = label.get() + ICON + ICON_GAP + PILL_SIDE * 2;
    return {
      width: small + (Math.max(small, room.get()) - small) * grown.get(),
      height: PILL_HEIGHT + (HEIGHT - PILL_HEIGHT) * grown.get(),
    };
  });
  const name = useAnimatedStyle(() => ({ opacity: interpolate(grown.get(), [0, 0.4], [1, 0], "clamp") }));
  const field = useAnimatedStyle(() => ({ opacity: interpolate(grown.get(), [0.3, 0.9], [0, 1], "clamp") * interpolate(unrolled.get(), [0, 0.5], [1, 0], "clamp") }));
  const closable = open && (!!value || !!pill);
  const clear = () => {
    haptic.tick();
    // Already empty, it closes; emptied while typing (or in Search), typing carries on.
    if (!value) { input.current?.blur(); return; }
    onChangeText("");
    if (focused || !pill) input.current?.focus();
  };
  const tucked = !open && tuck ? tuck.scroll.interpolate({ inputRange: [tuck.end - 72, tuck.end - 12], outputRange: [0, 1], extrapolate: "clamp" }) : null;
  return (
    <RNAnimated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, tucked && { opacity: tucked.interpolate({ inputRange: [0, 0.8], outputRange: [1, 0], extrapolate: "clamp" }), transform: [{ translateY: RNAnimated.multiply(tucked, DOCK_FIELD_ROOM) }] }]}>
    <Animated.View pointerEvents="box-none" style={[styles.space, { bottom: rest + DOCK_FIELD_GAP }, riding]} onLayout={event => room.set(event.nativeEvent.layout.width)}>
      {!sheet && <Animated.View pointerEvents="none" style={[styles.shade, shade]}>
        <LinearGradient colors={["transparent", colors.base]} style={styles.shadeEdge} />
        <View style={styles.shadeBody} />
      </Animated.View>}
      {picking && <Pressable accessibilityRole="button" accessibilityLabel={`Close ${picker?.label.toLowerCase()}`} onPress={() => setPicking(false)} style={StyleSheet.absoluteFill} />}
      <Animated.View nativeID={TYPING_CONTROLS} style={[styles.box, box]}>
        {Platform.OS === "ios" && <BlurView pointerEvents="none" tint="dark" intensity={55} style={StyleSheet.absoluteFill} />}
        <Icon name="search" size={ICON} color={focused || value ? colors.text : colors.secondary} />
        {pill && <Animated.Text pointerEvents="none" numberOfLines={1} onLayout={event => label.set(Math.ceil(event.nativeEvent.layout.width))} style={[styles.name, name]}>{pill}</Animated.Text>}
        <Animated.View pointerEvents={open ? "auto" : "none"} style={[styles.field, picker && styles.fieldBesidePicker, field]}>
          <TextInput ref={input} value={value} onChangeText={onChangeText} placeholder={placeholder} accessibilityLabel={accessibilityLabel}
            accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"}
            placeholderTextColor={colors.secondary} selectionColor={colors.accent} keyboardAppearance="dark"
            autoCorrect={false} autoCapitalize="none" returnKeyType="search"
            onFocus={() => { haptic.tick(); ride(); setFocused(true); }} onBlur={() => { setFocused(false); onBlur?.(); }} style={styles.input} />
          {closable && <Animated.View entering={FadeIn.duration(120)} exiting={FadeOut.duration(120)}>
            <Touchable accessibilityRole="button" accessibilityLabel={value ? `Clear ${pill?.toLowerCase() ?? "search"}` : `Close ${pill?.toLowerCase()}`} haptic={null} scale={0.8} onPress={clear} style={styles.clear}>
              <Icon name="close" size={10} color={colors.base} />
            </Touchable>
          </Animated.View>}
        </Animated.View>
        {!open && <Touchable accessibilityRole="button" accessibilityLabel={accessibilityLabel} haptic={null} scale={0.95} onPress={() => input.current?.focus()} style={StyleSheet.absoluteFill}><View /></Touchable>}
        {picker && chosen && <>
          {/* Over the field rather than turning its touches off, which would put the keyboard away. */}
          {picking && <Pressable accessible={false} onPress={() => setPicking(false)} style={StyleSheet.absoluteFill} />}
          <Animated.Text pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no" numberOfLines={1} style={[styles.picked, { right: HEIGHT * (1 + count) }, picked]}>{chosen.label}</Animated.Text>
          <Animated.View style={[styles.marks, marks]}>
            <View pointerEvents={picking ? "auto" : "none"} accessibilityElementsHidden={!picking} importantForAccessibility={picking ? "auto" : "no-hide-descendants"} style={styles.others}>
              {others.map(option => <Touchable key={option.value} accessibilityRole="button" accessibilityLabel={option.label} haptic="select" scale={0.85}
                onPress={() => { setPicking(false); picker.onChange(option.value); }} style={styles.mark}><Icon name={option.icon} size={markSize(option.icon)} color={colors.secondary} /></Touchable>)}
            </View>
            <Animated.View pointerEvents="none" style={[styles.lens, picked]} />
            <Touchable accessibilityRole="button" accessibilityLabel={`${picker.label}: ${chosen.label}`} accessibilityState={{ expanded: picking }} disabled={!count} haptic="select" scale={0.85}
              onPress={() => setPicking(value => !value)} style={styles.mark}><Icon name={chosen.icon} size={markSize(chosen.icon)} /></Touchable>
          </Animated.View>
        </>}
      </Animated.View>
    </Animated.View>
    </RNAnimated.View>
  );
}

const styles = StyleSheet.create({
  // As wide as the slim player under it.
  space: { position: "absolute", left: 8, right: 8, top: 0, justifyContent: "flex-end", alignItems: "flex-end" },
  // iOS frosts what's under it; elsewhere it's solid.
  box: { flexDirection: "row", alignItems: "center", paddingHorizontal: PILL_SIDE - 1, borderRadius: radius.pill, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: fill.edge, backgroundColor: Platform.OS === "ios" ? "rgba(26, 26, 26, 0.7)" : "#1c1c1c", overflow: "hidden" },
  name: { position: "absolute", left: PILL_SIDE - 1 + ICON + ICON_GAP, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "500" },
  field: { flex: 1, flexDirection: "row", alignItems: "center", marginLeft: 10 },
  fieldBesidePicker: { marginRight: HEIGHT - PILL_SIDE },
  input: { flex: 1, height: HEIGHT, paddingVertical: 0, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  clear: { width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.muted },
  marks: { position: "absolute", right: 0, top: 0, bottom: 0, overflow: "hidden" },
  others: { position: "absolute", right: HEIGHT, top: 0, bottom: 0, flexDirection: "row" },
  mark: { width: HEIGHT, height: "100%", alignSelf: "flex-end", alignItems: "center", justifyContent: "center" },
  // Behind the chosen mark while the others show, as the tab bar's is.
  lens: { position: "absolute", right: 4, top: 4, bottom: 4, width: HEIGHT - 8, borderRadius: HEIGHT / 2, backgroundColor: glass.lens },
  picked: { position: "absolute", left: PILL_SIDE - 1 + ICON + 10, color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.body },
  // Down past the screen's end, so nothing shows through the keyboard either.
  shade: { position: "absolute", left: -8, right: -8, bottom: "-100%", height: "100%" },
  shadeEdge: { position: "absolute", left: 0, right: 0, top: -HEIGHT - FADE, height: FADE },
  shadeBody: { position: "absolute", left: 0, right: 0, top: -HEIGHT, bottom: 0, backgroundColor: colors.base },
});
