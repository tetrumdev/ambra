import * as SplashScreen from "expo-splash-screen";
import { useEffect, useRef, useState } from "react";
import { Image, Platform, StyleSheet } from "react-native";
import Animated, { Easing, ReduceMotion, cancelAnimation, interpolate, useAnimatedStyle, useFrameCallback, useReducedMotion, useSharedValue, withDelay, withRepeat, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { coversLoading, openApp } from "./shell/arrival";
import { holdWork } from "./shell/arrivalOrder";
import { haptic } from "./theme";

// The phone's launch screen (app.json) stays until this one is drawn in its place.
void SplashScreen.preventAutoHideAsync().catch(() => {});

/** Least time the logo stays, so a fast start reads as one move rather than a flash. */
const MIN_SHOWN_MS = 450;
/**
 * Loaded, the app is still being built and drawn, which would drop the entrance's frames. The logo
 * leaves once both threads have kept time for CALM_MS, or after CALM_PATIENCE_MS regardless.
 */
const CALM_MS = 220;
const CALM_PATIENCE_MS = 4000;
/** How long it waits for the covers it uncovers (a first open, with none saved yet). */
const COVERS_PATIENCE_MS = 1200;
/** A frame this long, or JavaScript this long silent, is still busy. */
const LATE_FRAME_MS = 40;
const LATE_ANSWER_MS = 80;
const LEAVE_MS = 340;
/** How far into leaving the logo is drawn up, before it falls away; the tap lands there. */
const DRAWN = 0.24;
/**
 * iOS opens the app by growing its icon over the launch screen and fading it out, so a logo there
 * showed as a second one beside the icon's. Its launch screen is plain (app.json), and the logo
 * comes up here once the icon's has gone. Android's launch screen carries the logo itself.
 */
const PLAIN_LAUNCH = Platform.OS === "ios";
const APPEAR_DELAY_MS = 150;
const APPEAR_MS = 250;
/** Android's launch logo width, and both launch screens' background (app.json's `expo-splash-screen`). */
const SIZE = 160;
const GROUND = "#000000";
/** The icon's waveform cut out of iOS's drawing of its dark version, with its glass and shading. */
const logoImage = require("../assets/splash-logo.png");

/**
 * The icon opens into the app: its logo stands in the middle of a black screen,
 * breathing until `ready`. Then the logo draws up, taps, and falls away with the ground as the
 * app comes in under it (shell/arrival.tsx).
 */
export function StartupSplash({ ready }: { ready: boolean }) {
  const reduced = useReducedMotion();
  const shownAt = useRef(0);
  const [drawn, setDrawn] = useState(false);
  const [gone, setGone] = useState(false);
  const [calm, setCalm] = useState(false);
  const answered = useSharedValue(0);
  const calmFor = useSharedValue(0);
  const breath = useSharedValue(0);
  const appear = useSharedValue(PLAIN_LAUNCH ? 0 : 1);
  const leave = useSharedValue(0);
  useEffect(() => {
    // Shown even if the logo's file never says it has loaded: the launch screen mustn't stay up.
    const timer = setTimeout(() => setDrawn(true), 1000);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!drawn) return;
    shownAt.current = Date.now();
    // A frame on, once the logo is on the screen under the launch screen's.
    requestAnimationFrame(() => requestAnimationFrame(() => SplashScreen.hide()));
    appear.set(withDelay(APPEAR_DELAY_MS, withTiming(1, { duration: APPEAR_MS, easing: Easing.out(Easing.quad) })));
    if (!reduced) breath.set(withRepeat(withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.sin) }), -1, true));
  }, [drawn, reduced, breath, appear]);
  // Each frame asks JavaScript for an answer: it keeps time only while both threads are free.
  const readyAt = useRef(0);
  const answer = () => {
    const now = Date.now();
    if (now - shownAt.current < MIN_SHOWN_MS - CALM_MS || (coversLoading() && now - readyAt.current < COVERS_PATIENCE_MS)) return;
    answered.set(now);
  };
  const go = () => { holdWork(); setCalm(true); };
  const pulse = useFrameCallback(({ timeSincePreviousFrame }) => {
    const gap = timeSincePreviousFrame ?? LATE_FRAME_MS;
    calmFor.set(gap < LATE_FRAME_MS && Date.now() - answered.get() < LATE_ANSWER_MS ? calmFor.get() + gap : 0);
    if (calmFor.get() >= CALM_MS) scheduleOnRN(go);
    else scheduleOnRN(answer);
  }, false);
  useEffect(() => {
    if (!ready || !drawn || calm) return;
    readyAt.current = Date.now();
    pulse.setActive(true);
    const timer = setTimeout(() => { holdWork(); setCalm(true); }, CALM_PATIENCE_MS);
    return () => { pulse.setActive(false); clearTimeout(timer); };
  }, [ready, drawn, calm, pulse]);
  useEffect(() => {
    if (!calm) return;
    leave.set(withTiming(1, { duration: LEAVE_MS, easing: Easing.linear, reduceMotion: ReduceMotion.Never }));
    const timers = [
      setTimeout(() => { haptic.tap(); openApp(); }, LEAVE_MS * DRAWN),
      // This stays mounted with nothing to draw, and the breathing would run every frame until the app is closed.
      setTimeout(() => { cancelAnimation(breath); setGone(true); }, LEAVE_MS + 50),
    ];
    return () => timers.forEach(clearTimeout);
  }, [calm, leave, breath]);
  const ground = useAnimatedStyle(() => ({ opacity: 1 - Easing.inOut(Easing.quad)(interpolate(leave.get(), [DRAWN, 1], [0, 1], "clamp")) }));
  const mark = useAnimatedStyle(() => {
    const up = Easing.out(Easing.quad)(interpolate(leave.get(), [0, DRAWN], [0, 1], "clamp"));
    const away = Easing.in(Easing.cubic)(interpolate(leave.get(), [DRAWN, 0.9], [0, 1], "clamp"));
    return {
      opacity: appear.get() * (1 - interpolate(leave.get(), [0.5, 0.88], [0, 1], "clamp")),
      transform: [{ scale: reduced ? 1 : (1 + 0.03 * breath.get()) * (1 + 0.09 * up) * (1 - 0.72 * away) }],
    };
  });
  if (gone) return null;
  return <Animated.View pointerEvents={calm ? "none" : "auto"} style={[StyleSheet.absoluteFill, styles.center]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <Animated.View style={[StyleSheet.absoluteFill, styles.ground, ground]} />
    <Animated.View style={mark}>
      <Image source={logoImage} fadeDuration={0} onLoad={() => setDrawn(true)} style={styles.logo} />
    </Animated.View>
  </Animated.View>;
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  ground: { backgroundColor: GROUND },
  logo: { width: SIZE, height: SIZE },
});
