import { expressiveMotion } from "./motion";
/**
 * Moving through the page's lists with the keyboard, the way a native list works: one item at a
 * time holds the keyboard cursor, takes focus, and stays in view; the selected-song shortcuts act
 * on it. Items are found in the page rather than registered, so every song row, search result,
 * card and "Show all" takes part without each list keeping its own cursor.
 */

import { useEffect, useRef } from "react";
import { isTypingTarget, SIDEBAR_ROOT, wasKeyHandled } from "./keyboard";
import { pointerMoved } from "./pointerMoved";
import { matchingShortcut, shortcutDefinition, shortcutIds } from "./shortcuts";

/** Everything a list cursor can rest on. */
const NAV_ITEMS = [
  ".libraryItem[data-track-id]",
  ".searchResult",
  ".searchEntity",
  ".searchShowAll",
  ".homeCardButton",
  ".libraryEntityButton",
  ".artistTextAction",
].join(", ");

// Pinned over the top of a scrolling list; a revealed item must clear them.
const STICKY_HEADERS = ".columnInfo, .playlistView .libraryHeader";

/** "select" is the cursor arriving on the item. */
export type NavAction = "play" | "queue" | "next" | "select";
/** Handles an action on an item it owns; returns a description for the feedback notice, or null when the item isn't its. */
export type NavHandler = (action: NavAction, item: HTMLElement) => string | null | undefined;

const handlers = new Set<{ current: NavHandler }>();

/** Lets a list play, queue or play next whichever of its items holds the cursor. */
export function useNavActions(handler: NavHandler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    handlers.add(ref);
    return () => { handlers.delete(ref); };
  }, []);
}

let cursorKey: string | null = null;

function itemKey(item: HTMLElement, index: number) {
  return item.dataset.trackId ?? item.dataset.glide ?? `${item.className}:${item.textContent?.slice(0, 80)}:${index}`;
}

function isShown(item: HTMLElement) {
  if (item.closest("[hidden], [inert]")) return false;
  if (item.matches(":disabled, [data-unavailable]")) return false;
  return item.getClientRects().length > 0;
}

/** The page's items in reading order: down the page, and across a row of cards. */
function navItems(root: Element) {
  const items = Array.from(root.querySelectorAll<HTMLElement>(NAV_ITEMS)).filter(isShown);
  // Rows a few pixels apart, such as cards still gliding into place, count as one line.
  const positions = new Map(items.map(item => {
    const rect = item.getBoundingClientRect();
    return [item, { top: Math.round(rect.top / 8), left: rect.left }];
  }));
  // Search orders its sections with CSS, so the page's order is where things are, not the DOM's.
  return items.sort((a, b) => {
    const first = positions.get(a)!;
    const second = positions.get(b)!;
    return first.top - second.top || first.left - second.left;
  });
}

function scrollParent(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === "auto" || overflowY === "scroll") && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return null;
}

/** Where the page stops being covered: below every header stuck at the top, gradient edge included. */
function visibleTop(scroller: HTMLElement, item: HTMLElement) {
  const bounds = scroller.getBoundingClientRect();
  let top = bounds.top;
  for (const header of scroller.querySelectorAll<HTMLElement>(STICKY_HEADERS)) {
    if (header.contains(item)) continue;
    const { position, top: offset } = getComputedStyle(header);
    if (position !== "sticky") continue;
    const rect = header.getBoundingClientRect();
    // Stuck rather than sitting in its place further down the page.
    if (rect.top <= bounds.top + (parseFloat(offset) || 0) + 1) top = Math.max(top, rect.bottom);
  }
  return top;
}

/** Scrolls an item fully into view, clear of the sticky headers above it and the player bar below. */
function reveal(item: HTMLElement) {
  item.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  const scroller = scrollParent(item);
  if (!scroller) return;
  const margin = 8;
  const clearTop = () => {
    const rect = item.getBoundingClientRect();
    const top = visibleTop(scroller, item);
    if (rect.top < top + margin) scroller.scrollBy({ top: rect.top - top - margin, behavior: "instant" });
    return rect.top < top + margin;
  };
  const bounds = scroller.getBoundingClientRect();
  const bar = document.querySelector<HTMLElement>("#bottomInfoBar");
  const bottom = Math.min(bounds.bottom, bar?.getBoundingClientRect().top ?? Infinity);
  const rect = item.getBoundingClientRect();
  if (rect.bottom > bottom - margin) scroller.scrollBy({ top: rect.bottom - bottom + margin, behavior: "instant" });
  // A playlist's header grows back as the page scrolls up, so check again once it has.
  else if (clearTop()) requestAnimationFrame(clearTop);
}

