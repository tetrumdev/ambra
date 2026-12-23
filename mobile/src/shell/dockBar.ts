import { useSyncExternalStore, type ReactNode } from "react";

/** The field the page in front floats over the slim player (its filter, or Search's); see `DockBar` and `DockBarHost`. */
type Bar = { owner: number; node: ReactNode };
let bar: Bar | null = null;
const listeners = new Set<() => void>();

export function setDockBar(next: Bar | null) {
  bar = next;
  for (const listener of listeners) listener();
}
/** Takes down `owner`'s bar, unless another page's has replaced it. */
export const clearDockBar = (owner: number) => { if (bar?.owner === owner) setDockBar(null); };

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useDockBar = () => useSyncExternalStore(subscribe, () => bar);
/** Only whether there is one, for what makes room for it. */
export const useHasDockBar = () => useSyncExternalStore(subscribe, () => bar !== null);
