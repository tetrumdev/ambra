import { memo, useLayoutEffect, useRef, useState } from "react";
import { BlurView } from "expo-blur";
import { Platform, StyleSheet, Text, View } from "react-native";
import { GestureDetector, usePanGesture, useTapGesture, useExclusiveGestures } from "react-native-gesture-handler";
import Animated, { useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors, fill, fonts, glass, haptic, springs, textSize } from "../theme";
import { Icon, type IconName } from "../Icons";
import { TAB_BAR_HEIGHT } from "../playerGeometry";
import { morph, useFluid } from "./fluid";

/** Plain JS functions, so the UI-thread scrub can hand them back to JavaScript. */
const tickHaptic = () => haptic.tick();
const softHaptic = () => haptic.soft();
const tapHaptic = () => haptic.tap();
/** Tall enough that its ends curve like the phone's own corners, and its sides line up with the mini-player's. */
const HEIGHT = TAB_BAR_HEIGHT;
/** The one inside a sheet (the queue's), with names for icons. */
export const SLIM_TAB_BAR_HEIGHT = 48;
const INSET = 4;
/** A touch lands soft and quick, and lets go with a wobble: a drop of liquid pressed and released. */
const PRESS = { damping: 18, stiffness: 420, mass: 0.5 };
/** Past the first or last tab the finger meets a wall: the lens gives at most this far (in tabs), and only a little at a time. */
const WALL_GIVE = 0.1;
const WALL_STIFFNESS = 0.12;
/** How much of that give the pages themselves follow; the rest is the lens's alone, and the bar's growing to hold it. */
const PAGE_SHARE = 0.3;
/** Taking hold of the pages somewhere other than where they are: they glide to the finger, a little quicker than a tab switch. */
const CATCH = { damping: 34, stiffness: 520, mass: 0.6 };
const LET_GO = { damping: 16, stiffness: 260, mass: 0.6 };
/** A tab without an icon shows its name. */
const ICONS: Record<string, IconName | undefined> = { Home: "home", Library: "library", Search: "searchTab" };
const ICON_SIZE = 20;

/**
 * The tabs as icons on a bar, with a lens behind the chosen one. The lens follows the pages as
 * they're swiped and stretches toward where it's going, like a drop of liquid pulled along.
 * Drag along the bar to scrub through tabs (a tick at each); tap one to jump; tap the chosen
 * one again to go back to its first page.
 */
