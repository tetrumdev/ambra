/** One section waiting to come in: where it is, whether it has loaded, and how long the next one waits after it. */
export type Turn = {
  frame(): { top: number; height: number } | null;
  ready(): boolean;
  spend: number;
  /** `seen` false: in place without coming in. `delay` is how long from now its turn comes. */
  play(seen: boolean, delay: number): void;
};

/** How long the app takes to come in and settle once its logo leaves. */
const ENTRANCE_MS = 900;
let openedAt = 0;
let held = false;
let settle = () => {};
/** Resolves once the app has opened and come in. */
export const appSettled = new Promise<void>(resolve => { settle = resolve; });
/** When the last piece of work held for the entrance is done, and how long the next waits after it. */
let lastPiece: Promise<void> = appSettled;
const BETWEEN_PIECES_MS = 150;
export const appOpenedAt = () => openedAt;
export function markOpened() {
  openedAt = Date.now();
  held = true;
  setTimeout(settle, ENTRANCE_MS);
}
/** The logo is about to leave: from here on, `entranceOver` waits. */
export const holdWork = () => { held = true; };
/** Resolves at once unless the app is coming in: what loads meanwhile waits for this, as building it dropped the entrance's frames. */
export function entranceOver() {
  if (!held) return Promise.resolve();
  // One piece at a time: all let go together, they held the screen up just after.
  const mine = lastPiece;
  lastPiece = mine.then(() => new Promise(resolve => setTimeout(resolve, BETWEEN_PIECES_MS)));
  return mine;
}

/** The section nearest the top goes next; ones below `bottom`, or not laid out, aren't seen at all. */
export function nextTurn(queue: Iterable<Turn>, bottom: number) {
  const unseen: Turn[] = [];
  let turn: Turn | null = null;
  let highest = Infinity;
  for (const one of queue) {
    const frame = one.frame();
    if (!frame || frame.height <= 0 || frame.top >= bottom) unseen.push(one);
    else if (frame.top < highest) { highest = frame.top; turn = one; }
  }
  return { turn, unseen };
}
