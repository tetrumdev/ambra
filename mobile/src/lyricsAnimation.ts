import { advanceSpring, DOT_EXIT_MS, letterSprings, letterVisuals, RIPPLE_MAX_LINES, RIPPLE_STAGGER_MS, rippleSpring, type LetterMotion, type Spring } from "../../desktop/src/utils/lyricsMotion";

export const lyricFontSize = (width: number) => Math.min(48, Math.max(34, width * 0.1)) * 1.15 * 0.855;

/** Small position reports correct the running clock without moving a sung letter backward. */
export function lyricClockStep(current: number, sampled: number, seconds: number, playing: boolean) {
  "worklet";
  const advance = seconds * 1000;
  const error = sampled - current - advance;
  if (!Number.isFinite(current) || !playing || Math.abs(error) > 350) return sampled;
  return Math.max(current, current + advance + Math.min(advance * 0.15, Math.max(-advance * 0.15, error)));
}

export type NativeLetter = { motion: LetterMotion; lift: Spring; scale: Spring; glow: Spring; head: number };
export function nativeLetter(motion: LetterMotion): NativeLetter {
  return { motion, lift: { value: 0, velocity: 0 }, scale: { value: 1, velocity: 0 }, glow: { value: 0, velocity: 0 }, head: 0 };
}

/** Critically damped, and quick enough to keep the breath's full swing. */
const DOT_SWAY = { stiffness: 196, damping: 28 };
/** `breath` and `wave` follow the song's time on springs, so a clock correction or a seek never pops a dot to another size. */
export type NativeDot = { appear: Spring; fill: Spring; breath: Spring; wave: Spring; opacity: number; scale: number; x: number; y: number };
export const nativeDot = (): NativeDot => ({ appear: { value: 0, velocity: 0 }, fill: { value: 0, velocity: 0 }, breath: { value: 0, velocity: 0 }, wave: { value: 0, velocity: 0 }, opacity: 0, scale: 0.55, x: 0, y: 0 });
/** Faded out and not due: nothing to draw. */
export function nativeDotResting(dot: NativeDot, time: number, start: number, end: number) {
  "worklet";
  return (time < start || time >= end) && dot.opacity === 0 && dot.appear.value === 0 && dot.appear.velocity === 0
    && dot.fill.value === 0 && dot.breath.value === 0 && dot.wave.value === 0;
}
export function advanceNativeDot(dot: NativeDot, index: number, time: number, start: number, end: number, seconds: number, reduced: boolean) {
  "worklet";
  const elapsed = time - start;
  const active = time >= start && time < end;
  const shown = active && time < end - DOT_EXIT_MS && elapsed >= index * 110;
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(1, end - start - DOT_EXIT_MS) * 3 - index));
  const fill = active ? progress * progress * (3 - 2 * progress) : 0;
  if (reduced) {
    dot.appear.value = shown ? 1 : 0;
    dot.fill.value = fill;
    dot.appear.velocity = dot.fill.velocity = 0;
  } else {
    advanceSpring(dot.appear, shown ? 1 : 0, { stiffness: 140, damping: 17 }, seconds);
    advanceSpring(dot.fill, fill, { stiffness: 60, damping: 15 }, seconds);
  }
  const appear = Math.max(0, dot.appear.value);
  const filled = Math.min(1, Math.max(0, dot.fill.value));
  const breathe = !reduced && active ? (1 - Math.cos(elapsed / 2400 * Math.PI * 2)) / 2 : 0;
  const roll = !reduced && active ? Math.sin(elapsed / 1500 * Math.PI * 2 - index * 0.85) : 0;
  if (reduced) {
    dot.breath.value = dot.wave.value = dot.breath.velocity = dot.wave.velocity = 0;
  } else {
    advanceSpring(dot.breath, breathe, DOT_SWAY, seconds);
    advanceSpring(dot.wave, roll, DOT_SWAY, seconds);
  }
  const wave = dot.wave.value;
  const spread = 1 + 0.16 * dot.breath.value;
  dot.opacity = Math.min(1, appear) * (0.3 + 0.7 * filled);
  dot.scale = (0.55 + 0.45 * appear) * (0.85 + 0.15 * filled) * spread * (1 + 0.08 * appear * (0.5 + 0.5 * wave));
  dot.x = reduced ? 0 : index * 22 * (spread - 1);
  dot.y = -1.8 * appear * wave;
}

/** One persistent spring per channel; never create a new animation on each clock tick. */
export function advanceNativeLetter(letter: NativeLetter, time: number, active: boolean, seconds: number, snap: boolean, reduced: boolean) {
  "worklet";
  const pose = letterVisuals(letter.motion, time, active);
  letter.head = Math.min(1, Math.max(0, (pose.head + 0.9) / 1.8));
  if (snap || reduced) {
    letter.lift.value = reduced ? 0 : pose.lift;
    letter.scale.value = 1;
    letter.glow.value = 0;
    letter.lift.velocity = letter.scale.velocity = letter.glow.velocity = 0;
    return !reduced && (pose.lift !== 0 || pose.scale !== 1);
  }
  const lift = advanceSpring(letter.lift, pose.lift, letterSprings.lift, seconds);
  const scale = advanceSpring(letter.scale, pose.scale, letter.motion.emphasis ? letterSprings.wave : letterSprings.swell, seconds);
  const glow = advanceSpring(letter.glow, pose.glow, letterSprings.glow, seconds);
  return lift || scale || glow;
}

