import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "../utils/reducedMotion";
import { spring } from "../utils/spring";

/** Quick, with a whisper of overshoot, like the lens on mobile's tab bar. */
const GLIDE = spring(0.42, 0.78, "cubic-bezier(0.2, 0.9, 0.3, 1.1)");
const TRANSITION = ["translate", "width", "height"]
  .map(property => `${property} ${GLIDE.duration}ms ${GLIDE.easing}`)
  .concat("opacity var(--motion-feedback)").join(", ");

type Point = { x: number; y: number };

// Keep one spring alive through rapid row changes. Retargeting preserves both the
// displayed position and velocity, without restarting a separate squeeze per row.
function createFollower(element: HTMLElement, start: Point) {
  let { x, y } = start;
  let goal = start;
  let vx = 0, vy = 0;
  let frame = 0;
  let last = 0;

  const draw = () => {
    element.style.translate = `${x}px ${y}px`;
  };
  const tick = (now: number) => {
    const dt = Math.max(0, now - last) / 1000;
    last = now;
    // Exact critically damped spring step, independent of display refresh rate.
    const rate = 36;
    const decay = Math.exp(-rate * dt);
    const dx = x - goal.x, dy = y - goal.y;
    const ax = (vx + rate * dx) * dt, ay = (vy + rate * dy) * dt;
    x = goal.x + (dx + ax) * decay;
    y = goal.y + (dy + ay) * decay;
    vx = (vx - rate * ax) * decay;
    vy = (vy - rate * ay) * decay;
    if (reducedMotion() || (Math.hypot(x - goal.x, y - goal.y) < 0.1 && Math.hypot(vx, vy) < 4)) {
      ({ x, y } = goal);
      vx = vy = frame = 0;
    } else {
      frame = requestAnimationFrame(tick);
    }
    draw();
  };
  draw();
  return {
    move(next: Point) {
      goal = next;
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    },
    stop: () => cancelAnimationFrame(frame),
  };
}

/**
 * A lens behind a group's chosen item, as on mobile's tab bar: it glides from item to item on a
 * spring, squeezing across its path mid-glide like a drop pulled along, then settles round.
 * Put `group` on the item's container (class `uiLensGroup`) and `lens` on a `<span className="uiLens">`
 * inside it. `chosen` finds the item it rests on; with `follow`, it also goes to whichever
 * matching item the pointer or keyboard focus is on.
 */
export function useLens<Group extends HTMLElement>(chosen: string, follow?: string, existing?: RefObject<Group | null>, returnDelay = 0) {
  const own = useRef<Group>(null);
  const group = existing ?? own;
  const lens = useRef<HTMLSpanElement>(null);
  const at = useRef<{ x: number; y: number } | null>(null);
  const follower = useRef<ReturnType<typeof createFollower> | null>(null);
  const visited = useRef<Element | null>(null);
  const watched = useRef<{ box: HTMLElement; stop: () => void } | null>(null);

  const place = () => {
    const box = group.current;
    const element = lens.current;
    if (!box || !element) return;
    const target = (visited.current && box.contains(visited.current) ? visited.current : null)
      ?? box.querySelector<HTMLElement>(chosen);
    // On a page not shown yet everything measures zero: gliding from there would sweep the
    // lens in from the corner as the page opens.
    if (!target || !(target as HTMLElement).offsetWidth) {
      follower.current?.stop();
      follower.current = null;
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
    element.style.transition = follow && !reducedMotion()
      ? "opacity var(--motion-feedback)"
      : moving ? TRANSITION : "none";
    element.style.width = `${(target as HTMLElement).offsetWidth}px`;
    element.style.height = `${(target as HTMLElement).offsetHeight}px`;
    delete element.dataset.hidden;
    at.current = { x, y };
    if (follow) {
      if (!moving || !follower.current) {
        follower.current?.stop();
        follower.current = createFollower(element, at.current);
      } else if (from.x !== x || from.y !== y) {
        follower.current.move(at.current);
      }
      return;
    }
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
      follower.current?.stop();
      follower.current = null;
      watched.current?.stop();
      watched.current = box ? { box, stop: watch(box, follow, returnDelay, visited, () => latest.current()) } : null;
      at.current = null;
      visited.current = null;
    }
    latest.current();
  });
  useLayoutEffect(() => () => {
    follower.current?.stop();
    watched.current?.stop();
    watched.current = null;
  }, []);

  return { group, lens };
}

function watch(box: HTMLElement, follow: string | undefined, returnDelay: number, visited: RefObject<Element | null>, place: () => void) {
  // A group that reflows (a wrap, a font loading in, a section opening) carries the lens along.
  const resized = new ResizeObserver(place);
  resized.observe(box);
  if (!follow) return () => resized.disconnect();
  let pendingReturn: number | undefined;
  const visit = (event: Event) => {
    window.clearTimeout(pendingReturn);
    const item = (event.target as Element).closest(follow);
    if (!item || !box.contains(item) || (item as HTMLButtonElement).disabled) return;
    visited.current = item;
    place();
  };
  // Off the group, it goes back to the focused item, or else to the chosen one.
  const restore = () => {
    const focused = document.activeElement;
    visited.current = focused && box.contains(focused) && focused.matches(follow) ? focused : null;
    place();
  };
  const leave = () => {
    window.clearTimeout(pendingReturn);
    if (returnDelay && visited.current) pendingReturn = window.setTimeout(restore, returnDelay);
    else restore();
  };
  box.addEventListener("pointerover", visit);
  box.addEventListener("focusin", visit);
  box.addEventListener("pointerleave", leave);
  return () => {
    window.clearTimeout(pendingReturn);
    resized.disconnect();
    box.removeEventListener("pointerover", visit);
    box.removeEventListener("focusin", visit);
    box.removeEventListener("pointerleave", leave);
  };
}
