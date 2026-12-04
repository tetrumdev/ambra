import { colors, haptic, textSize } from "./theme";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { GestureDetector, usePanGesture, type PanGestureConfig } from "react-native-gesture-handler";
import Animated, {
  Easing,
  makeMutable,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

const grow = { damping: 24, stiffness: 260, mass: 0.8 };
const HEIGHT = 7;
const HELD_HEIGHT = 14;
/** How far past the margins the bar reaches while held. */
const HELD_REACH = 6;
/** Desktop's playhead motion (PlaybackProgress.tsx): a jump bigger than this glides. */
const GLIDE_AFTER_SECONDS = 1.5;
const glide = { duration: 500, easing: Easing.bezier(0.4, 0, 0, 1) };
/**
 * Moving through the queue wipes the old song's bar off: ahead, it flies off to the right; back, a
 * bar sweeps in from the right onto the new playhead. Each wipe is a bar of its own, a full bar long,
 * whose right edge is `p` (in widths of the bar, so 2 is past its end): quick skips send one after
 * another, and going back turns any still in flight around, keeping their speed as they turn.
 */
const WIPES = 4;
/** Off the bar to the right: a wipe at rest here shows nothing. */
const WIPE_GONE = 2.2;
const wipeAway = { damping: 26, stiffness: 120, mass: 1 };
/** Critically damped, so a bar turned around slows, comes back and settles without passing the playhead. */
const wipeBackSpring = { damping: 28, stiffness: 190, mass: 1 };
/** A jump back this soon after the song changed is its start arriving. */
const NEW_SONG_WITHIN_MS = 2000;
/** A new song's first report counts once it's within this of the start (it may have played a little). */
const NEW_SONG_START_SECONDS = 5;
/** Or after this long, so a song chosen to start further in still shows where it is. */
const NEW_SONG_GIVE_UP_MS = 4000;
/** A reported position this close to a seek's target (behind, or ahead from playing on) is the seek arriving. */
const SEEK_SLACK_BEHIND = 1;
const SEEK_SLACK_AHEAD = 4;
/** A seek the session hasn't reached by then isn't coming: the bar follows the session again. */
const SEEK_GIVE_UP_MS = 5000;

/**
 * Scrubs like Apple Music: holding grows the bar, and the playhead moves by how far the thumb
 * travels rather than jumping to where it landed, so a tap never loses your place.
 */
export function Progress({
  position,
  duration,
  revision,
  disabled,
  onSeek,
  songKey,
  step = 0,
}: {
  position: number;
  duration: number;
  /** The session's revision; once it moves past a seek, the reported position takes over again. */
  revision: number;
  disabled: boolean;
  onSeek: (seconds: number) => void;
  /** Changes with each new song, so the bar shows the change instead of gliding back. */
  songKey?: string;
  /** How the queue got to the song: 1 ahead, -1 back, 0 any other way. */
  step?: -1 | 0 | 1;
}) {
  const width = useRef(1);
  const drag = useRef({ start: 0, value: 0, moved: false, edge: 0 });
  const texture = useRef({ x: 0, at: 0 });
  const [scrub, setScrub] = useState<number | null>(null);
  const [showRemaining, setShowRemaining] = useState(true);
  // After letting go, the bar stays where it was dropped until the session reports a position
  // there: reports still on their way from before the seek would pull it back, then forward again.
  const [drop, setHeld] = useState<{ fraction: number; song: string | undefined } | null>(null);
  // A seek in the last song doesn't hold this one.
  const held = drop && drop.song === songKey ? drop.fraction : null;

  // A new song starts at 0 the moment it's chosen: positions still reported from the last song
  // (the session or this phone's player not yet on the new one) don't count until one is near its start.
  const [fresh, setFresh] = useState({ key: songKey, stale: false });
  if (songKey !== undefined && songKey !== fresh.key) setFresh({ key: songKey, stale: fresh.key !== undefined });
  else if (fresh.stale && position <= NEW_SONG_START_SECONDS) setFresh({ ...fresh, stale: false });
  useEffect(() => {
    if (!fresh.stale) return;
    const timer = setTimeout(() => setFresh(current => current.key === fresh.key ? { ...current, stale: false } : current), NEW_SONG_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [fresh]);
  const reported = fresh.stale || duration <= 0 ? 0 : Math.min(1, position / duration);
  const arrived = held !== null && position >= held * duration - SEEK_SLACK_BEHIND && position <= held * duration + SEEK_SLACK_AHEAD;
  useEffect(() => {
    if (held === null) return;
    // Arrived, or the seek never took (it failed, or the song changed): the session's position again.
    const timer = setTimeout(() => setHeld(null), arrived ? 0 : SEEK_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [held, arrived]);
  const fraction = scrub ?? (held !== null && !arrived ? held : null) ?? reported;
  const latest = useRef({ fraction, duration, revision, onSeek, songKey });
  useLayoutEffect(() => {
    latest.current = { fraction, duration, revision, onSeek, songKey };
  });

  const pressed = useSharedValue(0);
  const fill = useSharedValue(fraction);
  const scrubbing = scrub !== null;
  const reduced = useReducedMotion();
  const [wipes] = useState(() => Array.from({ length: WIPES }, () => makeMutable(WIPE_GONE)));
  const nextWipe = useRef(0);
  /** Going back, the old song's bar stays (to `heldFrom`) until the wipe sweeping in (`heldBy`) covers it. */
  const heldFrom = useSharedValue(0);
  const heldBy = useSharedValue(-1);
  const song = useRef({ key: songKey, changedAt: -Infinity, wiped: false, glideUntil: 0 });
  useEffect(() => {
    // Follows a finger exactly.
    if (scrubbing) { fill.set(fraction); return; }
    const now = Date.now();
    const shown = song.current;
    // A moment with no song (one loading) isn't a change of song.
    if (songKey !== undefined && songKey !== shown.key) {
      const first = shown.key === undefined;
      song.current = { key: songKey, changedAt: now, wiped: !first && step !== 0 && !reduced, glideUntil: 0 };
      if (song.current.wiped) {
        const from = fill.get();
        const slot = nextWipe.current;
        nextWipe.current = (slot + 1) % WIPES;
        if (heldBy.get() === slot) heldBy.set(-1);
        if (step > 0) {
          // The old bar flies off to the right; wipes already on their way keep going ahead of it.
          wipes[slot].set(from);
          wipes[slot].set(withSpring(WIPE_GONE, wipeAway));
        } else {
          // Any still flying off turn around (a spring keeps their speed) and come back onto the
          // new playhead, as a new bar sweeps in from the right over the old one.
          for (const [index, wipe] of wipes.entries()) {
            if (index !== slot && wipe.get() > 0 && wipe.get() < 2) wipe.set(landOn(wipe, fraction));
          }
          const covering = heldBy.get() >= 0 && wipes[heldBy.get()].get() > 1 && wipes[heldBy.get()].get() <= 2;
          heldFrom.set(covering ? Math.max(heldFrom.get(), from) : from);
          heldBy.set(slot);
          // From just past the bar's end, so the held bar shows from the first frame.
          wipes[slot].set(2);
          wipes[slot].set(landOn(wipes[slot], fraction));
        }
        fill.set(fraction);
        return;
      }
    }
    const jump = Math.abs(fraction - fill.get()) * Math.max(duration, 1) > GLIDE_AFTER_SECONDS;
    // The new song's start arriving after its wipe began isn't a seek back.
    if (jump && song.current.wiped && fraction < fill.get() && now - song.current.changedAt < NEW_SONG_WITHIN_MS) { fill.set(fraction); return; }
    if (jump && !reduced) song.current.glideUntil = now + glide.duration;
    // Skips and seeks glide on desktop's curve, finishing a glide already under way; otherwise
    // it eases over the gap between position reports.
    const gliding = song.current.glideUntil > now;
    fill.set(withTiming(fraction, gliding ? { ...glide, duration: song.current.glideUntil - now } : { duration: 250 }));
  }, [fraction, scrubbing, fill, songKey, step, duration, reduced, wipes, heldFrom, heldBy]);

  // Kept between renders (it re-renders as the song plays): a new object sent the gesture's settings to
  // the native side again each time. Its callbacks read only refs, shared values and state setters.
  const seekable = !disabled && duration > 0;
  const panConfig = useMemo<PanGestureConfig>(() => ({
    enabled: seekable,
    minDistance: 0,
    runOnJS: true,
    onBegin: () => {
      drag.current = {
        start: latest.current.fraction,
        value: latest.current.fraction,
        moved: false,
        edge: 0,
      };
      pressed.set(withSpring(1, grow));
      haptic.soft();
    },
    onUpdate: (event) => {
      const raw = drag.current.start + event.translationX / width.current;
      const next = Math.min(1, Math.max(0, raw));
      if (Math.abs(event.translationX) > 2) drag.current.moved = true;
      // A fine, steady texture while the playhead moves, like a gentle vibration under the
      // thumb; it stops as soon as the thumb does. (Expo's haptics have no continuous effect.)
      const now = Date.now();
      if (Math.abs(event.absoluteX - texture.current.x) >= 2.5 && now - texture.current.at >= 22) {
        texture.current = { x: event.absoluteX, at: now };
        haptic.tick();
      }
      // A firmer tap at either end, once per arrival.
      const edge = raw <= 0 ? -1 : raw >= 1 ? 1 : 0;
      if (edge !== 0 && edge !== drag.current.edge)
        haptic.hold();
      drag.current.edge = edge;
      drag.current.value = next;
      if (drag.current.moved) setScrub(next);
    },
    onFinalize: (event) => {
      pressed.set(withSpring(0, grow));
      setScrub(null);
      if (!drag.current.moved || event.canceled) return;
      const { duration, onSeek, songKey: song } = latest.current;
      setHeld({ fraction: drag.current.value, song });
      onSeek(drag.current.value * duration);
      haptic.tap();
    },
  }), [seekable]); // eslint-disable-line react-hooks/exhaustive-deps
  const pan = usePanGesture(panConfig);

  const barStyle = useAnimatedStyle(() => ({
    height: HEIGHT + (HELD_HEIGHT - HEIGHT) * pressed.value,
    borderRadius: (HEIGHT + (HELD_HEIGHT - HEIGHT) * pressed.value) / 2,
    marginHorizontal: -HELD_REACH * pressed.value,
    backgroundColor: `rgba(255, 255, 255, ${Math.round(350 + 150 * pressed.value) / 1000})`,
  }));
  // A transform, not a width: it moves every frame while playing, and a width would lay the
  // player out again each time.
  const fillStyle = useAnimatedStyle(() => ({ transform: [{ scaleX: fill.value }] }));
  // Going back, the old bar stays as it was until the sweep covers the whole of it.
  const heldStyle = useAnimatedStyle(() => {
    const by = heldBy.get();
    // Covered once the sweep's left edge reaches the start; gone (landed) past the end.
    const showing = by >= 0 && wipes[by].get() > 1 && wipes[by].get() <= 2;
    return { width: `${showing ? heldFrom.get() * 100 : 0}%` };
  });
  const timesStyle = useAnimatedStyle(() => ({
    opacity: 0.75 + 0.25 * pressed.value,
    transform: [{ translateY: 4 * pressed.value }],
  }));

  const shown = fraction * duration;
  return (
    <View>
      <GestureDetector gesture={pan}>
        <View
          style={styles.hit}
          onLayout={(event) => {
            width.current = Math.max(1, event.nativeEvent.layout.width);
          }}
        >
          <View style={styles.barSlot}>
            <Animated.View style={[styles.bar, barStyle]}>
              <Animated.View style={[styles.wipe, heldStyle]} />
              <Animated.View style={[styles.fill, fillStyle]} />
              {wipes.map((wipe, index) => <Wipe key={index} at={wipe} />)}
            </Animated.View>
          </View>
        </View>
      </GestureDetector>
      <Animated.View style={[styles.times, timesStyle]}>
        <Text style={styles.time}>{clock(shown)}</Text>
        <Pressable
          onPress={() => {
            setShowRemaining(current => !current);
            haptic.tick();
          }}
          disabled={disabled}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={showRemaining ? "Show total song length" : "Show time remaining"}
          accessibilityValue={{ text: showRemaining ? `${clock(duration - shown)} remaining` : `${clock(duration)} total` }}
        >
          <Text style={styles.time}>{showRemaining ? `-${clock(duration - shown)}` : clock(duration)}</Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}

/** A wipe brought back onto the playhead; landed, it goes, so it never shows from under a later song's bar. */
function landOn(wipe: SharedValue<number>, playhead: number) {
  return withSpring(playhead, wipeBackSpring, finished => {
    "worklet";
    if (finished) wipe.set(WIPE_GONE);
  });
}

/** One wipe: a bar a full bar long, its right edge at `at`, cut to the bar. */
function Wipe({ at }: { at: SharedValue<number> }) {
  const style = useAnimatedStyle(() => {
    const right = Math.min(1, at.get());
    const left = Math.max(0, at.get() - 1);
    return right <= left ? { left: "0%", width: "0%" } : { left: `${left * 100}%`, width: `${(right - left) * 100}%` };
  });
  return <Animated.View style={[styles.wipe, style]} />;
}

const styles = StyleSheet.create({
  // Taller than the bar, so a thumb catches it without aiming.
  hit: { paddingVertical: 14, marginVertical: -14 },
  barSlot: { height: HELD_HEIGHT, justifyContent: "center" },
  bar: { overflow: "hidden" },
  wipe: { position: "absolute", top: 0, bottom: 0, left: 0, backgroundColor: colors.text },
  fill: { width: "100%", height: "100%", transformOrigin: "left", backgroundColor: colors.text },
  times: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
  },
  time: {
    color: colors.text,
    fontFamily: "Stack Sans Text",
    fontSize: textSize.micro,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
});
