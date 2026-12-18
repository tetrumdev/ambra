import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isTauri } from "@tauri-apps/api/core";
import "./StartupSplash.css";

/** Least time the logo stays, so a fast start still reads as a pulse rather than a flash. */
const MIN_SHOWN_MS = 1100;
/** Matches the fade in StartupSplash.css. */
const FADE_MS = 700;

let appReady = false;
/** Whether the splash can be seen: it is hidden with the window drag strips where the OS draws the title bar (App.css). */
let splashShown = false;
/** Whether the app itself is on screen yet, rather than under the splash or in a window not yet shown. */
let appShown = !isTauri();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const notify = () => { for (const listener of listeners) listener(); };
const isAppReady = () => appReady;
const canReveal = () => appReady || splashShown;

/** Whether the window may be shown: at once over the splash, else once the app's restored UI is drawn. */
export function useStartupReveal() {
  return useSyncExternalStore(subscribe, canReveal);
}

/** Until the app is on screen nothing in it needs to ease in: it would still be easing when it appears. */
export const appOnScreen = () => appShown;

/** The window has been shown; with no splash over the app, the app is on screen. */
export function noteWindowShown() {
  if (!splashShown) appShown = true;
}

/** App calls this with whether its restored UI is drawn; the splash fades into it once it is. */
export function useStartupSplashDone(ready: boolean) {
  useEffect(() => {
    if (!ready || appReady) return;
    appReady = true;
    notify();
  }, [ready]);
}

/** The window opens on the logo, which pulses until the app is ready and then fades into it. */
export function StartupSplash() {
  const ready = useSyncExternalStore(subscribe, isAppReady);
  const shownAt = useRef(performance.now());
  const [phase, setPhase] = useState<"shown" | "leaving" | "gone">("shown");
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const style = element.current && element.current.ownerDocument.defaultView?.getComputedStyle(element.current);
    if (splashShown || !style || style.display === "none") return;
    splashShown = true;
    notify();
  }, []);
  useEffect(() => {
    if (!ready) return;
    // At least a moment after the app's first render, so its startup work doesn't stall the fade.
    const wait = Math.max(150, MIN_SHOWN_MS - (performance.now() - shownAt.current));
    const leave = setTimeout(() => {
      appShown = true;
      setPhase("leaving");
    }, wait);
    const remove = setTimeout(() => setPhase("gone"), wait + FADE_MS);
    return () => { clearTimeout(leave); clearTimeout(remove); };
  }, [ready]);
  if (phase === "gone") return null;
  return <div ref={element} className="startupSplash" data-leaving={phase === "leaving" ? "" : undefined} data-window-drag-region aria-hidden="true">
    <img src="/ambraIcon.svg" alt="" draggable={false} />
  </div>;
}
