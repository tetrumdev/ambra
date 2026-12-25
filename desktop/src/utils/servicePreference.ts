import type { MusicProvider } from "../types/music";
import { isProviderId, providers } from "./providers";

/** The service whose copy is shown when several services have a song or album in equal quality, or "off". */
export type PreferredService = MusicProvider;

const KEY = "ambra.preferred-service.v1";
const listeners = new Set<() => void>();

/** Without localStorage (the phone, which saves its own copy) the choice is held here. */
let held: PreferredService = "off";

export function preferredService(): PreferredService {
  if (!globalThis.localStorage) return held;
  try {
    const value = globalThis.localStorage.getItem(KEY);
    return isProviderId(value) ? value : "off";
  } catch {
    return "off";
  }
}

export function setPreferredService(service: PreferredService) {
  held = service;
  try {
    if (service === "off") globalThis.localStorage?.removeItem(KEY);
    else globalThis.localStorage?.setItem(KEY, service);
  } catch {
    // Without storage the default order applies.
  }
  for (const listener of listeners) listener();
}

export function subscribePreferredService(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Higher wins between copies of equal quality: the preferred service, local files, then the services'
 * own order. The same way for songs and albums, so a song and its album always come from one service.
 */
export function serviceRank(provider: MusicProvider): number {
  const order = providers();
  if (provider === preferredService()) return order.length + 2;
  if (provider === "local") return order.length + 1;
  const index = order.findIndex(({ id }) => id === provider);
  return index < 0 ? 0 : order.length - index;
}
