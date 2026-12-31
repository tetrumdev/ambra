import { useLayoutEffect, type RefObject } from "react";

// Where the pointer last was: a menu pours out of the spot it was asked for.
let pointer: { x: number; y: number } | undefined;
if (typeof window !== "undefined") {
  const follow = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; };
  window.addEventListener("pointermove", follow, { capture: true, passive: true });
  window.addEventListener("pointerdown", follow, { capture: true, passive: true });
}

/**
 * Tells the opening motion (design-system/controls.css) where the menu comes from, and leaves out
 * a menu too tall for the window: its contents would show past its edges while the glass opens.
 */
export function useMenuOpening(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    // After every layout effect of this commit, so the menu is in its place, and still before it is painted.
    queueMicrotask(() => {
      const menu = ref.current;
      if (!menu?.isConnected) return;
      menu.toggleAttribute("data-scrolls", menu.scrollHeight > menu.clientHeight + 1);
      const box = { x: menu.offsetLeft, y: menu.offsetTop, width: menu.offsetWidth, height: menu.offsetHeight };
      if (!pointer || !box.width || !box.height) return;
      const within = (at: number, start: number, size: number) => Math.round(Math.max(0, Math.min(1, (at - start) / size)) * 100);
      // Up or down only from an edge: from the middle, the items would leave the glass behind.
      // A submenu's items come from its side instead, so it opens level with the item it belongs to.
      const y = menu.matches(".menuFlyout") ? within(pointer.y, box.y, box.height)
        : menu.matches("[data-above], .devAudioControls") ? 100 : 0;
      menu.style.setProperty("--menu-origin", `${within(pointer.x, box.x, box.width)}% ${y}%`);
    });
  }, [ref]);
}