/**
 * Getting around by keyboard hides the pointer, and with it every hover effect; the keyboard's own
 * focus and cursor show instead (keyboardHover.ts). Moving the pointer brings it back.
 */
function showKeyboardCursor(shown: boolean) {
  document.documentElement.toggleAttribute("data-keyboard-nav", shown);
}

/** Hides the pointer until it next moves, as opening the full-screen player does. */
export function hidePointer() {
  showKeyboardCursor(true);
}

/**
 * Calls `act` once a key press has done something in the app: a shortcut, with no other modifiers held, that was
 * answered. Tab, Alt+Tab and keys with nothing to do here don't count.
 */
export function onShortcutUsed(act: () => void) {
  let stopped = false;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.repeat || !matchingShortcut(event, shortcutIds)) return;
    // Whatever answers the key may hear it after this, and may be what stops this, as closing the player does.
    setTimeout(() => { if (!stopped && wasKeyHandled(event)) act(); });
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    stopped = true;
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

// Shortcuts that mean the keyboard is driving. Playback and opening settings are as often pressed
// with a hand still on the mouse, so they leave the pointer where it is.
const POINTER_HIDING_SHORTCUTS = shortcutIds.filter(id => shortcutDefinition(id).category !== "Playback" && id !== "openSettings");

function placeCursor(item: HTMLElement, items: HTMLElement[]) {
  clearCursorMark();
  cursorKey = itemKey(item, items.indexOf(item));
  item.setAttribute("data-nav-cursor", "");
  // Rows aren't in the tab order; focusing one lets Enter and the arrows start from it.
  if (!item.matches("button, a, [tabindex]")) item.tabIndex = -1;
  item.focus({ preventScroll: true });
  reveal(item);
  showKeyboardCursor(true);
  // One highlight for both: the arrows move the same selection a click makes.
  for (const handler of handlers) handler.current("select", item);
}

/** The item holding the cursor on this page, if it's still there. */
export function cursorItem(root: Element | null | undefined) {
  if (!root || cursorKey === null) return null;
  const items = navItems(root);
  return items.find((item, index) => itemKey(item, index) === cursorKey) ?? null;
}

function firstVisible(items: HTMLElement[]) {
  return items.find(item => {
    const rect = item.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= window.innerHeight;
  }) ?? items[0];
}

/** Moves the cursor; false when the page has no list, so the key can do what it would anyway. */
export function moveCursor(root: Element | null | undefined, move: 1 | -1 | "first" | "last"): boolean {
  if (!root) return false;
  const items = navItems(root);
  if (!items.length) return false;
  if (move === "first" || move === "last") {
    // A long list only has the rows near the view; go to its end first, then onto the item there.
    const edge = move === "first" ? items[0] : items[items.length - 1];
    const scroller = scrollParent(edge);
    if (scroller) {
      scroller.scrollTo({ top: move === "first" ? 0 : scroller.scrollHeight, behavior: "instant" });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const settled = navItems(root);
        const target = move === "first" ? settled[0] : settled[settled.length - 1];
        if (target) placeCursor(target, settled);
      }));
    }
    placeCursor(edge, items);
    return true;
  }
  const current = cursorItem(root);
  const index = current ? items.indexOf(current) : -1;
  const target = index < 0 ? firstVisible(items) : items[Math.max(0, Math.min(items.length - 1, index + move))];
  placeCursor(target, items);
  return true;
}

/** Plays, queues or plays next the item holding the cursor; null when nothing holds it. */
export function actOnCursor(root: Element | null | undefined, action: NavAction): { item: HTMLElement; text: string | null } | null {
  const item = cursorItem(root);
  if (!item) return null;
  for (const handler of handlers) {
    const text = handler.current(action, item);
    if (text !== null && text !== undefined) return { item, text };
  }
  if (action !== "play") return { item, text: item.matches(".queueItem") ? "Already in the queue" : null };
  // Cards, albums and "Show all" do what clicking them does; a queue row plays from its button.
  const button = item.querySelector<HTMLButtonElement>(".trackPlayButton:not(:disabled)");
  (button ?? item).click();
  return { item, text: "" };
}

let clearFlash: (() => void) | undefined;

/** Briefly lights up the item an action was taken on. */
export function flashItem(item: HTMLElement) {
  clearFlash?.();
  item.setAttribute("data-nav-flash", "");
  const reset = () => {
    clearTimeout(timer);
    item.removeAttribute("data-nav-flash");
    clearFlash = undefined;
  };
  const timer = setTimeout(reset, expressiveMotion() ? 600 : 150);
  clearFlash = reset;
}

function clearCursorMark() {
  for (const previous of document.querySelectorAll("[data-nav-cursor]")) previous.removeAttribute("data-nav-cursor");
}

