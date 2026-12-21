import { expect, mock, test } from "bun:test";
import type { SharedValue } from "react-native-reanimated";
import type { SliderFeel } from "../src/shell/sliderFeel";

const pulses: string[] = [];
mock.module("react-native-worklets", () => ({ scheduleOnRN: (run: () => void) => run() }));
mock.module("../src/theme", () => ({ haptic: {
  soft: () => pulses.push("soft"),
  tick: () => pulses.push("tick"),
  firm: () => pulses.push("firm"),
} }));
const { feelGrab, feelMove } = await import("../src/shell/sliderFeel");

test("a slider clicks at each 5% crossing and bumps once when it reaches an end", () => {
  let state: SliderFeel = { edge: 0, detent: 0 };
  const feel = { get: () => state, set: (next: SliderFeel) => { state = next; } } as SharedValue<SliderFeel>;

  feelGrab(feel, 0.88);
  feelMove(feel, 0.899);
  expect(pulses).toEqual(["soft"]);
  feelMove(feel, 0.9);
  feelMove(feel, 0.949);
  expect(pulses).toEqual(["soft", "tick"]);
  feelMove(feel, 0.95);
  feelMove(feel, 1);
  feelMove(feel, 1.1);
  expect(pulses).toEqual(["soft", "tick", "tick", "firm"]);
  feelMove(feel, 0.99);
  feelMove(feel, 0.949);
  expect(pulses).toEqual(["soft", "tick", "tick", "firm", "tick"]);
});
