import { useSyncExternalStore } from "react";

/** How many fields the pages in front float over the slim player; see `DockBar`. */
let shown = 0;
const listeners = new Set<() => void>();
const change = (by: number) => {
  shown += by;
  for (const listener of listeners) listener();
};

/** Counts a field in until the returned function is called. */
export function holdDockBar() {
  change(1);
  return () => change(-1);
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** Whether there is one, for what makes room for it. */
export const useHasDockBar = () => useSyncExternalStore(subscribe, () => shown > 0);