// Controls that Space and Enter press. Lists and open popups keep focus, as their own keys move through them.
const PRESSABLE = "button, summary, a[href], input[type='checkbox'], input[type='radio'], [role='button'], [role='checkbox'], [role='switch'], [role='radio'], [role='tab']";
const POPUP_CONTROLS = "dialog *, [role='dialog'] *, [role='menu'] *, [role='listbox'] *";

/** The pointer takes over: clicking an item moves the cursor there, without showing it. */
export function installPointerCursor() {
  let pressed: EventTarget | null = null;
  let holding = false;
  let wandered = false;
  let pointerInput = false;
  const html = document.documentElement;
  const onPointerDown = (event: PointerEvent) => {
    pressed = event.target;
    holding = event.pointerType === "mouse";
    wandered = false;
    pointerInput = true;
    showKeyboardCursor(false);
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>(NAV_ITEMS) : null;
    if (!item) return;
    clearCursorMark();
    const root = item.closest("main") ?? document.body;
    cursorKey = itemKey(item, navItems(root).indexOf(item));
    item.setAttribute("data-nav-cursor", "");
  };
  // Held hover only differs from plain hover once the pointer is over something other than the
  // pressed control, so the root attribute (which restyles the whole document) waits until then.
  const onPointerOver = (event: PointerEvent) => {
    if (holding && event.buttons && event.target !== pressed) html.toggleAttribute("data-pointer-held", true);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (pointerMoved(event)) showKeyboardCursor(false);
    if (event.buttons && event.target !== pressed) wandered = true;
  };
  // WebKit leaves `:hover` stuck on whatever a press passed over, until the pointer enters it
  // again. Turning pointer events off for a frame makes it test what's under the pointer afresh;
  // hover stays limited to the pressed control (keyboardHover.ts) until then, so none of it shows.
  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    holding = false;
    if (event.target === pressed && !wandered) {
      html.removeAttribute("data-pointer-held");
      return;
    }
    requestAnimationFrame(() => {
      html.style.pointerEvents = "none";
      requestAnimationFrame(() => {
        html.style.pointerEvents = "";
        html.removeAttribute("data-pointer-held");
      });
    });
  };
  const onPointerCancel = () => {
    holding = false;
    html.removeAttribute("data-pointer-held");
  };
  // A control the pointer pressed, or one a closing popup hands focus back to, doesn't keep it:
  // Space would light it up and Enter would press it again.
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (pointerInput && !document.documentElement.hasAttribute("data-keyboard-nav")
      && target instanceof HTMLElement && target.matches(PRESSABLE) && !target.matches(NAV_ITEMS) && !target.closest(POPUP_CONTROLS)) target.blur();
  };
  const onWindowBlur = () => {
    holding = false;
    html.removeAttribute("data-pointer-held");
    // Dragging the window by its title bar takes the page's focus too, with the pointer off the page.
    if (html.matches(":hover")) showKeyboardCursor(true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    pointerInput = false;
    // Letters typed into a field aren't shortcuts, even when they share a key with one.
    if (isTypingTarget(event.target) && !event.metaKey && !event.ctrlKey && !event.altKey) return;
    if (matchingShortcut(event, POINTER_HIDING_SHORTCUTS)) showKeyboardCursor(true);
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointermove", onPointerMove, true);
  window.addEventListener("pointerover", onPointerOver, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerCancel, true);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("focusin", onFocusIn, true);
  return () => {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
    html.removeAttribute("data-pointer-held");
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerover", onPointerOver, true);
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

// The sidebar's own stops: its pages, playlists, dropdowns and buttons, and the filter when shown.
const SIDEBAR_ITEMS = ".sidebarFilterInput, .sidebarBtn, .sidebarPlaylistGroup > summary, #createPlaylistBtn";

export function sidebarRoot(container: Element | null | undefined) {
  return container?.querySelector<HTMLElement>(SIDEBAR_ROOT) ?? null;
}

/** Moves focus to the next or previous thing in the sidebar, starting from the current page. */
export function moveSidebar(container: Element | null | undefined, step: 1 | -1) {
  const sidebar = sidebarRoot(container);
  if (!sidebar) return false;
  const items = Array.from(sidebar.querySelectorAll<HTMLElement>(SIDEBAR_ITEMS)).filter(isShown);
  if (!items.length) return false;
  const focused = items.indexOf(document.activeElement as HTMLElement);
  const current = focused >= 0 ? focused : items.findIndex(item => item.getAttribute("aria-current") === "page");
  const target = items[current < 0 ? (step > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, current + step))];
  // One place looks hovered at a time; the list keeps its position for when the keyboard returns.
  clearCursorMark();
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "nearest", behavior: "instant" });
  showKeyboardCursor(true);
  return true;
}
