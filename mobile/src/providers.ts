import * as FileSystem from "expo-file-system/legacy";
import { useSyncExternalStore } from "react";
import { can, provider, providers, refreshProviders, setProviders, subscribeProviders, type ProviderCapability } from "../../desktop/src/utils/providers";
import { serverResponse } from "./client";

/**
 * The music services the server knows (`desktop/src/utils/providers.ts`), kept in a small file on this
 * phone so their names, icons and order are right at launch and away from the server.
 */
const savedFile = () => FileSystem.documentDirectory ? `${FileSystem.documentDirectory}providers.json` : null;
let asked = false;
let loading: Promise<void> | null = null;
let writing: Promise<unknown> = Promise.resolve();

export function loadProviders(): Promise<void> {
  return loading ??= (async () => {
    const file = savedFile();
    if (!file) return;
    try {
      const saved: unknown = (await FileSystem.getInfoAsync(file)).exists ? JSON.parse(await FileSystem.readAsStringAsync(file)) : null;
      // The server may have answered first; what it says is newer.
      if (!asked && Array.isArray(saved)) setProviders(saved);
    } catch { /* Unreadable: the server's next answer replaces it. */ }
    subscribeProviders(() => { writing = writing.then(() => FileSystem.writeAsStringAsync(file, JSON.stringify(providers()))).catch(() => {}); });
  })();
}

/** Asks the server again; what is known stays when it can't be reached. */
export async function refreshServerProviders() {
  await loadProviders();
  await refreshProviders(async path => {
    const response = await serverResponse(path);
    asked = true;
    return response;
  }).catch(() => {});
}

export const useProviders = () => useSyncExternalStore(subscribeProviders, providers);

/** Whether a signed-in service can do something; assumed until the accounts are known. */
export const canAny = (connected: Record<string, boolean> | null, capability: ProviderCapability) =>
  !connected || providers().some(item => connected[item.id] && can(item, capability));

/** The service other devices can be played on through. */
export const connectProviderName = () => providers().find(item => can(item, "connect"))?.name ?? "Connected device";

/** A service's logo as an image source, or null when it has none loaded. */
export function providerImage(id: string): string | null {
  const icon = provider(id)?.icon;
  const svg = icon?.match(/^data:image\/svg\+xml,(.*?)(?:#.*)?$/s)?.[1];
  // Base64, the only data address both phones' image loaders take.
  return svg ? `data:image/svg+xml;base64,${btoa(svg.replace(/%([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))))}` : null;
}
