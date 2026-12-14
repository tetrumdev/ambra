import type { KeyboardEvent } from "react";

/** Move through enabled menu items, leaving text fields and sliders to handle their own keys. */
export function moveMenuFocus(event: KeyboardEvent<HTMLElement>, selector = "button, summary") {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return false;
  if ((event.target as Element).closest("input, textarea, select, [contenteditable=true], [role=slider]")) return false;
  const { key } = event;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(selector)).filter(item =>
    !item.matches(":disabled, [aria-disabled=true]") &&
    !item.closest("[hidden], [inert], details:not([open]) > :not(summary)"));
  if (!items.length) return false;
  event.preventDefault();
  event.stopPropagation();
  const current = items.findIndex(item => item === document.activeElement);
  const previous = key === "ArrowUp";
  const index = key === "Home" ? 0 : key === "End" ? items.length - 1
    : current < 0 ? (previous ? items.length - 1 : 0)
    : (current + (previous ? -1 : 1) + items.length) % items.length;
  items[index].focus();
  return true;
}
