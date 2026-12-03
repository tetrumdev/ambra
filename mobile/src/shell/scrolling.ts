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
