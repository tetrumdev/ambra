import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactElement } from "react";
import { AccessibilityInfo, ActivityIndicator, AppState, StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent, type TextStyle, type ViewProps } from "react-native";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { Easing, useAnimatedReaction, withDelay, type EntryAnimationsValues, type ExitAnimationsValues, useAnimatedStyle, useFrameCallback, useSharedValue, withTiming, type FrameInfo, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { needsLyricsRetry, type TrackLyrics } from "../../desktop/src/utils/lyricsWire";
import { lyricActive } from "../../desktop/src/utils/lyricsTiming";
import { sessionViewAge, subscribePosition, type SessionView, type Track } from "./client";
import { whenQuiet } from "./shell/scrolling";
import { refreshLyricPlayback } from "./lyricsPlayback";
import { focusBlock, lyricBlocks, lyricSeekSeconds, lyricWordRuns, hyphenPoint, type LyricBlock, type LyricWord, type LyricRow } from "./lyricsModel";
import { useLyrics } from "./useLyrics";
import { lyricPositionMs, nudgeLyricSync } from "./lyricSync";
import { useLyricSource, useLyricSync } from "./useLyricSync";
import { LyricSyncControls } from "./LyricSyncControls";
import { useLyricBlur } from "./lyricBlur";
import { BlurView } from "../modules/ambra-activity/src";
import { advanceNativeDot, advanceNativeLetter, lyricClockStep, lyricFontSize, nativeDot, nativeLetter, shouldAdvanceLyricRow, type LyricScrollMotion, type NativeLetter } from "./lyricsAnimation";
import { LyricCell, LyricList, LyricMeasurements, WordLayout, useLyricScroll } from "./useLyricScroll";
import { Icon } from "./Icons";
import { Touchable } from "./Touchable";
import { colors, fonts, radius, space, textSize } from "./theme";

// MaskedView 0.3.2's constructor intersection loses component props with TypeScript 6.
const FadeMask = MaskedView as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;
const sources = { amll: "AMLL TTML DB", "lrc.red": "lrc.red", lrclib: "LRCLIB" };
/** Desktop's blur for groups by distance from the sung line (blurSteps), in points. */
const BLUR_STEPS = [0, 0, 0.8, 1.4, 2];
// CSS `ease`, matching the desktop line and group fades.
const lyricEase = Easing.bezier(0.25, 0.1, 0.25, 1);
// Desktop's change of song (LyricsView.css): the old lyrics drift up and fade while the new ones
// rise into place a beat later, on the app's smooth curve, whichever way the queue moved.
const songEase = Easing.bezier(0.4, 0, 0, 1);
const songEnter = (values: EntryAnimationsValues) => {
  "worklet";
  return {
    initialValues: { opacity: 0.001, transform: [{ translateY: values.targetHeight * 0.06 }] },
    animations: {
      opacity: withDelay(120, withTiming(1, { duration: 500, easing: songEase })),
      transform: [{ translateY: withDelay(120, withTiming(0, { duration: 500, easing: songEase })) }],
    },
  };
};
/** Desktop's lyricsArrive: the new song's rise, without its wait. */
const lyricsArrive = (values: EntryAnimationsValues) => {
  "worklet";
  return {
    initialValues: { opacity: 0.001, transform: [{ translateY: values.targetHeight * 0.06 }] },
    animations: {
      opacity: withTiming(1, { duration: 500, easing: songEase }),
      transform: [{ translateY: withTiming(0, { duration: 500, easing: songEase }) }],
    },
  };
};
const songExit = (values: ExitAnimationsValues) => {
  "worklet";
  return {
    initialValues: { opacity: 1, transform: [{ translateY: 0 }] },
    animations: {
      opacity: withTiming(0, { duration: 450, easing: lyricEase }),
      transform: [{ translateY: withTiming(-values.currentHeight * 0.05, { duration: 500, easing: songEase }) }],
    },
  };
};

/**
 * How often hidden lyrics catch up with the song, once nothing has been touched for HIDDEN_QUIET_MS:
 * a catch-up redraws the lines it passes, a stutter if a touch lands then, so it waits for real idle.
 */
const HIDDEN_FOLLOW_MS = 10_000;
const HIDDEN_QUIET_MS = 8000;
/** `onFollow`: told the position each time hidden lyrics catch up, so the sung line moves at once rather than a thread hop later. */
function useLyricClock(view: SessionView | null, duration: number, offset: number, active: boolean, onFollow: (at: number) => void) {
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [reduced, setReduced] = useState(false);
  const [initial] = useState(() => ({ time: lyricPositionMs(view, sessionViewAge(), duration, offset), wall: Date.now(), end: (duration || 86_400) * 1000 + offset, playing: !!view?.playing && !view.buffering }));
  const time = useSharedValue(initial.time);
  const sample = useSharedValue(initial);
  const initialized = useSharedValue(false);
  const activation = useRef({ shown: false, offset });
  const resyncAbort = useRef<AbortController | null>(null);
  const held = useRef<{ seconds: number; at: number; revision: number } | null>(null);
  const trackId = view?.queue.current?.globalTrackId;
  const [previewRevision, setPreviewRevision] = useState(0);
  const position = useCallback(() => {
    const candidate = held.current;
    // Held only until the view shows the seek: a phone playing it reports it before the server
    // moves on, and after the wait for audio, which this guess would otherwise run ahead of.
    if (candidate && view && Math.abs(view.positionSeconds - candidate.seconds) < 1.5) held.current = null;
    const pending = held.current && held.current.revision === view?.revision && Date.now() - held.current.at < 5000 ? held.current : null;
    return lyricPositionMs(pending && view ? { ...view, positionSeconds: pending.seconds } : view,
      pending ? (Date.now() - pending.at) / 1000 : sessionViewAge(), duration, offset);
  }, [view, duration, offset]);
  useEffect(() => {
    let disposed = false;
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (!disposed) setReduced(value); });
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    const state = AppState.addEventListener("change", state => setForeground(state === "active"));
    return () => { disposed = true; motion.remove(); state.remove(); };
  }, []);
  useEffect(() => {
    const report = { time: position(), wall: Date.now(), end: (duration || 86_400) * 1000 + offset, playing: !!view?.playing && !view.buffering };
    sample.set(report);
    const shown = active && foreground;
    if (shown && (!activation.current.shown || activation.current.offset !== offset)) {
      time.set(report.time);
      initialized.set(false);
    } else if (shown && !report.playing) {
      // Paused, the clock is stopped: a seek or a pause lands at once.
      time.set(report.time);
    }
    activation.current = { shown, offset };
    // The stream's position reports change the view in place; each one corrects the clock.
    return subscribePosition(() => sample.set({ ...report, time: position(), wall: Date.now() }));
  }, [view, duration, offset, position, sample, time, initialized, previewRevision, active, foreground]);
  useEffect(() => {
    if (!active || !foreground) return;
    const abort = new AbortController();
    void refreshLyricPlayback(abort.signal).catch(() => {});
    return () => abort.abort();
  }, [active, foreground]);
  useEffect(() => () => resyncAbort.current?.abort(), []);
  const clock = useFrameCallback(useCallback((info: FrameInfo) => {
    "worklet";
    const report = sample.get();
    const sampled = Math.min(report.end, report.time + (report.playing ? Date.now() - report.wall : 0));
    const next = Math.min(report.end, lyricClockStep(initialized.get() ? time.get() : NaN, sampled, (info.timeSincePreviousFrame ?? 0) / 1000, report.playing));
    // Every row reacts to the clock; a value that didn't move wakes none of them.
    if (next !== time.get() || !initialized.get()) time.set(next);
    initialized.set(true);
  }, [sample, time, initialized]), false);
  // Runs only while playing: paused, nothing moves, so the display isn't kept redrawing.
  const playing = !!view?.playing && !view.buffering;
  useEffect(() => { clock.setActive(active && foreground && playing); return () => clock.setActive(false); }, [clock, active, foreground, playing]);
  // Read through a ref, so a session update doesn't hand every lyric row a new seek handler.
  const latest = useRef({ position, revision: view?.revision ?? 0 });
  useLayoutEffect(() => { latest.current = { position, revision: view?.revision ?? 0 }; });
  const followed = useRef(onFollow);
  useLayoutEffect(() => { followed.current = onFollow; });
  // Hidden, the clock still follows the song now and then, at quiet moments, so opening the lyrics
  // finds them near the sung line rather than moving every line there at once. Seldom: each catch-up
  // redraws the lines it passes, work nobody sees.
  useEffect(() => {
    if (active || !foreground) return;
    let cancel = () => {};
    const follow = () => { cancel = whenQuiet(() => { const at = latest.current.position(); time.set(at); followed.current(at); follow(); }, HIDDEN_FOLLOW_MS, HIDDEN_QUIET_MS); };
    follow();
    return () => cancel();
  }, [active, foreground, time]);
  const preview = useCallback((seconds: number) => {
    held.current = { seconds, at: Date.now(), revision: latest.current.revision };
    const at = latest.current.position();
    time.set(at);
    // The running clock starts from the tapped line too; otherwise its next frame takes the
    // lyrics back to the old line before the seek arrives, and the list turns round mid-glide.
    sample.set({ ...sample.get(), time: at, wall: Date.now() });
    setPreviewRevision(value => value + 1);
  }, [time, sample]);
  const resync = useCallback(async () => {
    resyncAbort.current?.abort();
    const abort = new AbortController();
    resyncAbort.current = abort;
    const playback = await refreshLyricPlayback(abort.signal, true);
    if (!playback) return;
    const fresh = playback.view;
    if (fresh?.queue.current?.globalTrackId !== trackId) return;
    held.current = null;
    const report = { time: lyricPositionMs(fresh, playback.ageSeconds, duration, offset), wall: Date.now(), end: (duration || 86_400) * 1000 + offset, playing: !!fresh?.playing && !fresh.buffering };
    sample.set(report);
    time.set(report.time);
    initialized.set(false);
  }, [trackId, duration, offset, sample, time, initialized]);
  return { time, reduced, running: active && foreground, preview, resync };
}

