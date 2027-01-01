import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { noteWindowShown } from "../components/StartupSplash";
import { warmMenus } from "../utils/warmMenus";

/** A library still scanning on its first launch must not keep the window from appearing. */
const REVEAL_LIMIT_MS = 1500;

/** Reveal the native window after restored UI and fonts are committed. */
export function useStartupWindow(ready: boolean) {
  const shown = useRef(false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), REVEAL_LIMIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const due = ready || late;

  useEffect(() => {
    if (!due || shown.current || !isTauri()) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    void document.fonts.ready.then(() => {
      if (cancelled) return;
      // Yield after React's startup effects. Hidden WebViews can suspend animation
      // frames, so revealing the window must not depend on requestAnimationFrame.
      timer = setTimeout(async () => {
        if (cancelled) return;
        shown.current = true;
        // Until this, an updated interface counts as broken and is replaced by the built-in one.
        void invoke("interface_started").catch(() => {});
        const appWindow = getCurrentWindow();
        // A development reload or remount must not activate an existing window.
        if (await appWindow.isVisible().catch(() => false)) {
          noteWindowShown();
          return;
        }
        if (cancelled) return;
        void appWindow.show().then(() => {
          noteWindowShown();
          if (!cancelled) {
            void appWindow.setFocus().catch((error) => {
              console.error("Could not focus the main window:", error);
            });
            // Once the focus has arrived: without it menus are drawn plain (followWindowFocus).
            setTimeout(() => void warmMenus(), 1500);
          }
        }).catch((error) => {
          shown.current = false;
          console.error("Could not show the main window:", error);
        });
      }, 0);
    });

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [due]);
}
