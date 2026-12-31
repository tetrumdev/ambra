import { useLayoutEffect, type RefObject } from "react";
import { expressiveMotion, motion } from "../utils/motion";
import { useMenuOpening } from "./useMenuOpening";

// A menu and its submenu close together.
const closingMenus = new Set<HTMLElement>();

// Native menus draw back toward where they came from as they fade, instead of vanishing. React removes a closed menu at
// once, so as it unmounts a lifeless copy is left in its place and faded out.
// The menu's own logic never waits on the animation.
export function useFadeOutOnUnmount(ref: RefObject<HTMLElement | null>) {
  useMenuOpening(ref);
  useLayoutEffect(() => {
    const element = ref.current;
    // A newly opened menu has priority over the previous menu's exit.
    for (const ghost of closingMenus) ghost.remove();
    closingMenus.clear();
    return () => {
      // Layout cleanups run before React detaches the element, so it can still be copied.
      if (!element?.isConnected || !expressiveMotion()) return;
      const ghost = fadingCopy(element);
      if (!ghost) return;
      const scrolled = element.querySelector(".playlistMenuList")?.scrollTop;
      // StrictMode's rehearsal unmount leaves the element in place; only a real close fades.
      queueMicrotask(() => {
        if (element.isConnected || !expressiveMotion()) return;
        closingMenus.add(ghost);
        document.body.append(ghost);
        if (ghost.hasAttribute("popover")) ghost.showPopover?.();
        if (scrolled) ghost.querySelector(".playlistMenuList")!.scrollTop = scrolled;
        const finish = () => {
          ghost.remove();
          closingMenus.delete(ghost);
        };
        void ghost.animate([{ opacity: ghost.style.opacity, scale: 1 }, { opacity: 0, scale: 0.94 }], motion.feedback).finished.then(finish, finish);
      });
    };
  }, [ref]);
}

function fadingCopy(element: HTMLElement): HTMLElement | null {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const computed = getComputedStyle(element);
  // Keeps its id: the menus are styled by id, and the original is already gone
  // by the time the copy is added.
  const ghost = element.cloneNode(true) as HTMLElement;
  if (element.hasAttribute("popover")) {
    // A dropdown can close inside a native dialog, so leave its visual copy in the top layer.
    ghost.removeAttribute("id");
    if (!ghost.showPopover) ghost.removeAttribute("popover");
  }
  ghost.setAttribute("aria-hidden", "true");
  ghost.setAttribute("data-menu-ghost", "");
  ghost.inert = true;
  // Pinned where it was on screen, with the inherited text styles it had there.
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    right: "auto",
    bottom: "auto",
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: "0",
    transform: "none",
    transformOrigin: computed.getPropertyValue("--menu-origin") || "50% 0",
    translate: "none",
    visibility: "visible",
    pointerEvents: "none",
    zIndex: "1000",
    color: computed.color,
    fontFamily: computed.fontFamily,
    fontSize: computed.fontSize,
    lineHeight: computed.lineHeight,
    opacity: computed.opacity || "1",
    // The copy only leaves; it must not replay the menu's opening.
    animation: "none",
    transition: "none",
  });
  return ghost;
}