/** Whether a row's letters move and whether it has been sung, read on the UI thread so a line change re-renders no letters. */
type RowStage = { animate: boolean; past: boolean };

const LetterGlow = memo(function LetterGlow({ text, index, letters, font, stage }: { text: string; index: number; letters: SharedValue<NativeLetter[]>; font: TextStyle; stage: SharedValue<RowStage> }) {
  const glow = useAnimatedStyle(() => ({ opacity: stage.get().animate ? (letters.get()[index]?.glow.value ?? 0) * 0.5 : 0 }));
  const radius = Number(font.fontSize) * 0.18;
  // A text shadow draws only inside its text's frame, so the glow's text gets room to spread on
  // every side, offset back so its letter stays where the plain one is.
  const room = Math.ceil(radius * 2);
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ position: "absolute", top: -room, left: -room, right: -room, bottom: -room }, glow]}><Text accessible={false} maxFontSizeMultiplier={1.4} style={[font, styles.letter, { padding: room, textShadowColor: "white", textShadowRadius: radius, textShadowOffset: { width: 0, height: 0 } }]}>{text}</Text></Animated.View>;
});

type LetterProps = { text: string; index: number; letters: SharedValue<NativeLetter[]>; font: TextStyle; emphasis: boolean; stage: SharedValue<RowStage>; onLayout?: (event: LayoutChangeEvent) => void };

