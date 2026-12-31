import { lowGraphics } from "./graphicsTier";

/** The longest a menu's opening takes (`--motion-liquid-duration`), with a little to spare. */
const OPENING_MS = 700;

/**
 * The graphics card prepares a menu's glass, shadow and fade the first time each is drawn, and
 * everything moving, the swirl above all, stands still for it: about 60 ms a time. So one menu
 * opens and closes at startup, too faint to see. It has a real menu's size, because small ones
 * are blurred differently.
 */
export async function warmMenus() {
  if (lowGraphics()) return;
  const menu = document.createElement("div");
  menu.className = "devAudioControls uiMenu uiMenuPopup";
  menu.inert = true;
  menu.setAttribute("aria-hidden", "true");
  menu.style.cssText = "left: 0; top: 0; width: 300px; height: 320px; opacity: 0.01; pointer-events: none";
  menu.innerHTML = '<div><button class="uiMenuOption" aria-checked="true"><span class="uiMenuCheck"></span>Menu</button></div>';
  // Twice: the first opening skips frames while it waits itself, and the second draws those.
  for (let opening = 0; opening < 2; opening++) {
    document.body.append(menu);
    await new Promise(resolve => setTimeout(resolve, OPENING_MS));
  }
  menu.setAttribute("data-menu-ghost", "");
  menu.style.animation = "none";
  menu.animate([{ opacity: 0.01, scale: 1 }, { opacity: 0, scale: 0.94 }], 150).onfinish = () => menu.remove();
}
