import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import "./TrackMenus.css";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GlobalTrackId } from "../types/music";
import { sizeTrackMenu, trackPlaybackActions, type TrackPlaybackActions } from "../utils/trackMenu";
import { TrackMenuBackdrop } from "./TrackMenuBackdrop";
import { moveMenuFocus } from "../design-system/menuNavigation";

type TrackPlaybackMenuProps = TrackPlaybackActions & {
  onClose: () => void;
  xPos: number;
  yPos: number;
  trackId: GlobalTrackId | null;
  openedWithKeyboard?: boolean;
};

export function TrackPlaybackMenu({
  onClose,
  xPos,
  yPos,
  trackId,
  openedWithKeyboard = false,
  ...playback
}: TrackPlaybackMenuProps) {
  const connected = useServiceAvailability();
  const menu = useRef<HTMLDivElement>(null);
  const [keyboardNavigation, setKeyboardNavigation] = useState(openedWithKeyboard);
  useFadeOutOnUnmount(menu);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Pointer opens need focus for keyboard handling, but must not select an action.
    const target = openedWithKeyboard ? menu.current?.querySelector<HTMLButtonElement>("button") : menu.current;
    target?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const reposition = () => {
      const bounds = sizeTrackMenu(element);
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      const left = xPos + width > bounds.right;
      const up = yPos + height > bounds.bottom;
      element.style.left = Math.max(bounds.left, Math.min(left ? xPos - width : xPos, bounds.right - width)) + "px";
      element.style.top = Math.max(4, Math.min(up ? yPos - height : yPos, bounds.bottom - height)) + "px";
      element.style.transformOrigin = (left ? "right" : "left") + (up ? " bottom" : " top");
    };
    reposition();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reposition) : null;
    observer?.observe(element);
    window.addEventListener("resize", reposition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [xPos, yPos]);
  if (trackId && !isTrackAvailable(trackId, connected)) return null;
  return (
    <TrackMenuBackdrop song={Boolean(trackId)} onClose={onClose}>
      <div
        ref={menu}
        id="trackPlaybackMenu" className="uiMenu uiMenuPopup" data-instant={openedWithKeyboard || undefined}
        role="menu"
        tabIndex={-1}
        data-navigation={keyboardNavigation ? "keyboard" : "pointer"}
        aria-label="Track playback"
        onPointerMove={(event) => {
          setKeyboardNavigation(false);
          // Pointer movement takes over from the last keyboard selection.
          const item = (event.target as HTMLElement).closest<HTMLButtonElement>('button[role="menuitem"]');
          item?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "Tab") {
            event.preventDefault();
            onClose();
            return;
          }
          if (moveMenuFocus(event)) setKeyboardNavigation(true);
        }}
      >
        {trackPlaybackActions(trackId, playback).map(action => (
          <button key={action.id} type="button" role="menuitem" id={action.id} className="menuItem" onClick={action.onSelect}>
            <img id={action.iconId} className="menuIcon" alt="" src={action.icon} />
            {action.label}
          </button>
        ))}
      </div>
    </TrackMenuBackdrop>
  );
}
