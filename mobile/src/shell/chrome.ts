import { createContext, useContext, useState, type ReactNode } from "react";
import { makeMutable, withSpring } from "react-native-reanimated";
import { springs } from "../theme";

/**
 * How many sheets cover the app. The app behind them recedes a little with each one, like a
 * card pushed back, so it stays clear what a swipe down on the sheet will return to.
 */
export const sheetDepth = makeMutable(0);
let depth = 0;
/** `depth`, readable from a sheet's drag on the UI thread. */
const covered = makeMutable(0);

/** Call when a sheet starts opening; returns the call for when it has closed. */
export function coverWithSheet() {
  depth += 1;
  covered.set(depth);
  sheetDepth.set(withSpring(depth, springs.settle));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    depth = Math.max(0, depth - 1);
    covered.set(depth);
    sheetDepth.set(withSpring(depth, springs.settle));
  };
}

/** A sheet being dragged away gives back the app behind it as it goes (0 to 1). */
export function previewUncover(progress: number) {
  "worklet";
  sheetDepth.set(Math.max(0, covered.get() - Math.min(1, Math.max(0, progress))));
}

/** 1 once a menu's lifted copy is to go at once: its row was torn away to be carried, or the page under it is moving off. */
export const handedOff = makeMutable(0);

/**
 * Whether the surface around a list (a page sliding in, a sheet rising) has come to rest. Lists
 * render only a screenful while it moves, so the motion never waits on rows being built, then
 * fill far ahead once it stops so a fast scroll never outruns them. It latches: once at rest,
 * a list stays filled.
 */
export const SettledContext = createContext(true);
export function useSettled() {
  const settled = useContext(SettledContext);
  const [latched, setLatched] = useState(settled);
  if (settled && !latched) setLatched(true);
  return latched;
}
/** `useSettled` for a render prop (a sheet's content), whose surface's context it reads. */
export function WhenSettled({ children }: { children: (settled: boolean) => ReactNode }) {
  return children(useSettled());
}
