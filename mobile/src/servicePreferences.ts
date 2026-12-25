import * as SecureStore from "expo-secure-store";
import { isProviderId } from "../../desktop/src/utils/providers";
import { setPreferredService, type PreferredService } from "../../desktop/src/utils/servicePreference";

/** A music service's ID, as the server gives it. */
export type Service = string;
/** The services switched on or off on this phone; one without an entry is on. */
export type EnabledServices = Record<Service, boolean>;
const key = "ambra.mobile.services.v1";
let enabled: EnabledServices = {};
let loading: Promise<void> | null = null;
let writing: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

export function parseServicePreferences(raw: string | null): EnabledServices {
  try {
    const saved: unknown = raw ? JSON.parse(raw) : null;
    return Object.fromEntries(Object.entries(saved ?? {}).filter(([service, value]) => isProviderId(service) && typeof value === "boolean"));
  } catch { return {}; }
}

export const servicePreferences = () => enabled;
export function subscribeServicePreferences(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const preferredKey = "ambra.mobile.preferred-service.v1";

export function loadServicePreferences() {
  return loading ??= Promise.all([SecureStore.getItemAsync(key), SecureStore.getItemAsync(preferredKey)]).then(([saved, preferred]) => {
    if (isProviderId(preferred)) setPreferredService(preferred);
    enabled = parseServicePreferences(saved);
    for (const listener of listeners) listener();
  }).catch(error => { loading = null; throw error; });
}

export function setServiceEnabled(service: Service, value: boolean): Promise<void> {
  const save = writing.catch(() => {}).then(async () => {
    await loadServicePreferences();
    const next = { ...enabled, [service]: value };
    await SecureStore.setItemAsync(key, JSON.stringify(next));
    enabled = next;
    for (const listener of listeners) listener();
  });
  writing = save;
  return save;
}

/** Desktop's preferred service for search and albums, kept on this phone. */
export async function savePreferredService(service: PreferredService) {
  setPreferredService(service);
  await (service === "off" ? SecureStore.deleteItemAsync(preferredKey) : SecureStore.setItemAsync(preferredKey, service));
}

export function serviceAllowed(provider: string, selected: EnabledServices): boolean {
  return provider === "local" || selected[provider] !== false;
}
