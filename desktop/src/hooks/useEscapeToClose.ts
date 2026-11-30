import { useEffect, useRef } from "react";
import { isUnmodifiedKey } from "../utils/keyboard";

// Open menus, newest last: Escape closes only the top one, wherever focus is (clicking a menu's
// button can leave focus on the page, where the menu's own key handler would never hear it).
const open: { current: () => void }[] = [];

function closeTopMenu(event: KeyboardEvent) {
  if (!open.length || !isUnmodifiedKey(event, "Escape")) return;
  event.preventDefault();
  event.stopPropagation();
  open[open.length - 1].current();
}

/** Closes a menu or popup on Escape while `isOpen`, before anything else hears the key. */
export function useEscapeToClose(isOpen: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!isOpen) return;
    if (!open.length) window.addEventListener("keydown", closeTopMenu, true);
    open.push(latest);
    return () => {
      open.splice(open.indexOf(latest), 1);
      if (!open.length) window.removeEventListener("keydown", closeTopMenu, true);
    };
  }, [isOpen]);
}
