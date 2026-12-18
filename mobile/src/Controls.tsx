import { memo, useCallback, useEffect, useRef, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Canvas, Group, Path, Skia } from "@shopify/react-native-skia";
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { playerTiming } from "./playerMotion";
import { colors, haptic as feedback, motion, springs } from "./theme";
import { PRESS_DELAY_MS } from "./Touchable";

// The desktop's controls (desktop/src/components/PlayerControls.tsx), drawn natively.
// Drawn with Skia from shared values, so the morphs run on the UI thread alone: animating an SVG
// path's `d` committed the whole React tree every frame, which stuttered and lagged behind presses.
type Point = [number, number];
// Play is split down the middle into two halves that fold into the pause bars,
// so every corner has a partner and the icon morphs instead of swapping.
const PLAY: Point[][] = [
  [
    [5, 3],
    [13.2, 7.73],
    [13.2, 16.27],
    [5, 21],
  ],
  [
    [12.8, 7.5],
    [20.6, 12],
    [20.6, 12],
    [12.8, 16.5],
  ],
];
const PAUSE: Point[][] = [
  [
    [5.5, 3],
    [9.75, 3],
    [9.75, 21],
    [5.5, 21],
  ],
  [
    [14.25, 3],
    [18.5, 3],
    [18.5, 21],
    [14.25, 21],
  ],
];

function morph(half: number, progress: number) {
  "worklet";
  const path = Skia.PathBuilder.Make();
  PLAY[half].forEach(([x, y], index) => {
    const [toX, toY] = PAUSE[half][index];
    const px = x + (toX - x) * progress;
    const py = y + (toY - y) * progress;
    if (index) path.lineTo(px, py);
    else path.moveTo(px, py);
  });
  path.close();
  return path.build();
}

const morphTiming = { duration: 320, easing: Easing.inOut(Easing.poly(4)) };

function PlayPauseIcon({ progress, size }: { progress: SharedValue<number>; size: number }) {
  const left = useDerivedValue(() => morph(0, progress.get()));
  const right = useDerivedValue(() => morph(1, progress.get()));
  // The icon's box is 3..21 of the desktop's 24-unit grid.
  return (
    <Canvas pointerEvents="none" style={{ width: size, height: size }}>
      <Group transform={[{ scale: size / 18 }, { translateX: -3 }, { translateY: -3 }]}>
        <Path path={left} color={colors.text} />
        <Path path={right} color={colors.text} />
      </Group>
    </Canvas>
  );
}

// Three triangles roll through two visible positions: the one behind grows in as the
// front one shrinks away. Each skip restarts the roll.
const STEP = 191.25;
function triangle(left: number, scale: number) {
  "worklet";
  const centerX = left + 119.375;
  const x = (value: number) => centerX + (value - centerX) * scale;
  const y = (value: number) => 138 + (value - 138) * scale;
  const path = Skia.PathBuilder.Make();
  path.moveTo(x(left), y(0));
  path.lineTo(x(left + 238.75), y(138));
  path.lineTo(x(left), y(276));
  path.close();
  return path.build();
}

function SkipIcon({
  backwards = false,
  roll,
  width,
}: {
  backwards?: boolean;
  roll: SharedValue<number>;
  width: number;
}) {
  // At rest (roll 1) the shapes match the starting arrangement, so the next roll begins without a jump.
  const entering = useDerivedValue(() => {
    const t = roll.get() % 1;
    return triangle(-STEP + STEP * t, t);
  });
  const enteringOpacity = useDerivedValue(() => roll.get() % 1);
  const middle = useDerivedValue(() => triangle(STEP * (roll.get() % 1), 1));
  const leaving = useDerivedValue(() => {
    const t = roll.get() % 1;
    return triangle(STEP + STEP * t, 1 - t);
  });
  const leavingOpacity = useDerivedValue(() => 1 - (roll.get() % 1));
  const scale = width / 430;
  return (
    <Canvas pointerEvents="none" style={{ width, height: (width * 276) / 430 }}>
      <Group transform={backwards ? [{ scale }, { translateX: 430 }, { translateY: 276 }, { rotate: Math.PI }] : [{ scale }]}>
        <Path path={entering} opacity={enteringOpacity} color={colors.text} />
        <Path path={middle} color={colors.text} />
        <Path path={leaving} opacity={leavingOpacity} color={colors.text} />
      </Group>
    </Canvas>
  );
}

