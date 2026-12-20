/**
 * When a list last moved. A finger landing on a moving list is catching it, as on iOS: that touch
 * stops the scroll and nothing else, so rows under it don't light up or lift.
 */
import { makeMutable } from "react-native-reanimated";

let lastMoved = 0;
/** How far lists have scrolled in all, so something floating over a row (its menu copy) can follow it. */
export const scrolledBy = makeMutable(0);
/** Told each time any list moves: a hold building on an item gives up, rather than staying half lit while the list scrolls. */
const watchers = new Set<() => void>();
export function onListScroll(watch: () => void) {
  watchers.add(watch);
  return () => { watchers.delete(watch); };
}
export const noteScroll = (by = 0) => {
  lastMoved = Date.now();
  if (by) scrolledBy.set(scrolledBy.get() + by);
  for (const watch of [...watchers]) watch();
};
export const listMoving = () => Date.now() - lastMoved < 100;
/**
 * When a finger last touched down, lifted or was taken by a gesture anywhere in the player. Building
 * hidden lyrics stalls both threads for a moment, so it waits until nothing has been touched for a
 * while and no list is still gliding: done mid-scrub or mid-swipe, it was a stutter under the finger.
 * shortcut: a drag a gesture took over (no more touch events) and held past QUIET_MS isn't seen; track gesture state if that shows up.
 */
let touchedAt = 0;
export const noteTouch = () => { touchedAt = Date.now(); };
const QUIET_MS = 1500;
/** Runs `work` after `wait`, or later once nothing has been touched for `quiet` ms; returns a cancel. */
export function whenQuiet(work: () => void, wait: number, quiet = QUIET_MS) {
  let timer = setTimeout(function check() {
    if (Date.now() - touchedAt > quiet && !listMoving()) work();
    else timer = setTimeout(check, 250);
  }, wait);
  return () => clearTimeout(timer);
}
