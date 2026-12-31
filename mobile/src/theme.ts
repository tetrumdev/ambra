import * as Haptics from "expo-haptics";
import { Platform, StyleSheet } from "react-native";
import { interactionTiming } from "../../desktop/src/utils/interactionTiming";

/**
 * The background is true black, for OLED screens. Everything on it is a shade up: layers step up
 * a breath at a time, and edges come from hairlines rather than gray fills. Ink is off-white,
 * never pure white, as desktop's --ink.
 */
export const PRESSED_ALPHA = 0.08;
export const colors = {
  base: "#000000",
  pure: "#000000",
  raised: "#121212",
  field: "#141414",
  selected: "#232323",
  line: "#262626",
  control: "#4a4a4a",
  text: "#ebebeb",
  secondary: "#b3b3b3",
  muted: "#9a999a",
  faint: "#7a7a7a",
  /** What stands out: plain ink for now, with no colour of its own (desktop's is amber). */
  accent: "#ebebeb",
  accentInk: "#000000",
  menu: "rgba(12, 12, 12, 0.9)",
  scrim: "rgba(0, 0, 0, 0.75)",
  destructive: "#5e1a1a",
  error: "#ffb4b4",
};

export const fonts = { sans: "Stack Sans Text", serif: "Source Serif 4" };
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, section: 32 };
export const radius = { xs: 4, sm: 8, field: 10, md: 12, lg: 16, sheet: 28, pill: 999 };
/** One type scale: every size on screen is one of these. */
export const textSize = { micro: 11, caption: 12, detail: 13, small: 14, row: 15, body: 16, title: 17, heading: 20, display: 28, page: 38 };
/**
 * Translucent ink over a surface, for fills and lines that take on what's under them: cards in
 * a sheet, pressed rows, separators.
 */
export const fill = {
  faint: "rgba(255, 255, 255, 0.04)",
  card: "rgba(255, 255, 255, 0.07)",
  pressed: "rgba(255, 255, 255, 0.12)",
  hairline: "rgba(255, 255, 255, 0.09)",
  edge: "rgba(255, 255, 255, 0.14)",
  strong: "rgba(255, 255, 255, 0.2)",
};
/**
 * What every button, tile and card is made of: a tone above what it sits on, with a hairline
 * edge catching the light along the top. Never an outline, and never solid white.
 */
export const raised = { backgroundColor: fill.card, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge };
/** The one that matters most in its place: the main action, or the choice that is on. */
export const raisedStrong = { ...raised, backgroundColor: fill.strong, borderTopColor: "rgba(255, 255, 255, 0.26)" };
export const sizes = { touch: 44, field: 48, icon: 20, menuIcon: 18 };
export const disabledOpacity = 0.5;
export const motion = {
  ...interactionTiming,
  sheetIn: { damping: 32, stiffness: 340, mass: 1, overshootClamping: true },
  sheetSettle: { damping: 22, stiffness: 300, mass: 0.8 },
  /** A sheet falling away: brisk, and it keeps a flick's speed. */
  sheetOut: { damping: 40, stiffness: 420, mass: 1, overshootClamping: true },
  /** A sheet let go of without a flick (tapped off, or Back): unhurried, so what it set down is seen going home. */
  sheetAway: { damping: 30, stiffness: 160, mass: 1, overshootClamping: true },
};

/**
 * Springs for things under a finger. Velocity carries over from the gesture, so a flick keeps
 * its momentum and a slow release settles gently. All are close to critically damped: things
 * flow to rest like a fluid rather than wobbling like a spring.
 */