/**
 * A row far from the sung line never moves (its stage can't animate there), so its letters are
 * drawn plain, as the moving ones look at rest: an animated style per letter made building a
 * song's lyrics stall both threads.
 */
const Letter = memo(function Letter({ still, past, ...props }: LetterProps & { still: boolean; past: boolean }) {
  return still
    ? <View accessible={false} onLayout={props.onLayout} style={[styles.glyph, !past && styles.unsung]}><Text accessible={false} maxFontSizeMultiplier={1.4} style={[props.font, styles.letter]}>{props.text}</Text></View>
    : <MovingLetter {...props} />;
});

function MovingLetter({ text, index, letters, font, emphasis, stage, onLayout }: LetterProps) {
  const size = Number(font.fontSize);
  const style = useAnimatedStyle(() => {
    const pose = letters.get()[index];
    const { animate, past } = stage.get();
    return {
      opacity: 0.45 + 0.55 * (animate && pose ? pose.head : past ? 1 : 0),
      transform: [{ translateY: animate && pose ? -pose.lift.value * size : 0 }, { scale: animate && pose ? pose.scale.value : 1 }],
    };
  });
  // Animate compositor layers, leaving font shaping and text-shadow properties static.
  return <Animated.View accessible={false} onLayout={onLayout} style={[styles.glyph, style]}>
    <Text accessible={false} maxFontSizeMultiplier={1.4} style={[font, styles.letter]}>{text}</Text>
    {emphasis && <LetterGlow {...{ text, index, letters, font, stage }} />}
  </Animated.View>;
}

