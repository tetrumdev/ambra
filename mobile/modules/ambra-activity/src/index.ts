import { requireNativeViewManager, requireOptionalNativeModule } from "expo-modules-core";
import { AppState, Platform, type ViewProps } from "react-native";

/**
 * Downloads as iOS shows them and keeps them going away from the app: its own background task from
 * iOS 26, a Live Activity (Dynamic Island, Lock Screen) before that; absent in Expo Go and on Android.
 */
const native = requireOptionalNativeModule<{
  show(done: number, total: number, progress: number): Promise<void>;
  finish(total: number): Promise<void>;
  end(): Promise<void>;
  addListener(event: "onExpire", listener: (event: { resumes: boolean }) => void): { remove(): void };
}>("AmbraActivity");

/** `progress` is how much of the song after the `done` ones has arrived (0 to 1). */
export const showDownloadActivity = (done: number, total: number, progress: number) => native?.show(done, total, progress).catch(() => {});
/** Everything is saved: says so for a moment. */
export const finishDownloadActivity = (total: number) => native?.finish(total).catch(() => {});
/** Paused or stopped: goes at once. */
export const endDownloadActivity = () => native?.end().catch(() => {});
/** Hears iOS taking the background time back; `resumes` when downloads should go on once the app is in front again. */
export function subscribeDownloadExpiry(listener: (event: { resumes: boolean }) => void) {
  const subscription = native?.addListener("onExpire", listener);
  return () => subscription?.remove();
}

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