export const springs = {
  /** Tabs, pages and rows coming to rest. */
  settle: { damping: 36, stiffness: 320, mass: 1 },
  /** Small things moving into place: lenses, toggles, icons. */
  snappy: { damping: 32, stiffness: 420, mass: 0.7 },
  /** Things that grow: an armed swipe action, a toggle filling. The faintest overshoot. */
  bouncy: { damping: 26, stiffness: 340, mass: 0.7 },
  /** Released drags and presses returning to rest. */
  release: { damping: 30, stiffness: 360, mass: 0.7 },
  /** Something picked up: it rises off the page with the faintest give. */
  lift: { damping: 22, stiffness: 380, mass: 0.8 },
  /** Something dropped into a slot: it lands without bouncing back out. */
  land: { damping: 30, stiffness: 300, mass: 0.9 },
  /** The player opening and closing, and its views changing. */
  player: { damping: 34, stiffness: 300, mass: 1, overshootClamping: true },
};

/** Past an end, a drag gives less and less: the further you pull, the harder it resists. */
export function rubberBand(distance: number, dimension: number, resistance = 0.55) {
  "worklet";
  const sign = distance < 0 ? -1 : 1;
  const magnitude = Math.abs(distance);
  return sign * (1 - 1 / (magnitude * resistance / Math.max(1, dimension) + 1)) * dimension;
}

/**
 * Desktop's frosted glass, kept nearly black for OLED: blur gives depth, a hairline the edge.
 * (Only the feel of Apple's Liquid Glass is borrowed, through motion, not its material.)
 */
export const glass = {
  panel: "rgba(10, 10, 10, 0.78)",
  dock: "rgba(10, 10, 10, 0.62)",
  /**
   * A sheet's material. Blur shows through `sheet` on iOS; Android uses `solid`, opaque and a
   * shade lifted from the page with an elevation shadow, so it still reads as a layer above it.
   */
  sheet: "rgba(16, 16, 16, 0.72)",
  solid: "#141414",
  /** The pill behind the chosen tab, segment or option. */
  lens: "rgba(255, 255, 255, 0.11)",
  border: "rgba(255, 255, 255, 0.08)",
};

const ignore = () => {};
const twice = (tap: () => void) => () => { tap(); setTimeout(tap, 80); };
const android = (type: Haptics.AndroidHaptics) => () => void Haptics.performAndroidHapticsAsync(type).catch(ignore);
/**
 * One vocabulary of touch feedback for the whole app. Android plays its own system effects
 * (crisp, and they follow the user's settings) instead of driving the vibration motor, which
 * buzzes.
 */
export const haptic = Platform.OS === "android" ? {
  tick: android(Haptics.AndroidHaptics.Clock_Tick),
  soft: android(Haptics.AndroidHaptics.Gesture_Start),
  select: android(Haptics.AndroidHaptics.Clock_Tick),
  tap: android(Haptics.AndroidHaptics.Virtual_Key),
  firm: android(Haptics.AndroidHaptics.Context_Click),
  hold: android(Haptics.AndroidHaptics.Long_Press),
  drag: android(Haptics.AndroidHaptics.Drag_Start),
  success: android(Haptics.AndroidHaptics.Confirm),
  warning: android(Haptics.AndroidHaptics.Reject),
  error: android(Haptics.AndroidHaptics.Reject),
  remove: twice(android(Haptics.AndroidHaptics.Context_Click)),
  settle: android(Haptics.AndroidHaptics.Gesture_End),
} : {
  /** A detent: crossing a tab, a row slot, a threshold you can still go back from. */
  tick: () => void Haptics.selectionAsync().catch(ignore),
  /** Something lifting off under the finger (a held row, a squeezed card). */
  soft: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft).catch(ignore),
  /** Picking something from a list or menu. */
  select: () => void Haptics.selectionAsync().catch(ignore),
  /** An ordinary button. */
  tap: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(ignore),
  /** A button that changes playback. */
  firm: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(ignore),
  /** A hold that opened something, or a drag crossing its point of no return. */
  hold: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Rigid).catch(ignore),
  /** A held thing tearing loose to be carried. */
  drag: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft).catch(ignore),
  success: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(ignore),
  warning: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(ignore),
  error: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(ignore),
  /** Deleting something: two quick taps, so it never feels like an ordinary action. */
  remove: twice(() => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(ignore)),
  /** Something set down in place: as soft as it was picked up. */
  settle: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft).catch(ignore),
};
