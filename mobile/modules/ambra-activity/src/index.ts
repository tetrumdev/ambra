import { requireNativeViewManager, requireOptionalNativeModule } from "expo-modules-core";
import { AppState, Platform, type ViewProps } from "react-native";

/** The downloads Live Activity (Dynamic Island, Lock Screen); absent in Expo Go and on Android. */
const native = requireOptionalNativeModule<{
  show(done: number, total: number, title: string | null): Promise<void>;
  finish(total: number): Promise<void>;
}>("AmbraActivity");

export const showDownloadActivity = (done: number, total: number, title: string | null) => native?.show(done, total, title).catch(() => {});
export const finishDownloadActivity = (total: number) => native?.finish(total).catch(() => {});

/** The system volume (0 to 1), which the phone's buttons also set; absent in Expo Go and on Android. */
const volume = requireOptionalNativeModule<{
  get(): number;
  set(volume: number): Promise<void>;
  showSlider?(shown: boolean): Promise<void>;
  addListener(event: "onChange", listener: (event: { volume: number }) => void): { remove(): void };
}>("AmbraVolume");
export const systemVolume = volume ? () => volume.get() : undefined;
export const setSystemVolume = volume ? (level: number) => { void volume.set(level).catch(() => {}); } : undefined;
/** Hears the system volume (0 to 1) as it moves, by the buttons or otherwise; a no-op where there's none. */
export function subscribeSystemVolume(listener: (volume: number) => void) {
  const subscription = volume?.addListener("onChange", event => listener(event.volume));
  return () => subscription?.remove();
}

/** While the app's own slider for this phone is on screen, iOS doesn't also show its volume overlay. */
export function hideSystemVolumeOverlay() {
  void volume?.showSlider?.(true).catch(() => {});
  return () => { void volume?.showSlider?.(false).catch(() => {}); };
}

/**
 * A synced group's exact start (AVPlayer's preroll and host-clock start), for an expo-audio
 * player; absent in Expo Go and on Android, where the group falls back to play() and seeks.
 */
export const playerSync = requireOptionalNativeModule<{
  /** Seeks exactly to `position` and prepares to play there, paused. */
  prepare(player: object, position: number): Promise<void>;
  /** Song position `position` is heard at `atHostMs` on the host clock, playing at `rate`; later and further on if getting there takes longer. */
  startAt(player: object, position: number, atHostMs: number, rate: number): Promise<{ lateMs: number; prepareMs: number; startsInMs: number; outputLatencyMs: number }>;
  /** Now on the host clock (ms), which `startAt` is timed on. */
  hostTimeMs(): number;
}>("AmbraSync");

/**
 * Blurs its children by `radius` points on iOS; null in Expo Go, on Android (which draws the
 * `filter` style itself), and in builds made before this view existed.
 */
export const BlurView = Platform.OS === "ios" && requireOptionalNativeModule("AmbraBlur")
  ? requireNativeViewManager<ViewProps & { radius: number }>("AmbraBlur")
  : null;

/**
 * iOS's AirPlay and Bluetooth output picker as a button; null in Expo Go, on Android, and in
 * builds made before this view existed.
 */
const routePicker = Platform.OS === "ios" ? requireOptionalNativeModule<{
  outputName?(): string | null;
  addListener(event: "onRouteChange", listener: () => void): { remove(): void };
}>("AmbraRoutePicker") : null;
export const RoutePicker = routePicker
  ? requireNativeViewManager<ViewProps & { tint?: string; activeTint?: string }>("AmbraRoutePicker")
  : null;

export const systemOutputName = () => routePicker?.outputName?.()?.trim() || null;
export function subscribeSystemOutput(listener: () => void) {
  if (!routePicker?.outputName) return () => {};
  const route = routePicker.addListener("onRouteChange", listener);
  const app = AppState.addEventListener("change", state => { if (state === "active") listener(); });
  return () => { route.remove(); app.remove(); };
}
