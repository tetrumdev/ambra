// The set-down ripple shared by a drop (reorder.tsx) and a row its menu sets back down (ContextMenu.tsx).
import { createContext } from "react";
import type { DerivedValue, SharedValue } from "react-native-reanimated";

/** The set-down ripple: how long it runs, and how far out (in rows) it reaches before it's gone. */
export const RIPPLE_MS = 1200;
export const RIPPLE_ROWS = 6;
/** How long a dropped row takes to fly into its slot and shrink back: quick, so a drop feels instant. */
export const LAND_MS = 200;
/** How long a set-down row's bound wash takes to come back once it has landed, as its ripple runs. */
export const WASH_RETURN_MS = 600;
/** Inputs for a bound song's connector, hidden while lifted and restored as it settles. */
export const SettleWash = createContext<{
  place: SharedValue<number>;
  hidden: DerivedValue<0 | 1>;
  from?: SharedValue<number>;
  landing?: SharedValue<number>;
  rippleAt?: SharedValue<number>;
  rowClock: SharedValue<number>;
} | null>(null);

/** How far the dropped row sinks as it's set down, the ripple's depth at its centre. */
const LAND_DIP = 0.02;

/**
 * A row's size as a drop's ripple passes, like a stone dropped in water: the dropped row sinks as
 * the card is set down (`clock` runs from the release), then rebounds and settles; each row out
 * dips a beat later and less, until it fades away.
 */
export function rippleScale(index: number, at: number, clock: number) {
  "worklet";
  const distance = Math.abs(index - at);
  if (at < 0 || distance > RIPPLE_ROWS) return 1;
  const size = LAND_DIP * Math.exp(-distance / 2.5);
  const smooth = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
  // The dropped row bottoms out as the card lands, sinking on the card's own curve; the rest follow.
  const sink = distance === 0 ? LAND_MS : 160;
  const rebound = 220 + distance * 15;
  const settle = 260 + distance * 25;
  const t = clock - (LAND_MS + distance * 45 - sink);
  if (t <= 0) return 1;
  if (t < sink) return 1 - size * (distance === 0 ? 1 - (1 - t / sink) ** 3 : smooth(t / sink));
  if (t < sink + rebound) return 1 - size + 1.35 * size * smooth((t - sink) / rebound);
  return 1 + 0.35 * size - 0.35 * size * smooth((t - sink - rebound) / settle);
}
