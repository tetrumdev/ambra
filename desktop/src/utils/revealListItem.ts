/** Keys that move nothing on the page, so pressing them leaves what was found highlighted. */
const QUIET_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Escape", "Enter", "Tab"]);

/** Calls back when the listener scrolls, clicks or presses a key, which ends a highlight. Returns the way to stop listening. */
export function onPageInput(act: (event: Event) => void) {
  const handle = (event: Event) => {
    if (event instanceof KeyboardEvent && QUIET_KEYS.has(event.key)) return;
    act(event);
  };
  const events = ["pointerdown", "wheel", "keydown", "touchmove"] as const;
  for (const event of events) window.addEventListener(event, handle, { capture: true, passive: true });
  return () => { for (const event of events) window.removeEventListener(event, handle, { capture: true }); };
}

/** The element itself when it scrolls, as a song list's own view does, or its nearest ancestor that does. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === "auto" || overflowY === "scroll") && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return null;
}

/** Puts the element mid-view in the page that scrolls it. scrollIntoView would also shift the fixed shell around the page. */
export function centerInPage(element: HTMLElement) {
  const scroller = scrollParent(element);
  if (!scroller) return;
  const item = element.getBoundingClientRect();
  scroller.scrollTop += item.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - item.height) / 2;
}

/**
 * Scrolls a list of equal-height rows so the item at `index` sits mid-view, even when a
 * virtualized list hasn't rendered it yet. `firstIndex` is the index of the first rendered row.
 */
export function revealListItem(list: HTMLElement, index: number, firstIndex: number) {
  const rows = list.querySelectorAll<HTMLElement>(":scope > [data-virtual-item]");
  const first = rows[0];
  const scroller = scrollParent(list);
  if (!first || !scroller) return;
  const firstTop = first.getBoundingClientRect().top;
  const step = rows[1] ? rows[1].getBoundingClientRect().top - firstTop : first.offsetHeight;
  const top = firstTop + (index - firstIndex) * step;
  const view = scroller.getBoundingClientRect();
  scroller.scrollTop += top - view.top - (scroller.clientHeight - step) / 2;
}