// Memoized: its gestures' worklets are set up again whenever it renders, and the player above it re-renders with every session update.
export const TabBar = memo(function TabBar({ labels, index, page, heading, reserve, slim = false, onSelect, onReselect }: {
  labels: readonly string[];
  index: number;
  page: SharedValue<number>;
  /** The tab the pages are heading to: the tab bar's own taps set it, and so does anything else that moves the pages. */
  heading: SharedValue<number>;
  /** Room given up at the bar's left (points), for a button beside it; the bar narrows on the UI thread as it changes. */
  reserve?: SharedValue<number>;
  /** Lower and solid, for floating over a sheet's list. */
  slim?: boolean;
  onSelect(index: number): void;
  onReselect?(): void;
}) {
  const tall = slim ? SLIM_TAB_BAR_HEIGHT : HEIGHT;
  /** The room the bar has to fill, before any `reserve`. */
  const [room, setRoom] = useState(1);
  const count = labels.length;
  const width = useDerivedValue(() => Math.max(1, room - (reserve ? reserve.get() : 0)));
  /** At rest, for what only reads it from JavaScript. */
  const segment = room / count;
  const pressed = useSharedValue(0);
  /** Where the finger is along the bar, so the bar and its lens lean toward it. */
  const touchX = useSharedValue(0);
  const latest = useRef({ index, segment, onSelect, onReselect });
  useLayoutEffect(() => { latest.current = { index, segment, onSelect, onReselect }; });

  // Taps and the scrub run on the UI thread, so the lens and pages answer at once even while JavaScript is busy.
  const where = useSharedValue({ index, segment, slot: index });
  useLayoutEffect(() => { where.set({ ...where.get(), index }); }, [where, index]);
  useAnimatedReaction(() => width.get() / count, size => { where.set({ ...where.get(), segment: size }); });
  /** How far the lens is pushed into a wall at either end, in tabs (signed); the pages follow only a share of it. */
  const pushed = useSharedValue(0);
  /** Where the pages were when the scrub took hold, and how far they've glided from there to the finger (0 to 1). */
  const caught = useSharedValue({ from: 0, aim: 0, scrubbing: false });
  const catching = useSharedValue(1);
  // The glide goes on while the finger holds still; moving only changes where it is heading.
  useAnimatedReaction(() => catching.get(), amount => {
    const { from, aim, scrubbing } = caught.get();
    if (scrubbing && amount < 1) page.set(from + (aim - from) * amount);
  });
  const select = (slot: number) => latest.current.onSelect(slot);
  const reselect = () => latest.current.onReselect?.();
  const tap = useTapGesture({
    maxDuration: 400,
    onBegin: event => { "worklet"; touchX.set(event.x); pressed.set(withSpring(1, PRESS)); },
    onActivate: event => {
      "worklet";
      const { segment: size, index: chosen } = where.get();
      const slot = Math.min(count - 1, Math.max(0, Math.floor(event.x / size)));
      if (slot === heading.get()) {
        // The tab it's already going to: once there, a second tap goes back to its first page.
        if (slot === chosen && Math.abs(page.get() - slot) < 0.01) { scheduleOnRN(tapHaptic); scheduleOnRN(reselect); }
        return;
      }
      // Any other tab, even the one it left, takes over from wherever the slide has got to.
      heading.set(slot);
      where.set({ ...where.get(), slot });
      page.set(withSpring(slot, springs.settle));
      scheduleOnRN(tickHaptic);
      scheduleOnRN(select, slot);
    },
    onFinalize: () => { "worklet"; pressed.set(withSpring(0, LET_GO)); },
  });
  const pan = usePanGesture({
    activeOffsetX: [-6, 6],
    onBegin: event => { "worklet"; touchX.set(event.x); pressed.set(withSpring(1, PRESS)); },
    onActivate: () => {
      "worklet";
      where.set({ ...where.get(), slot: heading.get() });
      // Pressed on another tab than the one showing, the pages glide over to the finger rather than jumping to it.
      caught.set({ from: page.get(), aim: page.get(), scrubbing: true });
      catching.set(0);
      catching.set(withSpring(1, CATCH));
      scheduleOnRN(softHaptic);
    },
    onUpdate: event => {
      "worklet";
      touchX.set(event.x);
      const now = where.get();
      const size = now.segment;
      const raw = event.x / size - 0.5;
      const last = count - 1;
      // Pushed past either end it resists hard: every further bit of travel gives less than the one before.
      const beyond = raw < 0 ? raw : raw > last ? raw - last : 0;
      const give = Math.sign(beyond) * WALL_GIVE * (1 - Math.exp(-Math.abs(beyond) * WALL_STIFFNESS / WALL_GIVE));
      pushed.set(give);
      const target = Math.min(last, Math.max(0, raw)) + give * PAGE_SHARE;
      const held = caught.get();
      caught.set({ ...held, aim: target });
      page.set(held.from + (target - held.from) * catching.get());
      const slot = Math.min(last, Math.max(0, Math.floor(event.x / size)));
      if (slot !== now.slot) { where.set({ ...now, slot }); scheduleOnRN(tickHaptic); }
    },
    onDeactivate: event => {
      "worklet";
      const { slot, index: current, segment: size } = where.get();
      heading.set(slot);
      caught.set({ ...caught.get(), scrubbing: false });
      pushed.set(withSpring(0, springs.release));
      page.set(withSpring(slot, { ...springs.settle, velocity: event.velocityX / size }));
      if (slot !== current) scheduleOnRN(select, slot);
    },
    onFinalize: () => { "worklet"; pressed.set(withSpring(0, LET_GO)); },
  });
  const gesture = useExclusiveGestures(pan, tap);

  // Swept between tabs, the lens leans and draws its tail in like a drop, then settles round.
  const speed = useFluid(page, segment);
  // Where the lens is, shared by the lens itself and the bar, which gives way to it.
  const geometry = useDerivedValue(() => {
    const segment = width.get() / count;
    // The lens takes the rest of what the pages don't follow of a push into a wall.
    const value = page.get() + pushed.get() * (1 - PAGE_SHARE);
    const nearest = Math.round(value);
    const between = Math.abs(value - nearest);
    // Always one tab wide: squeezed lower mid-move and swollen a little under a finger, never stretched across two tabs.
    // Under a finger it also reaches toward it, drawn out like a drop pulled by a touch.
    const touched = pressed.get();
    const pull = touched * Math.max(-1, Math.min(1, touchX.get() / segment - 0.5 - value)) * segment * 0.14;
    const squeeze = 1 - between * 0.28 - Math.abs(pull) / segment * 0.2;
    const grow = 1 + touched * 0.06;
    const height = (tall - INSET * 2) * squeeze * grow;
    return {
      width: segment - INSET * 2,
      height,
      left: value * segment + INSET + pull,
      drop: (tall - INSET * 2) * (1 - squeeze * grow) / 2,
    };
  });
  const lensStyle = useAnimatedStyle(() => {
    const { width: lensWidth, height, left, drop } = geometry.get();
    const { transform: give, ...corners } = morph(speed.get(), height, 0.6, false);
    return { width: lensWidth, height, ...corners, transform: [{ translateX: left }, { translateY: drop }, ...give] };
  });
  // The bar's body grows toward whichever side the lens is pushing, so the gap round the lens never closes.
  const bodyStyle = useAnimatedStyle(() => {
    const { width: lensWidth, left } = geometry.get();
    const whole = width.get();
    const before = Math.max(0, INSET - left);
    const after = Math.max(0, left + lensWidth - (whole - INSET));
    return { transform: [{ translateX: (after - before) / 2 }, { scaleX: (whole + before + after) / whole }] };
  });
  // The whole bar squashes under a touch and leans toward it, then wobbles back as it lets go.
  const barStyle = useAnimatedStyle(() => {
    const touched = pressed.get();
    const half = width.get() / 2;
    const lean = Math.max(-1, Math.min(1, (touchX.get() - half) / half));
    return { marginLeft: reserve ? reserve.get() : 0, transform: [{ translateX: touched * lean * 3 }, { scaleX: 1 + touched * 0.02 }, { scaleY: 1 - touched * 0.04 }] };
  });

  return (
    <View onLayout={event => setRoom(event.nativeEvent.layout.width)} style={{ height: tall }}>
    <GestureDetector gesture={gesture}>
      <Animated.View collapsable={false} accessibilityRole="tablist" style={[styles.bar, { height: tall }, barStyle]}>
        <Animated.View pointerEvents="none" style={[styles.body, { borderRadius: tall / 2 }, slim && styles.bodySolid, bodyStyle]}>
          {Platform.OS === "ios" && !slim && <BlurView pointerEvents="none" tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}
        </Animated.View>
        <Animated.View pointerEvents="none" style={[styles.lens, lensStyle]} />
        {labels.map((label, at) => <Label key={label} label={label} at={at} page={page} selected={at === index} />)}
      </Animated.View>
    </GestureDetector>
    </View>
  );
});

