import { useAnimatedReaction, useDerivedValue, useReducedMotion, useSharedValue, withSequence, withSpring, withTiming, type SharedValue } from "react-native-reanimated";

/** Coming to rest after a move: a little under-damped, so a shape jiggles once into its form. */
const JELLY = { damping: 11, stiffness: 240, mass: 0.6 };
/** Speeds (points a second) are read through this, so a shape only gives at a real fling. */
const FULL_SPEED = 2600;
/** A change of position bigger than this between two readings (points) is a jump, not motion. */
const JUMP = 160;

/**
 * How fast `position` is moving (points a second, signed), followed with a little lag and
 * jiggling back to 0 once it stops. Shapes read it to give with their motion (`morph`), the way
 * something liquid does, and settle into their form only when still. 0 with Reduce Motion.
 * `scale` turns `position` into points (a page index times the page's width, say).
 */
export function useFluid(position: SharedValue<number>, scale = 1) {
  const reduced = useReducedMotion();
  const speed = useSharedValue(0);
  // `speed` here is the reading itself, smoothed; the returned value also springs back to 0 from it.
  const last = useSharedValue({ at: 0, value: 0, speed: 0 });
  useAnimatedReaction(() => position.get(), value => {
    if (reduced) return;
    const now = Date.now();
    const before = last.get();
    const elapsed = now - before.at;
    // The first reading after a pause has nothing to compare against.
    if (!before.at || elapsed <= 0 || elapsed > 120) { last.set({ at: now, value, speed: 0 }); return; }
    const next = (value - before.value) / elapsed * 1000 * scale;
    // Further in one reading than anything moves between frames, even a slow one: the position was
    // set somewhere else outright (a strip re-based under the same picture), which isn't motion.
    if (Math.abs(value - before.value) * scale > JUMP) { last.set({ at: now, value, speed: before.speed }); return; }
    // Smoothed over about 40 ms, as frames don't arrive evenly.
    const smoothed = before.speed + (next - before.speed) * (1 - Math.exp(-elapsed / 40));
    last.set({ at: now, value, speed: smoothed });
    // Followed at once while it moves, then jiggles back to 0 once it stops. An animation toward
    // the reading, restarted on every frame it moved, never got past its first frame: the shape
    // stayed still while moving and only wobbled after it had stopped.
    speed.set(smoothed);
    speed.set(withSpring(0, JELLY));
  }, [reduced, scale]);
  return speed;
}

/**
 * A shape giving with its motion along x: longer and thinner, its trailing corners drawn in
 * like a drop's tail. `size` is its height (the radius it rests at is half), `give` how much it
 * may deform (0 to 1; small for big surfaces), `stretch` false keeps its length (a pill whose
 * width is already doing the stretching).
 */
export function morph(speed: number, size: number, give = 1, stretch = true) {
  "worklet";
  const amount = Math.max(-1, Math.min(1, speed / FULL_SPEED)) * give;
  const strength = Math.abs(amount);
  const radius = size / 2;
  const tail = radius * (1 - 0.45 * strength);
  const leading = amount >= 0;
  return {
    transform: [{ scaleX: stretch ? 1 + 0.22 * strength : 1 }, { scaleY: 1 - 0.14 * strength }, { skewX: `${-amount * 6}deg` }],
    borderTopLeftRadius: leading ? tail : radius,
    borderBottomLeftRadius: leading ? tail : radius,
    borderTopRightRadius: leading ? radius : tail,
    borderBottomRightRadius: leading ? radius : tail,
  };
}

/**
 * A sheet's top edge as it rises or falls: rising, it leads with a rounder, slightly narrower
 * edge, like liquid pushed up; falling, its corners flatten and it spreads a touch. It jiggles
 * once between the two as it comes to rest. `radius` is the corners' resting radius.
 */
export function morphSheet(speed: number, radius: number) {
  "worklet";
  const amount = Math.max(-1, Math.min(1, -speed / (FULL_SPEED * 1.6)));
  const corner = radius * (amount > 0 ? 1 + 0.7 * amount : 1 + 0.4 * amount);
  return { corner, scaleX: 1 - 0.025 * amount };
}

/** A soft follower: quick, a little loose, so what rides on a moving surface lags it and jiggles into place. */
const FOLLOW = { damping: 45, stiffness: 2000, mass: 1 };

/**
 * How far behind `position` something riding on it would be, if it were soft: a spring follows
 * the position, and this is the gap. Integrated rather than measured from frame to frame, so it
 * moves smoothly however unevenly frames arrive. 0 with Reduce Motion.
 */
export function useLag(position: SharedValue<number>) {
  const reduced = useReducedMotion();
  // Seeded by the reaction's first run, not `position.get()` here: that read it on every render.
  const follow = useSharedValue(0);
  useAnimatedReaction(() => position.get(), (now, before) => {
    follow.set(reduced || before === null ? now : withSpring(now, FOLLOW));
  }, [reduced]);
  return useDerivedValue(() => follow.get() - position.get());
}

/** Wobbles twice as it comes to rest: something picked up, carried or set down (holds, drags, menus). */
const GEL = { damping: 9, stiffness: 320, mass: 0.6 };
/** Looser, wobbling a third time: a swiped row's action popping. */
export const LOOSE_GEL = { damping: 7, stiffness: 320, mass: 0.6 };

/**
 * A soft body's squash: picked up (-1) it draws up tall and thin, set down (1) it spreads flat,
 * then it wobbles back to its own shape. `squish` gives the value to animate.
 */
export function squash(amount: number) {
  "worklet";
  return [{ scaleX: 1 + 0.036 * amount }, { scaleY: 1 - 0.064 * amount }];
}
export function squish(value: SharedValue<number>, toward: 1 | -1, spring?: typeof GEL) {
  "worklet";
  // The fallback in the body, not a default parameter: the worklet only captures what its body uses.
  value.set(withSequence(withTiming(toward, { duration: 70 }), withSpring(0, spring ?? GEL)));
}

/** How much a lifted song or card gives as it's carried; alike for the dragged row and its menu copy, which trade places mid-air. */
export const CARRY_GIVE = 0.8;

/** The same along y, for things carried up and down (a lifted row): taller and narrower. */
export function morphY(speed: number, give = 1) {
  "worklet";
  const strength = Math.min(1, Math.abs(speed) / FULL_SPEED) * give;
  return [{ scaleY: 1 + 0.1 * strength }, { scaleX: 1 - 0.05 * strength }];
}