/** A word wider than the line breaks with a hyphen at a guessed syllable and carries on below. */
function Word({ letters, start, trailing, font, shared, stage, reduced, still, past, onLayout }: {
  letters: LyricWord["letters"]; start: number; trailing: string; font: TextStyle; shared: SharedValue<NativeLetter[]>; stage: SharedValue<RowStage>; reduced: boolean;
  /** Its row is too far from the sung line to move (see Letter), and whether it has been sung. */
  still: boolean; past: boolean;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const lineHeight = Number(font.lineHeight);
  const [wrapped, setWrapped] = useState(false);
  const [split, setSplit] = useState<number | null>(null);
  const tops = useRef<number[]>([]);
  // Only a word already found wrapping measures its letters, to see how many fit on the first line.
  const measure = (index: number) => (event: LayoutChangeEvent) => {
    tops.current[index] = event.nativeEvent.layout.y;
    if (tops.current.filter(top => top !== undefined).length < letters.length) return;
    const fit = tops.current.findIndex(top => top > tops.current[0] + lineHeight / 2);
    if (fit > 1) setSplit(hyphenPoint(letters, fit - 1));
  };
  const letter = (item: LyricWord["letters"][number], index: number) => <Letter key={index} text={item.text} index={start + index} letters={shared} font={font} stage={stage} still={still} past={past} emphasis={item.motion.emphasis && !reduced} onLayout={wrapped && split === null ? measure(index) : undefined} />;
  if (split !== null) return <>
    <View style={styles.word} onLayout={onLayout}>{letters.slice(0, split).map(letter)}<Letter text="-" index={start + split - 1} letters={shared} font={font} stage={stage} still={still} past={past} emphasis={false} /></View>
    <View style={styles.lineBreak} />
    <Word letters={letters.slice(split)} start={start + split} {...{ trailing, font, shared, stage, reduced, still, past }} />
  </>;
  return <View style={styles.word} onLayout={event => { onLayout?.(event); if (!wrapped && event.nativeEvent.layout.height > lineHeight * 1.5) setWrapped(true); }}>
    {letters.map(letter)}{!!trailing && <Text accessible={false} maxFontSizeMultiplier={1.4} style={font}>{trailing}</Text>}
  </View>;
}

const Row = memo(function Row({ row, time, fontSize, animate, near, past, plain, reduced, offset, disabled, onSeek, wrapBlock }: {
  row: LyricRow; time: SharedValue<number>; fontSize: number; animate: boolean; past: boolean; plain: boolean; reduced: boolean; offset: number; disabled: boolean; onSeek: (seconds: number) => void;
  /** Close enough to the sung line to animate once running: its letters are built to move. */
  near: boolean;
  /** The block whose scroll follows this lead line's wrapped rows. */
  wrapBlock?: number;
}) {
  const letters = useSharedValue(row.words.flatMap(word => word.letters.map(letter => nativeLetter(letter.motion))));
  const runs = useMemo(() => lyricWordRuns(row.words), [row.words]);
  // Where each word's letters start in the row's shared letter list.
  const starts = useMemo(() => runs.map((_, index) => runs.slice(0, index).reduce((sum, run) => sum + run.letters.length, 0)), [runs]);
  const stage = useSharedValue<RowStage>({ animate, past });
  useEffect(() => { stage.set({ animate, past }); }, [animate, past, stage]);
  const recordWord = useContext(WordLayout);
  const last = useSharedValue({ time: NaN, moving: true });
  // A provider retry may replace text/timings under the same row ID. Reset its physics when content changes.
  useEffect(() => {
    letters.set(row.words.flatMap(word => word.letters.map(letter => nativeLetter(letter.motion))));
    last.set({ time: NaN, moving: true });
  }, [row.words, reduced, letters, last]);
  // Lit until it hands on to the next line (desktop's rowHandoff), not past it beside that line.
  const timing = useMemo(() => ({ startMs: row.line.startMs, endMs: row.until === Infinity ? row.line.endMs : Math.min(row.line.endMs ?? Infinity, row.until) }), [row.line, row.until]);
  const frame = useFrameCallback(useCallback((info: FrameInfo) => {
    "worklet";
    const at = time.get();
    const previous = last.get();
    const seconds = Math.min(0.05, (info.timeSincePreviousFrame ?? 16.67) / 1000);
    const active = lyricActive(timing, at);
    const { snap, advance } = shouldAdvanceLyricRow(previous, at, active, seconds);
    if (!advance) { last.set({ time: at, moving: false }); return; }
    let moving = false;
    letters.modify(values => {
      for (const letter of values) moving = advanceNativeLetter(letter, at, active, seconds, snap, reduced) || moving;
      return values;
    });
    last.set({ time: at, moving });
  }, [time, last, timing, letters, reduced]), false);
  useEffect(() => { frame.setActive(animate && !plain && row.words.length > 0); return () => frame.setActive(false); }, [frame, animate, plain, row.words.length]);
  const font = useMemo<TextStyle>(() => ({
    fontFamily: fonts.sans, fontSize: row.kind === "background" ? fontSize * 0.72 : row.kind === "romanization" ? 16 : fontSize,
    fontWeight: row.kind === "lead" ? 600 : row.kind === "background" ? 500 : 400,
    fontVariationSettings: { wght: row.kind === "lead" ? 650 : row.kind === "background" ? 500 : 400 },
    fontStyle: row.kind === "romanization" ? "italic" : "normal",
    lineHeight: row.kind === "romanization" ? 24 : Math.round((row.kind === "background" ? fontSize * 0.72 : fontSize) * 1.27),
    letterSpacing: row.kind === "romanization" ? 0 : -fontSize * (row.kind === "background" ? 0.02 : 0.035),
    includeFontPadding: false,
    textAlign: row.alternate ? "right" : "left",
    color: plain ? "rgba(255,255,255,0.92)" : "rgba(255,255,255,0.72)",
  }), [fontSize, row.kind, row.alternate, plain]);
  const intensity = useSharedValue(plain ? 0.92 : 0.72);
  useAnimatedReaction(() => plain ? 0.92 : lyricActive(timing, time.get()) ? 1 : 0.72, (next, previous) => {
    if (next !== previous) intensity.set(withTiming(next, { duration: reduced ? 150 : 400, easing: lyricEase }));
  });
  const colorStyle = useAnimatedStyle(() => ({ opacity: intensity.get() }));
  const content = <>
    {!!row.singer && <Text style={styles.singer}>{row.singer}</Text>}
    {row.words.length && !plain ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.words, row.alternate && styles.alternate]}>
      {runs.map((word, index) => word.break ? <View key={index} style={styles.lineBreak} />
        : <Word key={`${index}-${fontSize}`} letters={word.letters} start={starts[index]} trailing={word.trailing} shared={letters} {...{ font, stage, reduced, past }} still={!near} onLayout={wrapBlock === undefined ? undefined : event => recordWord(wrapBlock, index, event.nativeEvent.layout.y, word.letters[0]?.motion.segment.startMs ?? null, font.lineHeight ?? fontSize * 1.27)} />)}
    </View> : <Animated.View style={colorStyle}><Text accessible={false} maxFontSizeMultiplier={1.4} style={[font, styles.letter]}>{row.line.text || "\u00a0"}</Text></Animated.View>}
  </>;
  const style = row.kind === "lead" ? undefined : { marginTop: row.kind === "background" ? 10 : 9 };
  const seekable = !disabled && !plain && row.kind !== "romanization" && row.line.startMs !== null;
  return seekable
    ? <Touchable accessibilityRole="button" accessibilityLabel={row.line.text} accessibilityHint="Play from this lyric" scale={0.985} onPress={() => onSeek(lyricSeekSeconds(row.line.startMs!, offset))} style={style}>{content}</Touchable>
    : <View accessible accessibilityRole="text" accessibilityLabel={row.line.text} style={style}>{content}</View>;
});

