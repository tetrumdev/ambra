import { useSyncExternalStore } from "react";
import * as SecureStore from "expo-secure-store";

/** Whether lyrics away from the sung line are blurred, as on desktop; off for slower phones. */
const key = "ambra.mobile.lyricBlur.v1";
let enabled = true;
const listeners = new Set<() => void>();
const publish = (value: boolean) => { enabled = value; for (const listener of listeners) listener(); };

void SecureStore.getItemAsync(key).then(saved => { if (saved === "off") publish(false); }).catch(() => {});

export function useLyricBlur() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => enabled);
}

export function setLyricBlur(value: boolean) {
  publish(value);
  return SecureStore.setItemAsync(key, value ? "on" : "off");
}
