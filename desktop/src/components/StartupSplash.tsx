import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import "./StartupSplash.css";

/** Least time the logo stays, so a fast start still reads as a pulse rather than a flash. */
const MIN_SHOWN_MS = 1100;
/** Matches the fade in StartupSplash.css. */
const FADE_MS = 700;

let appReady = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const isAppReady = () => appReady;

/** App calls this with whether its restored UI is drawn; the splash fades into it once it is. */
export function useStartupSplashDone(ready: boolean) {
  useEffect(() => {
    if (!ready || appReady) return;
    appReady = true;
    for (const listener of listeners) listener();
  }, [ready]);
}

/** The window opens on the logo, which pulses until the app is ready and then fades into it. */
export function StartupSplash() {
  const ready = useSyncExternalStore(subscribe, isAppReady);
  const shownAt = useRef(performance.now());
  const [phase, setPhase] = useState<"shown" | "leaving" | "gone">("shown");
  useEffect(() => {
    if (!ready) return;
    // At least a moment after the app's first render, so its startup work doesn't stall the fade.
    const wait = Math.max(150, MIN_SHOWN_MS - (performance.now() - shownAt.current));
    const leave = setTimeout(() => setPhase("leaving"), wait);
    const remove = setTimeout(() => setPhase("gone"), wait + FADE_MS);
    return () => { clearTimeout(leave); clearTimeout(remove); };
  }, [ready]);
  if (phase === "gone") return null;
  return <div className="startupSplash" data-leaving={phase === "leaving" ? "" : undefined} data-window-drag-region aria-hidden="true">
    <img src="/ambraIcon.svg" alt="" draggable={false} />
  </div>;
}