function PauseDot({ index, block, time, reduced, running }: { index: number; block: Extract<LyricBlock, { kind: "pause" }>; time: SharedValue<number>; reduced: boolean; running: boolean }) {
  const dot = useSharedValue(nativeDot());
  const { startMs, endMs } = block;
  const frame = useFrameCallback(useCallback((info: FrameInfo) => {
    "worklet";
    dot.modify(state => { advanceNativeDot(state, index, time.get(), startMs, endMs, Math.min(0.05, (info.timeSincePreviousFrame ?? 16.67) / 1000), reduced); return state; });
  }, [dot, index, time, startMs, endMs, reduced]), false);
  useEffect(() => { frame.setActive(running); return () => frame.setActive(false); }, [frame, running]);
  const style = useAnimatedStyle(() => ({ opacity: dot.get().opacity, transform: [{ translateX: dot.get().x }, { translateY: dot.get().y }, { scale: dot.get().scale }] }));
  return <Animated.View style={[styles.dot, style]} />;
}

function useRippleStyle(index: number, motion: SharedValue<LyricScrollMotion>, followingUI: SharedValue<boolean>, reduced: boolean) {
  return useAnimatedStyle(() => {
    const state = motion.get();
    const ripple = state.ripples[index];
    if (!ripple) return { transform: [{ translateY: 0 }] };
    return { transform: [{ translateY: (!followingUI.get() || reduced || ripple.epoch < 0 ? 0 : state.offset - ripple.value) + ripple.gap }] };
  });
}

function Credits({ lyrics, plain, motion, followingUI, reduced, index }: { lyrics: TrackLyrics; plain: boolean; motion: SharedValue<LyricScrollMotion>; followingUI: SharedValue<boolean>; reduced: boolean; index: number }) {
  const style = useRippleStyle(index, motion, followingUI, reduced);
  return <Animated.View style={[styles.credits, style]}><Text style={styles.credit}>{plain ? "Lyrics" : lyrics.hasWordSync ? "Word-synced lyrics" : "Line-synced lyrics"}</Text>{lyrics.source && <Text style={styles.source}>Lyrics from {sources[lyrics.source]}</Text>}</Animated.View>;
}