/** Restarts a skip icon's roll, straight from the press rather than after React has re-rendered. */
function rollOn(roll: SharedValue<number>) {
  roll.set(0);
  roll.set(withTiming(1, playerTiming));
}

const press = { duration: motion.press.duration, easing: Easing.bezier(...motion.press.curve) };

function ControlButton({
  label,
  onPress,
  haptic,
  disabled,
  children,
  compact = false,
}: {
  label: string;
  onPress: () => void;
  haptic: keyof typeof feedback;
  disabled: boolean;
  children: ReactNode;
  compact?: boolean;
}) {
  const down = useSharedValue(0);
  const icon = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - 0.18 * down.value }],
  }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={8}
      // As a track row: a touch that turns into a scroll or a swipe meanwhile neither sinks nor buzzes.
      unstable_pressDelay={PRESS_DELAY_MS}
      onPressIn={() => down.set(withTiming(1, press))}
      onPressOut={() => down.set(withSpring(0, springs.release))}
      onPress={() => {
        // First, so the press is felt at once however long what it starts takes.
        feedback[haptic]();
        onPress();
      }}
      style={[styles.button, compact && styles.compact, disabled && styles.disabled]}
    >
      <Animated.View style={icon}>{children}</Animated.View>
    </Pressable>
  );
}

/** The open player's play button, also the mini-player's: the same morph, press and haptic. */
export const PlayPauseButton = memo(function PlayPauseButton({ playing, disabled, size, onToggle }: { playing: boolean; disabled: boolean; size: number; onToggle: () => void }) {
  const progress = useSharedValue(playing ? 1 : 0);
  const shown = useRef(playing);
  const morphTo = useCallback((to: boolean) => {
    if (shown.current === to) return;
    shown.current = to;
    progress.set(withTiming(to ? 1 : 0, morphTiming));
  }, [progress]);
  // A press morphs at once; the state it leads to (or a change from elsewhere) follows here.
  useEffect(() => morphTo(playing), [playing, morphTo]);
  return (
    <ControlButton label={playing ? "Pause" : "Play"} disabled={disabled} haptic="firm" onPress={() => { morphTo(!playing); onToggle(); }} compact={size < 30}>
      <PlayPauseIcon progress={progress} size={size} />
    </ControlButton>
  );
});

// Memoized: the player re-renders with every session update, and each button's icon is its own Skia canvas.
export const Controls = memo(function Controls({
  playing,
  disabled,
  canGoBack,
  canSkip,
  onPrevious,
  onToggle,
  onNext,
}: {
  playing: boolean;
  disabled: boolean;
  /** As desktop's: back and next grey out with nothing behind or ahead in the queue. */
  canGoBack: boolean;
  canSkip: boolean;
  onPrevious: () => void;
  onToggle: () => void;
  onNext: () => void;
}) {
  const previous = useSharedValue(1);
  const next = useSharedValue(1);
  return (
    <View style={styles.row}>
      <ControlButton
        label="Previous"
        disabled={disabled || !canGoBack}
        haptic="tap"
        onPress={() => {
          rollOn(previous);
          onPrevious();
        }}
      >
        <SkipIcon backwards roll={previous} width={38} />
      </ControlButton>
      <PlayPauseButton playing={playing} disabled={disabled} size={36} onToggle={onToggle} />
      <ControlButton
        label="Next"
        disabled={disabled || !canSkip}
        haptic="tap"
        onPress={() => {
          rollOn(next);
          onNext();
        }}
      >
        <SkipIcon roll={next} width={38} />
      </ControlButton>
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 36,
  },
  button: {
    width: 50,
    height: 50,
    alignItems: "center",
    justifyContent: "center",
  },
  compact: { width: 44, height: 44 },
  disabled: { opacity: 0.35 },
});
