import { interactionTiming } from "./interactionTiming";
import { spring, type SpringTiming } from "./spring";
import { lowGraphics } from "./graphicsTier";
import { reducedMotion } from "./reducedMotion";

let expressive = false;

export function setExpressiveMotion(value: boolean) {
  if (expressive === value) return;
  expressive = value;
  globalThis.document?.documentElement.toggleAttribute("data-expressive-motion", value);
}

export const expressiveMotion = () => expressive && !reducedMotion() && !lowGraphics();

const { press, settle } = interactionTiming;
const enterEase = "cubic-bezier(0.16, 1, 0.3, 1)";
const pressDown = { duration: press.duration, easing: `cubic-bezier(${press.curve.join(", ")})` };
const feedback = { duration: settle.duration, easing: `cubic-bezier(${settle.curve.join(", ")})` };

// Ambra's motion language. Views and large surfaces leave gently and settle quietly over a
// long tail; things you touch respond at once and spring back. Every animation uses one of these, from TS directly or
// from CSS through the custom properties installed below:
//   --motion-<name>            "<duration> <easing>", for transition/animation shorthands
//   --motion-<name>-duration
//   --motion-<name>-ease

export const motion = {
  /** Views and large surfaces moving or fading: the player opening and closing, the bar
      reshaping, lyrics and covers changing places. A gentle start, then a long quiet settle. */
  smooth: { duration: 500, easing: "cubic-bezier(0.4, 0, 0, 1)" },
  /** The same moves when nobody asked for them, like the lyrics resting through a long outro:
      slow and even at both ends, so the change is noticed only once it is underway. */
  drift: { duration: 1600, easing: "cubic-bezier(0.45, 0, 0.25, 1)" },
  /** A substantial surface arriving: nearly there at once, then a short settle. */
  enter: { duration: 260, easing: enterEase },
  /** Short spatial transitions for panels and items changing places. */
  panel: { duration: 200, easing: enterEase },
  /** Rows of a list making room, closing up, or trading places. */
  glide: { duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  /** Quick pointer and focus feedback. */
  hover: { duration: 120, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  /** Chevrons, dialogs, and other short control transitions. */
  feedback,
  /** Small controls changing shape or place. */
  snappy: spring(0.35, 0.9, "cubic-bezier(0.25, 1, 0.5, 1)"),
  /** A surface poured out of another, like search history from the bar or a menu from the pointer:
      open at once, with one small wobble. */
  liquid: spring(0.3, 0.66, "cubic-bezier(0.2, 0.9, 0.3, 1.2)"),
  /** A pressed control going down: immediate. */
  pressDown,
} satisfies Record<string, SpringTiming>;

/** Interrupt a Web Animation without leaving its completion promise rejected. */
export function cancelMotion(animation: Animation) {
  void animation.finished.catch(() => {});
  animation.cancel();
}

const root = globalThis.document?.documentElement.style;
for (const [name, { duration, easing }] of Object.entries(motion)) {
  const token = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  root?.setProperty(`--motion-${token}`, `${duration}ms ${easing}`);
  root?.setProperty(`--motion-${token}-duration`, `${duration}ms`);
  root?.setProperty(`--motion-${token}-ease`, easing);
}