// Only the distance to the sung line (clamped where the look stops changing) and which side
// it's on reach each group, so a line change re-renders the few groups whose look changes.
const Group = memo(function Group({ block, index, distance, side, following, time, fontSize, plain, reduced, running, offset, disabled, onSeek, scrollMotion, followingUI, blurred }: {
  block: LyricBlock; index: number; distance: number; side: -1 | 0 | 1; following: boolean; time: SharedValue<number>; fontSize: number; plain: boolean; reduced: boolean; running: boolean; offset: number; disabled: boolean; onSeek: (seconds: number) => void;
  /** Lines away from the sung one are blurred by how far they are, as on desktop. */
  blurred: boolean;
  scrollMotion: SharedValue<LyricScrollMotion>; followingUI: SharedValue<boolean>;
}) {
  const fade = useSharedValue(0.38);
  const rippleStyle = useRippleStyle(index, scrollMotion, followingUI, reduced);
  useAnimatedReaction(() => {
    const active = block.kind === "lines" && block.rows.some(row => lyricActive(row.line, time.get()));
    return plain ? 1 : !following ? 0.75 : active || side === 0 ? 1 : side < 0 ? 0.28 : Math.max(0.24, 0.72 - distance * 0.13);
  }, (target, previous) => {
    if (target !== previous) fade.set(withTiming(target, { duration: reduced ? 150 : 500, easing: lyricEase }));
  });
  const style = useAnimatedStyle(() => ({ opacity: fade.get() }));
  // A break's dots keep animating until they've faded out.
  if (block.kind === "pause") return <Animated.View accessible={side === 0} accessibilityLabel="Instrumental break" style={[styles.pause, style, rippleStyle]}><View style={styles.dots}>{[0, 1, 2].map(dotIndex => <PauseDot key={dotIndex} index={dotIndex} {...{ block, time, reduced }} running={running && distance <= 1} />)}</View></Animated.View>;
  const blur = blurred && following && side !== 0 ? BLUR_STEPS[distance] : 0;
  const rows = block.rows.map((row, rowIndex) => <Row key={row.id} {...{ row, time, fontSize, plain, reduced, offset, disabled, onSeek }} animate={running && distance <= 2} near={distance <= 2} past={side < 0} wrapBlock={rowIndex === 0 && row.kind === "lead" ? index : undefined} />);
  // iOS blurs through its own view, kept even at no blur so a line change never rebuilds the group.
  return <Animated.View style={[styles.group, style, rippleStyle, !BlurView && blur ? { filter: [{ blur }] } : null]}>{BlurView ? <BlurView radius={blur}>{rows}</BlurView> : rows}</Animated.View>;
});

