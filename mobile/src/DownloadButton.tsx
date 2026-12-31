import { memo, useEffect, useState } from "react";
import { BlurView } from "expo-blur";
import { Platform, StyleSheet } from "react-native";
import Animated, { Easing, useAnimatedProps, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { useDownloads } from "./downloads";
import { Icon } from "./Icons";
import { Touchable } from "./Touchable";
import { TAB_BAR_HEIGHT } from "./playerGeometry";
import { morph, useFluid } from "./shell/fluid";
import { colors, fill, glass, springs } from "./theme";

/** As tall as the tab bar beside it, a gap apart, so the two read as one row of glass. */
export const DOWNLOAD_BUTTON = TAB_BAR_HEIGHT;
export const DOWNLOAD_GAP = 8;
const STROKE = 2.5;
/** The ring lines the inside of the circle, a little in from its edge. */
const RING = DOWNLOAD_BUTTON / 2 - 5 - STROKE / 2;
const CIRCUMFERENCE = 2 * Math.PI * RING;
/** Finished, the full ring stays this long before the button goes. */
const HOLD_MS = 1200;
/** Each progress reading eases over the time until the next one (downloads.ts polls every 500 ms). */
const PROGRESS_MS = 500;
const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/** How far along everything this phone is downloading, or sending to the server, is (0 to 1), or null with nothing under way. */
export function useDownloadFraction() {
  const { active, jobs } = useDownloads();
  const server = jobs.filter(job => job.target === "server" && !job.finished);
  if (!active && !server.length) return null;
  const total = (active?.total ?? 0) + server.reduce((sum, job) => sum + job.total, 0);
  const done = (active ? active.done + active.progress : 0) + server.reduce((sum, job) => sum + Math.min(job.total, job.done + job.failed), 0);
  return total > 0 ? Math.min(1, done / total) : 0;
}

/**
 * Downloads under way, shown beside the tab bar: a circle of the bar's glass pops out of the
 * phone's left edge as the bar draws aside for it, a ring inside it filling as songs arrive.
 * `reserve` is the room the bar gives up. Finished, the full ring holds a moment, then the
 * circle slips back out and the bar fills the row again.
 */
export const DownloadButton = memo(function DownloadButton({ reserve, edge, onOpen }: { reserve: SharedValue<number>; edge: number; onOpen: () => void }) {
  const fraction = useDownloadFraction();
  const { paused } = useDownloads();
  const busy = fraction !== null;
  const [shown, setShown] = useState(busy);
  const [mounted, setMounted] = useState(busy);
  if (busy && !mounted) setMounted(true);
  if (busy && !shown) setShown(true);
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => setShown(false), HOLD_MS);
    return () => clearTimeout(timer);
  }, [busy]);

  const reduced = useReducedMotion();
  const appear = useSharedValue(0);
  useEffect(() => {
    const target = shown ? 1 : 0;
    reserve.set(withSpring(target * (DOWNLOAD_BUTTON + DOWNLOAD_GAP), springs.settle));
    const gone = (done?: boolean) => { "worklet"; if (done && !target) scheduleOnRN(setMounted, false); };
    if (reduced) { appear.set(withTiming(target, { duration: 160 }, gone)); return; }
    appear.set(withSpring(target, shown ? springs.bouncy : springs.release, gone));
  }, [shown, reduced, appear, reserve]);

  // Out of the edge and back into it: from fully past the phone's side to its place beside the bar.
  const x = useDerivedValue(() => -(DOWNLOAD_BUTTON + edge) * (1 - appear.get()));
  const speed = useFluid(x);
  const style = useAnimatedStyle(() => {
    const { transform: give, ...corners } = morph(speed.get(), DOWNLOAD_BUTTON, 0.8);
    return { ...corners, transform: [{ translateX: x.get() }, ...give] };
  });

  const progress = useSharedValue(fraction ?? 0);
  const shownFraction = busy ? fraction : 1;
  useEffect(() => {
    // A new run starts its ring empty rather than draining back from the last one's full ring.
    if (shownFraction < progress.get() - 0.5) progress.set(0);
    progress.set(withTiming(shownFraction, { duration: PROGRESS_MS, easing: Easing.out(Easing.quad) }));
  }, [shownFraction, progress]);
  const ringProps = useAnimatedProps(() => ({ strokeDashoffset: CIRCUMFERENCE * (1 - progress.get()) }));

  if (!mounted) return null;
  const percent = Math.round(shownFraction * 100);
  return (
    <Animated.View style={[styles.button, { left: edge, bottom: edge }, style]}>
      {Platform.OS === "ios" && <BlurView pointerEvents="none" tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}
      <Touchable accessibilityRole="button" accessibilityLabel={busy ? `${paused ? "Downloads paused" : "Downloading"}, ${percent}%` : "Downloads finished"} accessibilityHint="Shows download progress"
        haptic="tap" scale={0.88} onPress={onOpen} style={styles.press}>
        <Svg width={DOWNLOAD_BUTTON} height={DOWNLOAD_BUTTON} style={StyleSheet.absoluteFill}>
          <Circle cx={DOWNLOAD_BUTTON / 2} cy={DOWNLOAD_BUTTON / 2} r={RING} stroke={glass.lens} strokeWidth={STROKE} fill="none" />
          <AnimatedCircle cx={DOWNLOAD_BUTTON / 2} cy={DOWNLOAD_BUTTON / 2} r={RING} stroke={colors.text} strokeWidth={STROKE} fill="none" strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE} animatedProps={ringProps} rotation={-90} originX={DOWNLOAD_BUTTON / 2} originY={DOWNLOAD_BUTTON / 2} />
        </Svg>
        <Icon name={paused ? "pause" : "download"} size={paused ? 15 : 18} />
      </Touchable>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  // The tab bar's own body (shell/TabBar.tsx), as a circle.
  button: { position: "absolute", width: DOWNLOAD_BUTTON, height: DOWNLOAD_BUTTON, borderRadius: DOWNLOAD_BUTTON / 2, borderCurve: "continuous", backgroundColor: glass.dock, borderWidth: StyleSheet.hairlineWidth, borderColor: glass.border, borderTopColor: fill.edge, overflow: "hidden" },
  press: { width: DOWNLOAD_BUTTON, height: DOWNLOAD_BUTTON, alignItems: "center", justifyContent: "center" },
});
