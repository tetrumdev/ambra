import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { desktopPlatform } from "../utils/windowChrome";
import "./WindowControls.css";

/** Windows' own caption buttons, drawn in the page over the full-window player, which has no title bar (useTitleBar.ts). */
export function WindowControls() {
  const shown = isTauri() && desktopPlatform() === "windows";
  const root = useRef<HTMLDivElement>(null);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!shown) return;
    let disposed = false;
    const sync = () => void getCurrentWindow().isMaximized().then(value => { if (!disposed) setMaximized(value); }).catch(() => {});
    sync();
    const listening = getCurrentWindow().onResized(sync);
    // A modal dialog makes the rest of the page inert, but a title bar's buttons always work:
    // the press lands on the dialog, so it is matched to a button by where it was.
    const pressBehindDialog = (event: MouseEvent) => {
      if (!document.querySelector("dialog:modal")) return;
      const button = [...root.current?.querySelectorAll("button") ?? []].find(candidate => {
        const box = candidate.getBoundingClientRect();
        return event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom;
      });
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      button.click();
    };
    document.addEventListener("click", pressBehindDialog, true);
    return () => {
      disposed = true;
      document.removeEventListener("click", pressBehindDialog, true);
      void listening.then(stop => stop());
    };
  }, [shown]);
  if (!shown) return null;
  const run = (action: "minimize" | "toggleMaximize" | "close") => () => void getCurrentWindow()[action]().catch(() => {});
  // Like the system's, they never take keyboard focus: Space would press them instead of pausing.
  return <div ref={root} className="windowControls" onMouseDown={event => event.preventDefault()}>
    <button type="button" tabIndex={-1} aria-label="Minimize" onClick={run("minimize")}>{"\uE921"}</button>
    <button type="button" tabIndex={-1} aria-label={maximized ? "Restore" : "Maximize"} onClick={run("toggleMaximize")}>{maximized ? "\uE923" : "\uE922"}</button>
    <button type="button" tabIndex={-1} aria-label="Close" data-close="" onClick={run("close")}>{"\uE8BB"}</button>
  </div>;
}