function LyricLines({ lyrics, view, duration, active, height, disabled, onSeek, retry, sync }: { lyrics: TrackLyrics; view: SessionView | null; duration: number; active: boolean; height: number; disabled: boolean; onSeek: (seconds: number) => void; retry: () => void; sync: ReturnType<typeof useLyricSync> }) {
  const { width } = useWindowDimensions();
  const fontSize = lyricFontSize(width);
  const blocks = useMemo(() => lyricBlocks(lyrics), [lyrics]);
  const plain = lyrics.sync === "none" || sync.value.unsynced;
  const [focus, setFocus] = useState(() => plain ? -1 : focusBlock(lyrics, blocks, lyricPositionMs(view, sessionViewAge(), duration, lyrics.offsetMs)));
  const { time, reduced, running, preview, resync } = useLyricClock(view, duration, lyrics.offsetMs, active, at => { if (!plain) setFocus(focusBlock(lyrics, blocks, at)); });
  // Only line changes cross to React; the display-rate clock and letter physics stay on the UI thread.
  useAnimatedReaction(() => plain ? -1 : focusBlock(lyrics, blocks, time.get()), (next, previous) => {
    if (next !== previous) scheduleOnRN(setFocus, next);
  });
  // Shown again, the sung line is found in this render: the clock's own catch-up comes a render late, after the
  // list has already jumped to the line it was hidden at, and the list then glided every line between.
  const [wasRunning, setWasRunning] = useState(running);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (running && !plain) setFocus(focusBlock(lyrics, blocks, lyricPositionMs(view, sessionViewAge(), duration, lyrics.offsetMs)));
  }
  const [following, setFollowing] = useState(true);
  // Opened mid-song, every line down to the sung one is laid out at once: starting the list at
  // that line left the ones above to arrive in batches, each moving everything on screen.
  const [startAt] = useState(() => focus > 2 ? focus : undefined);
  const { list: listRef, motion: scrollMotion, followingUI, record, recordWord, contentSize, failed, realign, glide, aligned } = useLyricScroll({ blocks, focus, time, height, fontSize, running, following, reduced, plain });
  const seek = useRef(onSeek);
  useEffect(() => { seek.current = onSeek; }, [onSeek]);
  const resume = useCallback(() => { setFollowing(true); realign(); }, [realign]);
  const syncPlayback = useCallback(async () => { resume(); try { await resync(); } finally { resume(); } }, [resync, resume]);
  const lineSeek = useCallback((seconds: number) => {
    preview(seconds);
    // The tapped line is the one to centre now, before the clock's next frame says so; otherwise
    // the list goes back to the line that was playing first and only then on to this one.
    if (!plain) setFocus(focusBlock(lyrics, blocks, seconds * 1000 + lyrics.offsetMs));
    glide();
    setFollowing(true);
    seek.current(seconds);
  }, [preview, plain, lyrics, blocks, glide]);
  const blurred = useLyricBlur() && !plain && !reduced;
  // Only the lines near the sung one animate, so only they hear the clock start or stop.
  const renderItem = useCallback(({ item, index }: { item: LyricBlock; index: number }) => { const distance = Math.min(4, Math.abs(index - focus)); return <Group block={item} {...{ index, following, time, fontSize, plain, reduced, disabled, scrollMotion, followingUI, blurred, distance }} running={running && distance <= 2} side={index < focus ? -1 : index === focus ? 0 : 1} offset={lyrics.offsetMs} onSeek={lineSeek} />; }, [focus, following, time, fontSize, plain, reduced, running, disabled, lyrics.offsetMs, lineSeek, scrollMotion, followingUI, blurred]);
  const contentStyle = useMemo(() => ({ paddingHorizontal: 26, paddingTop: plain ? 24 : height * 0.43, paddingBottom: plain ? 90 : height * 0.57 }), [plain, height]);
  // Opened mid-song, rows settle into place for a moment; they fade in once the list sits at the sung line.
  const revealed = useSharedValue(startAt === undefined ? 1 : 0);
  useAnimatedReaction(() => aligned.get(), done => { if (done) revealed.set(withTiming(1, { duration: 220 })); });
  useEffect(() => {
    // In case alignment never comes (paused before the first line, plain lyrics), show them anyway.
    const timer = setTimeout(() => revealed.set(withTiming(1, { duration: 220 })), 1200);
    return () => clearTimeout(timer);
  }, [revealed]);
  const revealStyle = useAnimatedStyle(() => ({ opacity: revealed.get() }));
  return <View style={styles.fill}>
    <Animated.View style={[styles.fill, revealStyle]}>
    <FadeMask style={styles.fill} maskElement={<LinearGradient colors={["transparent", "black", "black", "transparent"]} locations={[0, 0.14, 0.82, 1]} style={StyleSheet.absoluteFill} />}>
      <LyricMeasurements record={record} recordWord={recordWord}><LyricList ref={listRef} scrollsToTop={false} data={blocks} keyExtractor={block => block.id} renderItem={renderItem} strictMode CellRendererComponent={LyricCell} style={styles.fill} contentContainerStyle={contentStyle} showsVerticalScrollIndicator={false} initialNumToRender={startAt === undefined ? 6 : startAt + 6} maxToRenderPerBatch={5} windowSize={5} removeClippedSubviews={false} scrollEventThrottle={16} onContentSizeChange={contentSize}
        onScrollBeginDrag={() => { if (!plain) setFollowing(false); }}
        onScrollToIndexFailed={failed}
        ListHeaderComponent={plain ? <View style={styles.plainNote}><Text style={styles.credit}>Lyrics aren’t time-synced.</Text>{needsLyricsRetry(lyrics) && <Touchable onPress={retry} scale={0.97}><Text style={styles.retryText}>Check for synced lyrics</Text></Touchable>}</View> : undefined}
        ListFooterComponent={<Credits {...{ lyrics, plain, followingUI, reduced }} motion={scrollMotion} index={blocks.length - 1} />}
      /></LyricMeasurements>
    </FadeMask>
    </Animated.View>
    <LyricSyncControls timed={lyrics.sync !== "none"} source={sync.source} using={lyrics.source} onSource={source => { sync.chooseSource(source); resume(); }} value={sync.value} loaded={sync.loaded} error={sync.error} {...{ following, plain, height }} playing={!!view?.playing && !view.buffering} onResume={resume} onResync={syncPlayback} onNudge={delta => { sync.update(value => nudgeLyricSync(value, delta)); resume(); }} onReset={() => { sync.reset(); resume(); }} onToggle={() => { sync.update(value => ({ ...value, unsynced: !value.unsynced })); resume(); }} />
  </View>;
}

