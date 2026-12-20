import * as SecureStore from "expo-secure-store";
import type { Route, Tab } from "./navigation";

/**
 * Where the app was: the player open or closed, the tab, and each tab's pages. Read
 * synchronously at launch, so a relaunch opens there without first flashing the full player.
 */
export type Place = { expanded: boolean; tab: Tab; stacks: Record<Tab, Route[]> };

const key = "ambra.mobile.place.v1";
const rootKinds: Record<Tab, Route["kind"]> = { Home: "home", Search: "search", Library: "library" };

function read(): Partial<Place> {
  try {
    const saved = JSON.parse(SecureStore.getItem(key) ?? "{}") as Partial<Place>;
    const place: Partial<Place> = {};
    if (typeof saved.expanded === "boolean") place.expanded = saved.expanded;
    // Never reopen on Search: its field focuses and the keyboard covers the app at launch.
    if (saved.tab && saved.tab in rootKinds && saved.tab !== "Search") place.tab = saved.tab;
    // A stack must start at its tab's own root; anything else is from an older layout.
    const stacks = saved.stacks;
    if (stacks && (Object.keys(rootKinds) as Tab[]).every(tab => Array.isArray(stacks[tab]) && stacks[tab][0]?.kind === rootKinds[tab])) place.stacks = stacks;
    return place;
  } catch {
    return {};
  }
}

export const restoredPlace = read();
let current = restoredPlace;

export function rememberPlace(change: Partial<Place>) {
  current = { ...current, ...change };
  void SecureStore.setItemAsync(key, JSON.stringify(current)).catch(() => {});
}
