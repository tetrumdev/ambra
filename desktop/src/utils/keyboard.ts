type ShortcutModifier = "Alt" | "Control" | "Fn" | "Meta" | "Shift";

type KeyPress = {
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  getModifierState?: (key: ShortcutModifier) => boolean;
};

export function isUnmodifiedKey(event: KeyPress, code: string) {
  const modifierIsActive = (key: ShortcutModifier) => event.getModifierState?.(key) === true;
  return event.code === code
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
    && !event.shiftKey
    && !modifierIsActive("Alt")
    && !modifierIsActive("Control")
    && !modifierIsActive("Fn")
    && !modifierIsActive("Meta")
    && !modifierIsActive("Shift");
}

// Key presses stopped only to keep the WebView's own behavior away; Ambra's shortcuts still answer them.
const browserBlocked = new WeakSet<Event>();

/** Stops the WebView acting on a key press without hiding it from Ambra's own shortcuts. */
export function blockBrowserDefault(event: KeyboardEvent) {
  event.preventDefault();
  browserBlocked.add(event);
}

/** Whether something in the app already handled this key press. */
export function wasKeyHandled(event: KeyboardEvent) {
  return event.defaultPrevented && !browserBlocked.has(event);
}

/** Whether keys pressed here are being typed, so single-letter shortcuts must leave them alone. */
export function isTypingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.matches("input:not([type='range']):not([type='checkbox']):not([type='radio']), textarea, select"));
}

export const SIDEBAR_ROOT = "#sidebarMain, .settingsSidebar";
const TAB_STOPS = "button, summary, a[href], input, textarea, select, [contenteditable='true'], [tabindex]";
const HIDDEN_TAB_STOPS = "[hidden], [inert], dialog:not([open]), details:not([open]) > :not(summary)";
const ACTIVATABLE = "button, summary, a[href], input[type='checkbox'], input[type='radio'], [role='button']";

export function acceptsPlayPauseShortcut(event: KeyboardEvent) {
  const target = event.target;
  const activatesControl = (event.key === " " || event.key === "Enter")
    && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    && target instanceof Element && target.closest(ACTIVATABLE);
  return !activatesControl && !isTypingTarget(target);
}

export function clearTabFocus() {
  document.activeElement?.removeAttribute("data-tab-focus");
}

function clearTabFocusOnBlur(event: Event) {
  if (event.currentTarget instanceof Element) event.currentTarget.removeAttribute("data-tab-focus");
}

/**
 * Keep Tab inside the desktop app and give every platform the same stops. Menus with
 * their own Tab dismissal take the key themselves.
 */
export function moveTabFocus(event: KeyboardEvent, from: EventTarget | null = event.target) {
  if (event.key !== "Tab" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (!(from instanceof Element)) return;
  document.documentElement.setAttribute("data-keyboard-nav", "");
  if (from.closest(".dropdownMenu, .columnPickerMenu, #trackCollectionMenu[role='menu'], .menuFlyout[role='menu']")) return;

  blockBrowserDefault(event);
  const scope = from.closest(".uiMenuPopup, [role='dialog'], dialog")
    ?? document.querySelector("dialog:modal") ?? document;
  const stops = Array.from(scope.querySelectorAll<HTMLElement | SVGElement>(TAB_STOPS)).filter(control =>
    (control.tabIndex >= 0 || control.matches("summary:not([tabindex]), [contenteditable='true']:not([tabindex])"))
    && !control.matches(":disabled, [hidden], input[type='hidden']")
    && !control.closest(HIDDEN_TAB_STOPS) && control.getClientRects().length > 0
    && !["hidden", "collapse"].includes(getComputedStyle(control).visibility));
  const ordered = event.shiftKey ? stops.reverse() : stops;
  const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const next = ordered.find(control => from.compareDocumentPosition(control) & direction) ?? ordered[0];
  if (!next) return;
  if (next !== from) next.focus();
  if (document.activeElement !== next) return;
  next.setAttribute("data-tab-focus", "");
  next.addEventListener("blur", clearTabFocusOnBlur, { once: true });
  if (next !== from && isTypingTarget(next) && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement)) next.select();
}

/** The WebView's find-in-page, which Ambra's search replaces everywhere, development included. */
export function isBrowserFindShortcut(event: KeyPress) {
  return event.code === "F3" || ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === "KeyF" || event.code === "KeyG"));
}

// Shortcuts the WebView would answer with browser behavior (reload, print,
// view source, caret browsing...). A native app has none of these.
const BROWSER_MODIFIED_KEYS = new Set(["KeyR", "KeyP", "KeyU", "KeyS", "KeyO", "KeyJ"]);
const BROWSER_FUNCTION_KEYS = new Set(["F5", "F7", "BrowserRefresh"]);

export function isBrowserShortcut(event: KeyPress) {
  if (BROWSER_FUNCTION_KEYS.has(event.code)) return true;
  // Ctrl+H is browser history on Windows/Linux; Cmd+H (hide app) never reaches the page.
  if (event.ctrlKey && !event.metaKey && event.code === "KeyH") return true;
  return (event.ctrlKey || event.metaKey) && !event.altKey && BROWSER_MODIFIED_KEYS.has(event.code);
}

// Controls that use the arrow keys themselves: sliders, menus, lists and column resizing.
const ARROW_KEY_OWNERS = "input[type='range'], [role='slider'], [role='separator'], [role='menu'], [role='listbox'], [role='radiogroup'], [role='tablist'], select, .columnResizeHandle, .searchServices";

/**
 * Whether a single-key playback shortcut may act: nothing is being typed, nothing open such as a
 * menu or dialog has the keyboard, and, for arrows, the focused control has no use of its own for them.
 */
export function acceptsPlaybackShortcut(event: KeyboardEvent, arrows = false, ignoreOpenMenus = false) {
  if (wasKeyHandled(event) || isTypingTarget(event.target)) return false;
  if (!ignoreOpenMenus && document.querySelector("dialog[open], #trackMenuBackdrop, [data-click-menu-backdrop], .columnPickerMenu")) return false;
  return !arrows || !(event.target instanceof Element && event.target.closest(ARROW_KEY_OWNERS));
}