export function LyricsView({ track, view, active, height, disabled, onSeek }: { track: Track | null; view: SessionView | null; active: boolean; height: number; disabled: boolean; onSeek: (seconds: number) => void }) {
  const result = useLyrics(track, active, useLyricSource(track?.globalId ?? ""));
  const sync = useLyricSync(track, result.lyrics ?? null);
  const shiftMs = sync.value.correctionMs + sync.globalMs;
  const lyrics = useMemo(() => result.lyrics && shiftMs ? { ...result.lyrics, offsetMs: result.lyrics.offsetMs + shiftMs } : result.lyrics, [result.lyrics, shiftMs]);
  // Lyrics (or a message) that had to load rise in over the loading text, as on desktop; ones
  // already loaded arrive with the song.
  const [late, setLate] = useState<string | null>(null);
  if (track && result.loading && late !== track.globalId) setLate(track.globalId);
  if (!(lyrics?.status === "lyrics" && lyrics.lines.length) && !active && !result.lyrics && !result.error) return null;
  // Between songs the old lyrics drift up and away while the new ones rise into place.
  return <View style={styles.fill}>
    <Animated.View key={track?.globalId ?? "none"} entering={songEnter} exiting={songExit} style={StyleSheet.absoluteFill}>
      <Animated.View key={result.loading ? "loading" : "loaded"} entering={!result.loading && late === track?.globalId ? lyricsArrive : undefined} style={styles.fill}>
        {lyrics?.status === "lyrics" && lyrics.lines.length
          ? <LyricLines key={result.key} lyrics={lyrics} view={view} duration={view?.duration || track?.durationSeconds || 0} {...{ active, height, disabled, onSeek, sync }} retry={result.retry} />
          : <LyricsMessage track={track} result={result} />}
      </Animated.View>
    </Animated.View>
  </View>;
}

function LyricsMessage({ track, result }: { track: Track | null; result: ReturnType<typeof useLyrics> }) {
  const instrumental = result.lyrics?.status === "instrumental";
  return <View style={styles.message}>
    {result.loading ? <ActivityIndicator color={colors.text} accessibilityLabel="Finding lyrics" /> : <Icon name="lyrics" size={30} color={colors.secondary} />}
    <Text style={styles.messageTitle}>{!track ? "Choose a song" : result.loading ? "Finding lyrics…" : instrumental ? "Instrumental" : result.error ? "Lyrics couldn’t load" : "No lyrics for this song yet"}</Text>
    <Text style={styles.messageDetail}>{instrumental ? "No vocals in this track." : result.error || (!track ? "Your lyrics will appear here." : " ")}</Text>
    {!!track && !result.loading && !instrumental && <Touchable accessibilityRole="button" accessibilityLabel="Retry lyrics" onPress={result.retry} scale={0.96} style={styles.retry}><Text style={styles.retryText}>Try again</Text></Touchable>}
  </View>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  group: { marginBottom: 32 },
  glyph: { transformOrigin: "50% 80%" },
  // A still letter as a moving one shows at rest (MovingLetter), unsung.
  unsung: { opacity: 0.45 },
  letter: { color: colors.text },
  words: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline" },
  alternate: { justifyContent: "flex-end" },
  word: { flexDirection: "row", flexWrap: "wrap", maxWidth: "100%" },
  lineBreak: { width: "100%", height: 0 },
  // Takes no room in the layout: rows below make space for the dots with a transform (openLyricPause).
  pause: { height: 0, overflow: "visible" },
  singer: { color: "rgba(255,255,255,0.6)", fontFamily: fonts.sans, fontSize: textSize.micro, lineHeight: 16.5, marginTop: 10, marginBottom: 5 },
  dots: { flexDirection: "row", alignItems: "center", gap: 11, height: 26, paddingHorizontal: 2 },
  dot: { width: 11, height: 11, borderRadius: 6, backgroundColor: colors.text },
  credits: { marginTop: 30, gap: space.xs },
  credit: { color: "rgba(255,255,255,0.6)", fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 18 },
  source: { color: "rgba(255,255,255,0.4)", fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 17 },
  plainNote: { gap: space.md, marginBottom: 26 },
  resume: { position: "absolute", bottom: 8, alignSelf: "center", minHeight: 42, paddingHorizontal: 17, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: "#454545", backgroundColor: "rgba(22,22,22,0.94)", flexDirection: "row", alignItems: "center", gap: space.sm },
  resumeText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "500" },
  message: { flex: 1, alignItems: "flex-start", justifyContent: "center", paddingHorizontal: 30, gap: 18 },
  messageTitle: { color: "rgba(255,255,255,0.85)", fontFamily: fonts.sans, fontWeight: "600", fontSize: textSize.display, lineHeight: 35.5, letterSpacing: -0.98 },
  messageDetail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 21 },
  retry: { minHeight: 42, borderRadius: radius.pill, paddingHorizontal: 20, justifyContent: "center", backgroundColor: "rgba(255,255,255,0.12)" },
  retryText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "500" },
});
