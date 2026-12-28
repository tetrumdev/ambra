import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";

/** The menu a target is in, or one of its submenus. */
const menuOf = (target: EventTarget | null) => target instanceof Element ? target.closest("#trackCollectionMenu, .menuFlyout") : null;

function scrolls(element: Element) {
  return element.scrollHeight > element.clientHeight && /auto|scroll/.test(getComputedStyle(element).overflowY);
}

export function TrackMenuBackdrop({ children, onClose }: {
  children: ReactNode;
  onClose: () => void;
}) {
  const backdrop = useRef<HTMLDivElement>(null);
  useEscapeToClose(true, onClose);

  // Hover stops outside the menu, where a click only closes it (keyboardHover.ts).
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-song-menu-open", true);
    return () => { document.documentElement.removeAttribute("data-song-menu-open"); };
  }, []);

  useEffect(() => {
    function handleOutside(event: MouseEvent) {
      if (!backdrop.current || event.composedPath().includes(backdrop.current) || menuOf(event.target)) return;
      // Outside, either button only closes the menu.
      if (event.button !== 0 && event.type !== "contextmenu") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type !== "pointerdown") onClose();
    }
    /** The page holds still under the menu; only a menu too long to show whole scrolls. */
    function holdScroll(event: Event) {
      const menu = menuOf(event.target);
      if (menu) for (let element = event.target as Element | null; element && menu.contains(element); element = element.parentElement)
        if (scrolls(element)) return;
      event.preventDefault();
      event.stopPropagation();
    }
    function holdPageKeys(event: KeyboardEvent) {
      if (event.key === "PageUp" || event.key === "PageDown") event.preventDefault();
    }

    document.addEventListener("pointerdown", handleOutside, true);
    document.addEventListener("click", handleOutside, true);
    document.addEventListener("contextmenu", handleOutside, true);
    document.addEventListener("wheel", holdScroll, { capture: true, passive: false });
    document.addEventListener("touchmove", holdScroll, { capture: true, passive: false });
    document.addEventListener("keydown", holdPageKeys, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("click", handleOutside, true);
      document.removeEventListener("contextmenu", handleOutside, true);
      document.removeEventListener("wheel", holdScroll, true);
      document.removeEventListener("touchmove", holdScroll, true);
      document.removeEventListener("keydown", holdPageKeys, true);
    };
  }, [onClose]);

  return <div ref={backdrop} id="trackMenuBackdrop" onClick={onClose}>{children}</div>;
}
