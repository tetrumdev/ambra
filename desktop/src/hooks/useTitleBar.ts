import { useEffect, useLayoutEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { desktopPlatform } from "../utils/windowChrome";

/** The bar lies over the page, which leaves this much free at its top in both states (App.css). */
function setTitleBar(shown: boolean, light: boolean) {
  void invoke<number>("set_title_bar", { shown, light })
    .then(height => document.documentElement.style.setProperty("--native-title-bar", `${height}px`))
    .catch(error => console.error("Could not change the title bar:", error));
}

/** Windows' native title bar, in the app's theme; without it the page draws its own buttons (WindowControls.tsx). */
export function useTitleBar(shown: boolean, light: boolean) {
  const native = isTauri() && desktopPlatform() === "windows";
  const started = useRef(false);
  useLayoutEffect(() => {
    if (!native) return;
    const apply = () => setTitleBar(shown, light);
    // At startup the window is still hidden, and a hidden page may get no frames.
    if (shown || !started.current) {
      started.current = true;
      apply();
      return;
    }
    // The bar goes once the player is painted under it, so it never uncovers the library's empty strip.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(apply); });
    return () => cancelAnimationFrame(frame);
  }, [native, shown, light]);
  // A maximized window's bar is lower, and another display's scale changes it too.
  useEffect(() => {
    if (!native) return;
    const listening = getCurrentWindow().onResized(() => setTitleBar(shown, light));
    return () => void listening.then(stop => stop());
  }, [native, shown, light]);
  // Whatever replaces the app has no buttons of its own.
  useLayoutEffect(() => () => { if (native) setTitleBar(true, light); }, []);
}
