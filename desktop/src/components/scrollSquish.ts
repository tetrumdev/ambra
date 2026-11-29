import { reducedMotion } from "../utils/reducedMotion";
import { isMac } from "../utils/shortcuts";

/** Shortest a thumb gets, pressed against an end. */
const SQUISHED = 8;
/** How far a scroll past the end can press, before the thumb's own length caps it. */
const MAXIMUM_PRESS = 120;

/**
 * Presses a scrollbar thumb into the end of its track while a scroll keeps pushing past that end,
 * as iOS does, and springs it back once the push stops. `redraw` runs on every change.
 */
export function createSquish(redraw: () => void) {
  let pressed = 0;
  let end: "top" | "bottom" = "bottom";
  let frame = 0;
  let lastFrame = 0;
  let lastPush = 0;

  const relax = (time: number) => {
    const elapsed = Math.min(64, time - lastFrame);
    lastFrame = time;
    // Holds while wheel events keep arriving, then lets go.
    if (time - lastPush > 60) pressed *= Math.exp(-elapsed / 70);
    if (pressed < 0.5) {
      pressed = 0;
      frame = 0;
    } else {
      frame = requestAnimationFrame(relax);
    }
    redraw();
  };

  return {
    /** A scroll of `delta` pixels past the end it points at; down is positive. */
    push(delta: number) {
      // macOS rubber-bands the list itself, and `draw` follows that stretch; pressing on top of it
      // flattened the thumb at once and hid the spring.
      if (!delta || reducedMotion() || isMac) return;
      const toward = delta > 0 ? "bottom" : "top";
      if (toward !== end) pressed = 0;
      end = toward;
      // Resists harder the further it's pressed, like a rubber band.
      pressed = Math.min(MAXIMUM_PRESS, pressed + Math.abs(delta) * 0.35 * (1 - pressed / MAXIMUM_PRESS));
      lastPush = performance.now();
      if (!frame) {
        lastFrame = lastPush;
        frame = requestAnimationFrame(relax);
      }
      redraw();
    },
    /** Places `thumb` at `top`, `height` tall, pressed by the current squish plus any real overscroll. */
    draw(thumb: HTMLElement, top: number, height: number, overscroll = 0) {
      const amount = Math.max(pressed, Math.abs(overscroll));
      const side = overscroll ? (overscroll > 0 ? "bottom" : "top") : end;
      const scale = amount ? Math.max(SQUISHED, height - amount) / height : 1;
      thumb.style.transformOrigin = side === "top" ? "50% 0" : "50% 100%";
      thumb.style.transform = scale === 1 ? `translate3d(0, ${top}px, 0)` : `translate3d(0, ${top}px, 0) scaleY(${scale})`;
    },
    stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      pressed = 0;
    },
  };
}

/** How far `element` is scrolled past either end right now (WebKit reports rubber-banding this way); down is positive. */
export function overscrollOf(element: HTMLElement, maximumScroll: number) {
  const top = element.scrollTop;
  return top < 0 ? top : top > maximumScroll ? top - maximumScroll : 0;
}
