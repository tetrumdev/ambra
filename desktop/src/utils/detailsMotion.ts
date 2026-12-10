import type { MouseEvent } from "react";
import { cancelMotion, expressiveMotion, motion } from "./motion";
import { reducedMotion } from "./reducedMotion";
import { lowGraphics } from "./graphicsTier";

const running = new WeakMap<HTMLDetailsElement, Animation>();

/**
 * A summary's click handler that slides its group open and closed instead of snapping.
 * Opening shows the contents at once and grows them into place; closing shrinks them
 * first and only then closes the group, so its toggle event still reports each change.
 */
export function slideDetails(event: MouseEvent<HTMLElement>) {
  const details = event.currentTarget.parentElement;
  if (!(details instanceof HTMLDetailsElement)) return;
  event.preventDefault();
  setDetailsOpen(details, !detailsWillBeOpen(details), event.detail);
}

function detailsWillBeOpen(details: HTMLDetailsElement) {
  return details.open && details.dataset.closing === undefined;
}

export function setDetailsOpen(details: HTMLDetailsElement, open: boolean, clickDetail?: number) {
  if (open === detailsWillBeOpen(details)) return;
  const body = details.querySelector<HTMLElement>(":scope > :not(summary)");
  const previous = running.get(details);
  if (!body || clickDetail === undefined || (clickDetail === 0 && !expressiveMotion()) || reducedMotion() || lowGraphics()) {
    if (previous) {
      cancelMotion(previous);
      running.delete(details);
      if (body) body.style.overflow = "";
    }
    delete details.dataset.closing;
    details.open = open;
    return;
  }
  // Turning back mid-slide picks up from the height on screen.
  const from = previous ? body.getBoundingClientRect().height : null;
  if (previous) cancelMotion(previous);
  const closing = !open;
  if (closing) details.dataset.closing = "";
  else {
    delete details.dataset.closing;
    details.open = true;
  }
  const full = body.scrollHeight;
  const start = from ?? (closing ? full : 0);
  const end = closing ? 0 : full;
  // The contents' vertical margins and padding fold with them, so nothing jumps when the group finally opens or closes.
  const style = getComputedStyle(body);
  const spacing = ["marginTop", "marginBottom", "paddingTop", "paddingBottom"] as const;
  const at = (share: number) => Object.fromEntries(spacing.map(property => [property, `${parseFloat(style[property]) * share}px`]));
  const share = (height: number) => Math.min(1, height / Math.max(1, full));
  body.style.overflow = "hidden";
  const slide = body.animate(
    [
      // The measured height includes padding, so the animated one must too.
      { boxSizing: "border-box", height: `${start}px`, opacity: share(start), ...at(share(start)) },
      { boxSizing: "border-box", height: `${end}px`, opacity: closing ? 0 : 1, ...at(closing ? 0 : 1) },
    ],
    motion.feedback,
  );
  running.set(details, slide);
  slide.onfinish = () => {
    if (running.get(details) !== slide) return;
    running.delete(details);
    body.style.overflow = "";
    if (!closing) return;
    delete details.dataset.closing;
    details.open = false;
  };
}
