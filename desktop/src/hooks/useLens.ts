import { useLayoutEffect, useRef } from "react";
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
 * inside it. `chosen` finds the item it rests on.
 */
export function useLens<Group extends HTMLElement>(chosen: string) {
  const group = useRef<Group>(null);
  const lens = useRef<HTMLSpanElement>(null);
  const at = useRef<{ x: number; y: number } | null>(null);
  const watched = useRef<{ box: HTMLElement; stop: () => void } | null>(null);

  const place = () => {
    const box = group.current;
    const element = lens.current;
    if (!box || !element) return;
    const target = box.querySelector<HTMLElement>(chosen);
    // On a page not shown yet everything measures zero: gliding from there would sweep the
    // lens in from the corner as the page opens.
    if (!target || !target.offsetWidth) {
      at.current = null;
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
    element.style.width = `${target.offsetWidth}px`;
    element.style.height = `${target.offsetHeight}px`;
    delete element.dataset.hidden;
    at.current = { x, y };
    element.style.translate = `${x}px ${y}px`;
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
      watched.current = box ? { box, stop: watch(box, () => latest.current()) } : null;
      at.current = null;
    }
    latest.current();
  });
  useLayoutEffect(() => () => {
    watched.current?.stop();
    watched.current = null;
  }, []);

  return { group, lens };
}

/** A group that reflows (a wrap, a font loading in, a section opening) carries the lens along. */
function watch(box: HTMLElement, place: () => void) {
  const resized = new ResizeObserver(place);
  resized.observe(box);
  return () => resized.disconnect();
}
