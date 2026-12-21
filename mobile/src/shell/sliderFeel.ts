import type { SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptic } from "../theme";

/**
 * How every bar you drag feels (the progress bar, volume): a soft lift as it takes the finger, a
 * detent every 5%, and a firmer bump on reaching either end. Worked out on the UI
 * thread with the drag, so the taps keep pace with the finger rather than with JavaScript.
 */
export type SliderFeel = { edge: number; detent: number };

export const SLIDER_STEP_PERCENT = 5;
const DETENTS = 100 / SLIDER_STEP_PERCENT;
const detentOf = (value: number) => {
  "worklet";
  return Math.min(DETENTS - 1, Math.max(0, Math.floor(value * DETENTS)));
};

/** The bar has taken the finger at `at` (0 to 1). */
export function feelGrab(feel: SharedValue<SliderFeel>, at: number) {
  "worklet";
  feel.set({ edge: 0, detent: detentOf(at) });
  scheduleOnRN(haptic.soft);
}

/** The finger has moved the bar to `raw` (0 to 1, past either end while pulled beyond it). */
export function feelMove(feel: SharedValue<SliderFeel>, raw: number) {
  "worklet";
  const edge = raw <= 0 ? -1 : raw >= 1 ? 1 : 0;
  const detent = detentOf(raw);
  const before = feel.get();
  if (edge !== before.edge && edge !== 0) scheduleOnRN(haptic.firm);
  else if (edge === 0 && detent !== before.detent) scheduleOnRN(haptic.tick);
  if (edge !== before.edge || detent !== before.detent) feel.set({ edge, detent });
}
