import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { FlatList, View, type FlatListProps } from "react-native";
import Animated, { scrollTo, useAnimatedReaction, useAnimatedRef, useFrameCallback, useScrollOffset, useSharedValue, type FrameInfo, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { advanceLyricScrollMotion, estimatedCell, lyricRipple, lyricSlotsSettled, openLyricPause, lyricScrollSettled, lyricScrollTarget, type LyricScrollGoal, type LyricScrollMotion } from "./lyricsAnimation";
import type { LyricBlock } from "./lyricsModel";

// Use RN's cell renderer API so measured content coordinates include wrapping and singer labels.
/** The room an instrumental break's dots take while it plays. */
export const PAUSE_SLOT = 56;
export const LyricList = Animated.createAnimatedComponent(FlatList<LyricBlock>);
const CellLayout = createContext<(index: number, top: number | null, height: number) => void>(() => {});
type WordRecorder = (block: number, word: number, top: number, startMs: number | null, lineHeight: number) => void;
/** Where each word of a block's lead line landed, for following a wrapped line row by row. */
export const WordLayout = createContext<WordRecorder>(() => {});
type WrapStep = { startMs: number; offset: number };
type CellProps = ComponentProps<NonNullable<FlatListProps<LyricBlock>["CellRendererComponent"]>>;
export const LyricCell = memo(function LyricCell({ index, children, onLayout, onFocusCapture, style }: CellProps) {
  const record = useContext(CellLayout);
  useEffect(() => () => record(index, null, 0), [index, record]);
  return <View style={style} onFocusCapture={onFocusCapture} onLayout={event => {
    onLayout?.(event);
    const { y, height } = event.nativeEvent.layout;
    record(index, y, height);
  }}>{children}</View>;
});
export function LyricMeasurements({ record, recordWord, children }: { record: (index: number, top: number | null, height: number) => void; recordWord: WordRecorder; children: ReactNode }) {
  return <CellLayout.Provider value={record}><WordLayout.Provider value={recordWord}>{children}</WordLayout.Provider></CellLayout.Provider>;
}

/** Desktop's rule: each later visual row of a wrapped line, where it starts being sung and how far below the first it sits. */
function wrapSteps(words: Map<number, { top: number; startMs: number | null }>, lineHeight: number): WrapStep[] {
  const ordered = [...words.entries()].sort(([left], [right]) => left - right).map(([, word]) => word);
  const steps: WrapStep[] = [];
  const firstTop = ordered[0]?.top ?? 0;
  let lastTop = firstTop;
  for (const word of ordered) {
    if (word.top <= lastTop + lineHeight / 2 || word.startMs === null) continue;
    lastTop = word.top;
    steps.push({ startMs: word.startMs, offset: word.top - firstTop });
  }
  return steps;
}

export function useLyricScroll({ blocks, focus, time, height, fontSize, running, following, reduced, plain }: {
  blocks: LyricBlock[]; focus: number; time: SharedValue<number>; height: number; fontSize: number; running: boolean; following: boolean; reduced: boolean; plain: boolean;
}) {
  const list = useAnimatedRef<FlatList<LyricBlock>>();
  const nativeOffset = useScrollOffset(list);
  const goal = useSharedValue<LyricScrollGoal>({ offset: 0, focus: -1, origin: -1, epoch: 0, snap: true });
  // Reserve the opening break before the first paint, including on a cached skip.
  const [initialMotion] = useState<LyricScrollMotion>(() => ({
    offset: 0,
    ripples: blocks.map((_, index) => ({ ...lyricRipple(), ...(blocks[focus]?.kind === "pause" && index > focus ? { gap: PAUSE_SLOT, slot: { value: PAUSE_SLOT, velocity: 0 } } : {}) })),
  }));
  const motion = useSharedValue(initialMotion);
  const appliedEpoch = useSharedValue(-1);
  /** Where the list was last scrolled to while following. */
  const scrolled = useSharedValue(-1);
  /** Whether the list has been put at the sung line once. */
  const aligned = useSharedValue(false);
  const followingUI = useSharedValue(following && !plain);
  const measure = useRef(new Map<number, { top: number; height: number }>());
  const content = useRef(0);
  const target = useRef({ index: -1, attempts: 0, epoch: 0, previousFocus: -1, previousOffset: 0, force: true });
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A wrapped word-timed line is followed one visual row at a time as it is sung, as on desktop:
  // the scroll moves down by a row when the singing reaches it.
  const words = useRef(new Map<number, Map<number, { top: number; startMs: number | null }>>());
  const wraps = useSharedValue<Record<number, WrapStep[]>>({});
  const focusUI = useSharedValue(focus);
  useEffect(() => { focusUI.set(focus); }, [focus, focusUI]);
  const pauses = useMemo(() => blocks.map(block => block.kind === "pause"), [blocks]);
  useAnimatedReaction(() => focusUI.get(), next => {
    motion.modify(state => { openLyricPause(state, pauses, next, PAUSE_SLOT); return state; });
  }, [pauses]);
  // Kept with the line it belongs to, so a line change never borrows the last line's offset.
  const [wrap, setWrap] = useState({ focus: -1, offset: 0 });
  const showWrap = useCallback((key: string) => {
    const [line, offset] = key.split(":").map(Number);
    setWrap({ focus: line, offset });
  }, []);
  useAnimatedReaction(() => {
    const line = focusUI.get();
    const steps = wraps.get()[line];
    const at = time.get();
    let offset = 0;
    if (steps) for (const step of steps) if (at >= step.startMs) offset = step.offset;
    return `${line}:${offset}`;
  }, (next, previous) => { if (next !== previous) scheduleOnRN(showWrap, next); });
  // A mount reports every word separately. Sort each line and send its wrap
  // points to the UI thread only once per layout frame.
  const pending = useRef(new Map<number, number>());
  const wrapFrame = useRef(0);
  useEffect(() => () => { cancelAnimationFrame(wrapFrame.current); wrapFrame.current = 0; }, []);
  const recordWord = useCallback<WordRecorder>((block, word, top, startMs, lineHeight) => {
    const measured = words.current.get(block) ?? new Map<number, { top: number; startMs: number | null }>();
    words.current.set(block, measured);
    measured.set(word, { top, startMs });
    pending.current.set(block, lineHeight);
    if (wrapFrame.current) return;
    wrapFrame.current = requestAnimationFrame(() => {
      wrapFrame.current = 0;
      const updates: Record<number, WrapStep[]> = {};
      for (const [index, height] of pending.current) updates[index] = wrapSteps(words.current.get(index)!, height);
      pending.current.clear();
      wraps.modify(all => { "worklet"; return Object.assign(all, updates); });
    });
  }, [wraps]);
  const latest = useRef({ focus, height, fontSize, running, following, reduced, plain, blocks, wrap });
  useEffect(() => { latest.current = { focus, height, fontSize, running, following, reduced, plain, blocks, wrap }; });
  useEffect(() => { followingUI.set(following && !plain); }, [following, plain, followingUI]);
  const frame = useFrameCallback(useCallback((info: FrameInfo) => {
    "worklet";
    const next = goal.get();
    if (next.focus < 0) return;
    const following = followingUI.get();
    if (following && appliedEpoch.get() === next.epoch && lyricScrollSettled(motion.get(), next)) return;
    if (!following && appliedEpoch.get() === -1 && motion.get().offset === nativeOffset.get() && lyricSlotsSettled(motion.get())) return;
    // The real scroll glides with the wave's leading line; each line's transform carries its lag.
    // Advance every line in the same UI frame, without waiting for scroll events.
    motion.modify(state => {
      advanceLyricScrollMotion(state, next, info.timestamp, Math.min(0.1, (info.timeSincePreviousFrame ?? 16.67) / 1000), nativeOffset.get(), following, reduced);
      return state;
    });
    if (!following) { appliedEpoch.set(-1); scrolled.set(-1); return; }
    const offset = motion.get().offset;
    if (appliedEpoch.get() !== next.epoch) {
      appliedEpoch.set(next.epoch);
      if (!aligned.get()) aligned.set(true);
    }
    if (offset !== scrolled.get()) {
      scrollTo(list, 0, offset, false);
      scrolled.set(offset);
    }
  }, [goal, nativeOffset, followingUI, motion, appliedEpoch, scrolled, reduced, list, aligned]), false);
  useEffect(() => { frame.setActive(running && !plain); return () => frame.setActive(false); }, [frame, running, plain]);

  /** Where the hidden list was last kept, so lines measuring themselves don't scroll it again. */
  const hiddenAt = useRef(NaN);
  const align = useCallback(() => {
    const state = latest.current;
    if (state.plain || !state.following || state.focus < 0) return;
    const offsetAt = (top: number) => {
      const block = state.blocks[state.focus];
      const anchor = block.kind === "pause" ? 12 : state.fontSize * 1.27 / 2 + (block.rows[0]?.singer ? 31 : 0);
      const wrapped = block.kind === "pause" || state.wrap.focus !== state.focus ? 0 : state.wrap.offset;
      return lyricScrollTarget(top, anchor + wrapped, state.height, content.current);
    };
    if (!state.running) {
      // Hidden, the list keeps to the sung line at once, so opening it finds that line in place.
      const cell = measure.current.get(state.focus);
      const offset = cell ? offsetAt(cell.top) : NaN;
      if (cell && offset !== hiddenAt.current) list.current?.scrollToOffset({ offset, animated: false });
      hiddenAt.current = offset;
      return;
    }
    // A distant line isn't laid out yet: the list glides toward where it should be, which brings
    // it into the list's window, and once it's measured the glide carries on to its exact place.
    const cell = measure.current.get(state.focus) ?? estimatedCell(measure.current, state.focus);
    if (!cell) {
      if (target.current.index !== state.focus) {
        target.current.attempts = 0;
        if (retry.current) clearTimeout(retry.current);
        retry.current = null;
      }
      target.current.index = state.focus;
      if (retry.current || target.current.attempts >= 40) return;
      // Let FlatList render the distant row before the ripple controller claims the scroll offset.
      goal.set({ offset: 0, focus: -1, origin: -1, epoch: -1, snap: true });
      list.current?.scrollToIndex({ index: state.focus, animated: false, viewPosition: 0.43 });
      return;
    }
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
    const next = offsetAt(cell.top);
    const last = target.current;
    if (!last.force && next === last.previousOffset && state.focus === last.previousFocus && last.epoch > 0) return;
    const direction = Math.sign(next - last.previousOffset);
    const origin = last.previousFocus < 0 ? state.focus : direction >= 0 ? Math.min(last.previousFocus, state.focus) : Math.max(last.previousFocus, state.focus);
    goal.set({ offset: next, focus: state.focus, origin, epoch: ++last.epoch, snap: last.force || last.epoch === 1 || state.reduced });
    last.force = false;
    last.previousFocus = state.focus;
    last.previousOffset = next;
    last.index = state.focus;
    last.attempts = 0;
  }, [goal, list]);
  // Lines report their size one by one as a frame lays out; aiming after each one sent the list
  // toward guesses that bounced around before the sung line was measured. Aim once per frame.
  const alignFrame = useRef(0);
  const alignSoon = useCallback(() => {
    if (!alignFrame.current) alignFrame.current = requestAnimationFrame(() => { alignFrame.current = 0; align(); });
  }, [align]);
  useEffect(() => () => { cancelAnimationFrame(alignFrame.current); alignFrame.current = 0; }, []);
  const record = useCallback((index: number, top: number | null, height: number) => {
    if (top === null) { measure.current.delete(index); return; }
    measure.current.set(index, { top, height });
    alignSoon();
  }, [alignSoon]);
  const contentSize = useCallback((_width: number, height: number) => { content.current = height; alignSoon(); }, [alignSoon]);
  useEffect(() => { if (running) { target.current.force = true; hiddenAt.current = NaN; } }, [running]);
  useEffect(() => {
    const paint = requestAnimationFrame(align);
    return () => cancelAnimationFrame(paint);
  }, [focus, height, fontSize, running, following, reduced, wrap, align]);
  // Returning from browsing glides from where the list was left to the sung line.
  useEffect(() => { if (!following) target.current.previousFocus = -1; }, [following]);
  useEffect(() => () => { if (retry.current) clearTimeout(retry.current); }, []);
  const failed = useCallback((info: { index: number; averageItemLength: number }) => {
    if (!latest.current.running || !latest.current.following || target.current.index !== info.index || target.current.attempts++ >= 40) return;
    list.current?.scrollToOffset({ offset: Math.max(0, info.averageItemLength * info.index - latest.current.height * 0.43), animated: false });
    if (retry.current) clearTimeout(retry.current);
    retry.current = setTimeout(() => { retry.current = null; align(); }, 120);
  }, [list, align]);
  const realign = useCallback(() => {
    target.current.attempts = 0;
    target.current.previousFocus = -1;
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
    requestAnimationFrame(align);
  }, [align]);
  /** A tapped line is moved to from where the list was scrolled, not jumped to. */
  const glide = useCallback(() => { target.current.force = false; }, []);
  return { list, motion, followingUI, record, recordWord, contentSize, failed, realign, glide, aligned };
}
