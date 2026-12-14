import * as SecureStore from "expo-secure-store";
import { setPreferredService, type PreferredService } from "../../desktop/src/utils/servicePreference";

export const services = ["tidal", "qobuz", "spotify"] as const;
export type Service = typeof services[number];
export type EnabledServices = Record<Service, boolean>;
const key = "ambra.mobile.services.v1";
const defaults = (): EnabledServices => ({ tidal: true, qobuz: true, spotify: true });
let enabled = defaults();
let loading: Promise<void> | null = null;
let writing: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

export function parseServicePreferences(raw: string | null): EnabledServices {
  try {
    const saved = raw ? JSON.parse(raw) : null;
    return Object.fromEntries(services.map(service => [service, typeof saved?.[service] === "boolean" ? saved[service] : true])) as EnabledServices;
  } catch { return defaults(); }
}

export const servicePreferences = () => enabled;
export function subscribeServicePreferences(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const preferredKey = "ambra.mobile.preferred-service.v1";

export function loadServicePreferences() {
  return loading ??= Promise.all([SecureStore.getItemAsync(key), SecureStore.getItemAsync(preferredKey)]).then(([saved, preferred]) => {
    if (preferred === "tidal" || preferred === "qobuz" || preferred === "spotify") setPreferredService(preferred);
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
  return !services.includes(provider as Service) || selected[provider as Service];
}
