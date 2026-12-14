// Must stay first: see utils/abortSignalAny.ts.
import "./utils/installAbortSignalAny";
import "./design-system/tokens.css";
import "./design-system/fonts.css";
import "./design-system/serif.css";
import "./design-system/typography.css";
import "./design-system/base-controls.css";
import "./design-system/controls.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Root } from "./Root";
import { WAKE_PLAYER_EVENT } from "./components/PlayerStage";
import "./interaction.css";
import "./scrollbars.css";
import { installTooltips } from "./utils/tooltips";
import { blockBrowserDefault, clearTabFocus, isBrowserFindShortcut, isBrowserShortcut, isTypingTarget, moveTabFocus } from "./utils/keyboard";
import { matchingShortcut, shortcutIds } from "./utils/shortcuts";
import { mark, perfEnabled, setProcessOffset, startPerfTracing } from "./utils/perf";
import { desktopPlatform, installWindowDragRegions } from "./utils/windowChrome";
import { startDownloads } from "./utils/offlineDownloads";
import { detectGraphicsTier, followWindowFocus } from "./utils/graphicsTier";
import { loadReduceMotion, loadTheme } from "./utils/preferences";
import { setReducedMotion } from "./utils/reducedMotion";
import "./lowGraphics.css";
import "./expressiveMotion.css";
import "./design-system/light-theme.css";

mark("js-start");
startPerfTracing();
if (perfEnabled()) {
  // Anchor page-relative marks to the Rust process start for real startup numbers.
  if (isTauri()) {
    void invoke<number>("startup_elapsed_ms").then(setProcessOffset).catch(() => {});
  }
}

document.documentElement.dataset.platform = desktopPlatform();
document.documentElement.dataset.theme = loadTheme();
// Before the first render, so the startup splash already follows it.
setReducedMotion(loadReduceMotion());
// WebKit stops backdrop blur in a background window, leaving glass see-through; CSS firms it up meanwhile.
const syncWindowFocus = () => document.documentElement.toggleAttribute("data-window-inactive", !document.hasFocus());
window.addEventListener("focus", syncWindowFocus);
window.addEventListener("blur", syncWindowFocus);
syncWindowFocus();
installWindowDragRegions();

installTooltips();
startDownloads();
detectGraphicsTier();
followWindowFocus();
window.addEventListener("pointerdown", clearTabFocus, true);
window.addEventListener("pointermove", (event) => {
  if (event.movementX || event.movementY) clearTabFocus();
}, true);
window.addEventListener("keydown", (event) => {
  if (isBrowserFindShortcut(event)) blockBrowserDefault(event);
}, true);
window.addEventListener("keydown", (event) => {
  if (event.key !== "Tab" && document.activeElement?.hasAttribute("data-tab-focus")
    && (!isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey)
    && matchingShortcut(event, shortcutIds)) clearTabFocus();
  if (event.key === "Tab" && !event.altKey && !event.metaKey && !event.ctrlKey
    && document.documentElement.hasAttribute("data-bigscreen-idle")) {
    window.dispatchEvent(new Event(WAKE_PLAYER_EVENT));
  }
  moveTabFocus(event);
}, true);
// Development blocks them too; code changes still reload through Vite.
window.addEventListener("keydown", (event) => {
  if (isBrowserShortcut(event)) blockBrowserDefault(event);
}, true);

mark("first-render");
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
