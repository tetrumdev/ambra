import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "../utils/reducedMotion";
import { spring } from "../utils/spring";

/** Quick, with a whisper of overshoot, like the lens on mobile's tab bar. */
const GLIDE = spring(0.42, 0.78, "cubic-bezier(0.2, 0.9, 0.3, 1.1)");
const TRANSITION = ["translate", "width", "height"]
  .map(property => `${property} ${GLIDE.duration}ms ${GLIDE.easing}`)
  .concat("opacity var(--motion-feedback)").join(", ");

/**
 * A lens behind a group's chosen item, as on mobile's tab bar: it glides from item to item on a
 * spring, squeezing across its path mid-glide like a drop pulled along, then settles round.
 * Put `group` on the item's container (class `uiLensGroup`) and `lens` on a `<span className="uiLens">`
 * inside it. `chosen` finds the item it rests on; with `follow`, it also goes to whichever
 * matching item the pointer or keyboard focus is on.
 */
export function useLens<Group extends HTMLElement>(chosen: string, follow?: string, existing?: RefObject<Group | null>) {
  const own = useRef<Group>(null);
  const group = existing ?? own;
  const lens = useRef<HTMLSpanElement>(null);
  const at = useRef<{ x: number; y: number } | null>(null);
  const visited = useRef<Element | null>(null);
  const watched = useRef<{ box: HTMLElement; stop: () => void } | null>(null);

  const place = () => {
    const box = group.current;
    const element = lens.current;
    if (!box || !element) return;
    const target = (visited.current && box.contains(visited.current) ? visited.current : null)
      ?? box.querySelector<HTMLElement>(chosen);
    if (!target) {
      element.dataset.hidden = "";
      return;
    }
    // Layout offsets, not on-screen boxes: a group scaling in as it opens must not shrink the lens.
    let x = 0;
    let y = 0;
    for (let node: Element | null = target; node && node !== box; node = (node as HTMLElement).offsetParent) {
      x += (node as HTMLElement).offsetLeft;
      y += (node as HTMLElement).offsetTop;
    }
    const from = at.current;
    const moving = from !== null && !reducedMotion();
    element.style.transition = moving ? TRANSITION : "none";
    element.style.width = `${(target as HTMLElement).offsetWidth}px`;
    element.style.height = `${(target as HTMLElement).offsetHeight}px`;
    element.style.translate = `${x}px ${y}px`;
    delete element.dataset.hidden;
    at.current = { x, y };
    if (!moving || (from.x === x && from.y === y)) return;
    const across = Math.abs(x - from.x) >= Math.abs(y - from.y);
    element.animate({ scale: ["1 1", across ? "1.06 0.84" : "0.84 1.06", "1 1"], offset: [0, 0.35, 1] },
      { duration: GLIDE.duration * 0.8, easing: "ease-in-out" });
  };
  const latest = useRef(place);

  // Every render: the chosen item may have changed or moved, or the group itself come or gone.
  useLayoutEffect(() => {
    latest.current = place;
    const box = group.current;
    if (watched.current?.box !== box) {
      watched.current?.stop();
      watched.current = box ? { box, stop: watch(box, follow, visited, () => latest.current()) } : null;
      at.current = null;
      visited.current = null;
    }
    latest.current();
  });
  useLayoutEffect(() => () => { watched.current?.stop(); watched.current = null; }, []);

  return { group, lens };
}

function watch(box: HTMLElement, follow: string | undefined, visited: RefObject<Element | null>, place: () => void) {
  // A group that reflows (a wrap, a font loading in, a section opening) carries the lens along.
  const resized = new ResizeObserver(place);
  resized.observe(box);
  if (!follow) return () => resized.disconnect();
  const visit = (event: Event) => {
    const item = (event.target as Element).closest(follow);
    if (!item || !box.contains(item) || (item as HTMLButtonElement).disabled) return;
    visited.current = item;
    place();
  };
  // Off the group, it goes back to the focused item, or else to the chosen one.
  const leave = () => {
    const focused = document.activeElement;
    visited.current = focused && box.contains(focused) && focused.matches(follow) ? focused : null;
    place();
  };
  box.addEventListener("pointerover", visit);
  box.addEventListener("focusin", visit);
  box.addEventListener("pointerleave", leave);
  return () => {
    resized.disconnect();
    box.removeEventListener("pointerover", visit);
    box.removeEventListener("focusin", visit);
    box.removeEventListener("pointerleave", leave);
  };
}
