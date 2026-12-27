/**
 * One finger at a time for things that can be held, dragged or swiped (rows, cards, swipes).
 *
 * A finger that lands while another is already down and under way is ignored: the first one
 * carries on. Two that land together (the second within SIMULTANEOUS_MS of the first) call both
 * off, since neither is clearly meant; everything stays off until every finger has lifted.
 *
 * Each handler a finger reaches claims it; handlers reached by the same finger (a row and the
 * swipe inside it) share one claim, told apart from other fingers by where and when they landed.
 */

import { keyboardTakesTouch } from "./keyboard";

/** Fingers landing closer together than this count as landing at once. */
const SIMULTANEOUS_MS = 150;
/** Claims this close, landing this close in time, are the same finger reaching several handlers. */
const SAME_FINGER_PX = 6;
const SAME_FINGER_MS = 80;
/** A finger never let go (its handler went away without saying) stops counting after this. */
const STALE_MS = 60_000;

type Finger = { x: number; y: number; at: number; ok: boolean; cancels: Set<() => void> };

export type TouchClaim = {
  /** This finger is the one in charge: it may hold, drag or swipe. False if it came second, was called off, or only puts the keyboard away. */
  readonly ok: boolean;
  /** Called once the finger lifts (or the handler stops tracking it). Safe to call twice. */
  release(): void;
};

let fingers: Finger[] = [];

/**
 * Claims the finger landing at (`x`, `y`), in window coordinates. `onCancel` runs if a second
 * finger lands with it and calls both off.
 */
export function claimTouch(x: number, y: number, onCancel: () => void): TouchClaim {
  const now = Date.now();
  fingers = fingers.filter(finger => now - finger.at < STALE_MS);
  let finger = fingers.find(other => Math.abs(other.x - x) <= SAME_FINGER_PX && Math.abs(other.y - y) <= SAME_FINGER_PX && now - other.at < SAME_FINGER_MS);
  if (!finger) {
    const first = fingers[0];
    finger = { x, y, at: now, ok: !first && !keyboardTakesTouch(), cancels: new Set() };
    // Landed with the first, before it had done anything: neither is meant, so both go.
    if (first?.ok && now - first.at < SIMULTANEOUS_MS) {
      for (const other of fingers) {
        other.ok = false;
        for (const cancel of other.cancels) cancel();
      }
    }
    fingers.push(finger);
  }
  finger.cancels.add(onCancel);
  const held = finger;
  let released = false;
  return {
    get ok() { return held.ok; },
    release() {
      if (released) return;
      released = true;
      held.cancels.delete(onCancel);
      if (!held.cancels.size) fingers = fingers.filter(other => other !== held);
    },
  };
}

/** Nothing claimed: for a handler that hasn't seen its finger yet. */
export const noClaim: TouchClaim = { ok: true, release() {} };

// Self-check of the rules above, run once in development.
if (__DEV__) {
  const real = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    let cancelled = 0;
    const a = claimTouch(10, 10, () => { cancelled++; });
    const aInner = claimTouch(10, 10, () => { cancelled++; });
    console.assert(a.ok && aInner.ok, "touches: one finger reaching two handlers is one claim");
    clock += 50;
    const b = claimTouch(200, 200, () => { cancelled++; });
    console.assert(!a.ok && !b.ok && cancelled === 2, "touches: two at once call both off");
    a.release(); aInner.release(); b.release();
    const c = claimTouch(10, 10, () => {});
    clock += 400;
    const d = claimTouch(200, 200, () => {});
    console.assert(c.ok && !d.ok, "touches: a later finger is ignored, the first carries on");
    c.release(); d.release();
    console.assert(fingers.length === 0, "touches: every finger lifted leaves none");
  } finally {
    Date.now = real;
    fingers = [];
  }
}

/** Lists with a row being carried, each asked whether it still is. */
const carriers = new Set<() => boolean>();
/** Registers a list's `carrying`; returns its removal. */
export function addCarrier(carrying: () => boolean) {
  carriers.add(carrying);
  return () => { carriers.delete(carrying); };
}
/** A row is carried somewhere: another finger's tap picks a song up rather than pressing it. */
export const rowCarried = () => [...carriers].some(carrying => carrying());