export type LyricScrollGoal = { offset: number; focus: number; origin: number; epoch: number; snap: boolean };
/**
 * `gap` is how far an open instrumental break above pushes the row down, drawn as a transform so the layout never moves.
 * `slot` glides to `gap` while the lyrics aren't followed, where no ripple carries the change.
 */
export type LyricRipple = Spring & { goal: number; pending: number; releaseAt: number; epoch: number; gap: number; slot: Spring };
export type LyricScrollMotion = { offset: number; ripples: LyricRipple[] };
export const lyricRipple = (): LyricRipple => ({ value: 0, velocity: 0, goal: 0, pending: 0, releaseAt: 0, epoch: -1, gap: 0, slot: { value: 0, velocity: 0 } });

/**
 * Desktop's break slot: it opens and closes in one step, and each row below is first drawn where
 * it was, then glides to its new place on its ripple spring.
 */
export function openLyricPause(state: LyricScrollMotion, pauses: boolean[], focus: number, slot: number) {
  "worklet";
  const open = pauses[focus] ? focus : -1;
  for (let index = 0; index < state.ripples.length; index++) {
    const ripple = state.ripples[index];
    const gap = open >= 0 && index > open ? slot : 0;
    ripple.value += gap - ripple.gap;
    ripple.gap = gap;
  }
}

/** Whether every row not being followed has reached its break slot. */
export function lyricSlotsSettled(state: LyricScrollMotion) {
  "worklet";
  return state.ripples.every(ripple => ripple.slot.value === ripple.gap && ripple.slot.velocity === 0);
}

/** Settled rows need no new shared snapshot or native view updates until the next target. */
export function lyricScrollSettled(state: LyricScrollMotion, target: LyricScrollGoal) {
  "worklet";
  return state.offset === target.offset && state.ripples.every(ripple => ripple.epoch === target.epoch
    && ripple.value === target.offset && ripple.velocity === 0 && ripple.pending === ripple.goal);
}

export function shouldAdvanceLyricRow(previous: { time: number; moving: boolean }, time: number, active: boolean, seconds: number) {
  "worklet";
  const snap = !Number.isFinite(previous.time) || time < previous.time - 50 || time - previous.time > Math.max(350, seconds * 1000 + 150);
  return { snap, advance: snap || previous.moving || (active && time !== previous.time) };
}

/** A neighbouring row follows one beat later, retaining momentum if another line starts mid-wave. */
export function advanceLyricRipple(state: LyricRipple, target: LyricScrollGoal, index: number, now: number, seconds: number, current: number, snap: boolean) {
  "worklet";
  if (snap || target.snap || state.epoch < 0) {
    state.value = state.goal = state.pending = current;
    state.velocity = 0;
    state.epoch = target.epoch;
    if (snap || target.snap) return;
  }
  if (target.epoch !== state.epoch || target.offset !== state.pending) {
    const direction = Math.sign(target.offset - state.pending);
    const rank = Math.min(RIPPLE_MAX_LINES, Math.max(0, direction >= 0 ? index - target.origin : target.origin - index));
    const releaseAt = now + rank * RIPPLE_STAGGER_MS;
    state.releaseAt = state.pending !== state.goal ? Math.min(state.releaseAt, releaseAt) : releaseAt;
    state.pending = target.offset;
    state.epoch = target.epoch;
  }
  if (now >= state.releaseAt) state.goal = state.pending;
  if (state.value !== state.goal || state.velocity) advanceSpring(state, state.goal, rippleSpring, seconds);
}

/**
 * While following, the native scroll glides with the row the wave starts from, so each row's
 * transform only carries its lag behind that row. Reanimated can land transforms a frame after the
 * scroll (it skips its commit while React commits); jumping the scroll a whole line at once showed
 * that frame as the whole block jumping a line. Now such a frame is off by the lag alone.
 */
export function advanceLyricScrollMotion(state: LyricScrollMotion, target: LyricScrollGoal, now: number, seconds: number, nativeOffset: number, following: boolean, reduced: boolean) {
  "worklet";
  const current = following ? target.offset : nativeOffset;
  for (let index = 0; index < state.ripples.length; index++) {
    const ripple = state.ripples[index];
    advanceLyricRipple(ripple, target, index, now, seconds, current, !following || reduced);
    if (following || reduced) { ripple.slot.value = ripple.gap; ripple.slot.velocity = 0; }
    else advanceSpring(ripple.slot, ripple.gap, rippleSpring, seconds);
  }
  const lead = state.ripples[Math.min(state.ripples.length - 1, Math.max(0, target.origin))];
  state.offset = following && lead ? lead.value : current;
}

/** Anchor the first visual line, rather than the centre of a tall wrapped stanza. */
export function lyricScrollTarget(top: number, anchor: number, viewport: number, content: number) {
  return Math.max(0, Math.min(Math.max(0, content - viewport), top + anchor - viewport * 0.43));
}

/** Where an unmeasured block probably sits, from the spacing of the blocks laid out so far. */
export function estimatedCell(measured: Map<number, { top: number; height: number }>, index: number) {
  const known = [...measured.entries()].sort(([left], [right]) => left - right);
  if (!known.length) return undefined;
  const [first, last] = [known[0], known[known.length - 1]];
  const step = last[0] > first[0] ? (last[1].top - first[1].top) / (last[0] - first[0]) : first[1].height;
  const [nearest, cell] = known.reduce((best, entry) => Math.abs(entry[0] - index) < Math.abs(best[0] - index) ? entry : best);
  return { top: cell.top + (index - nearest) * step, height: cell.height };
}