function Label({ label, at, page, selected }: { label: string; at: number; page: SharedValue<number>; selected: boolean }) {
  // A tint can't be animated, so the chosen colour fades in over the muted one.
  const style = useAnimatedStyle(() => ({ opacity: Math.max(0, 1 - Math.abs(page.get() - at)) }));
  const icon = ICONS[label];
  const face = (color: string) => icon ? <Icon name={icon} size={ICON_SIZE} color={color} /> : <Text numberOfLines={1} style={[styles.name, { color }]}>{label}</Text>;
  return (
    <View accessible accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected }} style={styles.slot}>
      {face(colors.muted)}
      <Animated.View style={[styles.lit, style]}>{face(colors.text)}</Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row" },
  body: { ...StyleSheet.absoluteFill, borderCurve: "continuous", backgroundColor: glass.dock, borderWidth: StyleSheet.hairlineWidth, borderColor: glass.border, borderTopColor: fill.edge, overflow: "hidden" },
  // A carried row can pass under it.
  bodySolid: { backgroundColor: "#1a1a1a" },
  name: { fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "600" },
  lens: { position: "absolute", left: 0, top: INSET, borderRadius: HEIGHT, borderCurve: "continuous", backgroundColor: glass.lens },
  slot: { flex: 1, alignItems: "center", justifyContent: "center" },
  lit: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
});
