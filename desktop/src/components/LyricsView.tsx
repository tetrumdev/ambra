import { moveMenuFocus } from "../design-system/menuNavigation";
import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { LyricAnnotation, LyricLine, LyricsSource, TrackLyrics } from "../types/lyrics";
import { lyricsSources, needsLyricsRetry } from "../types/lyrics";
import type { Track } from "../types/music";
import { useLyricsHeldForSkip, type PlaybackClock } from "../utils/playbackClock";
import type { LyricMotion } from "../utils/preferences";
import { cachedLyrics, loadLyrics } from "../utils/lyricsCache";
import { LARGE_SHIFT_MS, recordSyncSample } from "../utils/lyricsAutoTuning";
import { detectLyricOffset, firstAutoSyncNotice, lyricAutoSyncKey, storedLyricEvidence, storedLyricOffset } from "../utils/lyricsOffset";
import { subscribeLocalStorage } from "../utils/storageEvents";
import {
  lyricSyncKey,
  lyricSyncOverride,
  MAX_CORRECTION_MS,
  saveLyricSyncOverride,
  type LyricSyncOverride,
} from "../utils/lyricsSyncOverrides";
import {
  detailedLine,
  lineHandoffs,
  rowHandoff,
  lyricActive,
  sweepSegments,
} from "../utils/lyricsTiming";
import {
  advanceSpring,
  animateDot,
  animateLetter,
  DOT_EXIT_MS,
  dotMotion,
  letterHead,
  letterMotion,
  releasing,
  restLetter,
  RIPPLE_MAX_LINES,
  RIPPLE_STAGGER_MS,
  rippleSpring,
} from "../utils/lyricsMotion";
import { lyricDisplayLine } from "../utils/lyricTypography";
import "./LyricsView.css";
import "./TrackMenus.css";
import { useReducedMotion } from "../utils/reducedMotion";
import { createFrameScheduler } from "../utils/frameRate";
import { expressiveMotion, motion } from "../utils/motion";

type LyricsViewProps = {
  track: Track | undefined;
  clock: PlaybackClock;
  playing: boolean;
  compact?: boolean;
  onSeek?: (seconds: number) => void;
  motion?: LyricMotion;
  autoSync?: boolean;
  /** Added to every song's timing, for a delay in the output itself (Settings → Lyrics offset). */
  globalOffsetMs?: number;
  /** False while the view fades out behind the cover; the lyrics hold still meanwhile. */
  shown?: boolean;
  /** Hidden because the song's vocals are over, or returning on its own as the next song starts, so the fade drifts slowly. */
  resting?: boolean;
  /** The previous song's lyrics, drifting away as the next song's arrive. */
  leaving?: boolean;
  /** Leaving with the next song's lyrics shown over it, which take the pointer in its place. */
  covered?: boolean;
  /** This song's lyrics are replacing another's on screen. */
  arriving?: boolean;
};

type Row = {
  id: string;
  line: LyricLine;
  kind: "lead" | "background" | "romanization";
  language?: string | null;
};

function annotationLine(
  annotation: LyricAnnotation,
  parent: LyricLine,
): LyricLine {
  const starts = annotation.segments.flatMap((segment) =>
    segment.startMs === null ? [] : [segment.startMs],
  );
  const ends = annotation.segments.flatMap((segment) =>
    segment.endMs === null ? [] : [segment.endMs],
  );
  return {
    ...parent,
    text: annotation.segments.map((segment) => segment.text).join(""),
    segments: annotation.segments,
    startMs: starts.length ? Math.min(...starts) : parent.startMs,
    endMs: ends.length ? Math.max(...ends) : parent.endMs,
  };
}

function lyricRows(lyrics: TrackLyrics): Row[][] {
  return lyrics.lines.map((line, index) => {
    const rows: Row[] = [{ id: String(index), line, kind: "lead" }];
    const addAnnotations = (line: LyricLine, prefix: string) => {
      line.romanization.forEach((annotation, index) =>
        rows.push({
          id: `${prefix}-romanization-${index}`,
          line: annotationLine(annotation, line),
          kind: "romanization",
          language: annotation.language,
        }),
      );
    };
    addAnnotations(line, String(index));
    line.backgroundVocals.forEach((background, backgroundIndex) => {
      const id = `${index}-bg-${backgroundIndex}`;
      rows.push({ id, line: background, kind: "background" });
      addAnnotations(background, id);
    });
    return rows;
  });
}

type Block =
  | { kind: "lines"; id: string; line: number; rows: Row[] }
  | { kind: "pause"; id: string; startMs: number; endMs: number };

/** Lyric lists a renderer has already styled; see where the renderer starts. */
const drawnLyrics = new WeakSet<Element>();
/** How far the sweep is across a letter, as the stylesheet reads it. */
const headValue = (head: number) => `${(head * 100).toFixed(1)}%`;
/** A letter the sweep hasn't reached. Synced letters start here in LyricsView.css, so only sung ones are written. */
const UNSUNG_HEAD = headValue(-1);

// Gaps at least this long show breathing dots instead of holding the last line.
const PAUSE_MIN_MS = 4000;
/** Blur by distance from the focused group, in px. */
const blurSteps = [0, 0, 0.8, 1.4, 2];
/** How long after a line is clicked the seek it asked for still counts as that click's. */
const LINE_SEEK_MS = 2000;

function lineEnd(line: LyricLine): number | null {
  const ends = [line.endMs, ...line.backgroundVocals.map((vocal) => vocal.endMs)]
    .filter((end): end is number => end !== null);
  return ends.length ? Math.max(...ends) : null;
}

function lyricBlocks(lyrics: TrackLyrics, timed: boolean): Block[] {
  const groups = lyricRows(lyrics);
  if (!timed)
    return groups.map((rows, line) => ({ kind: "lines", id: String(line), line, rows }));
  const blocks: Block[] = [];
  // An unknown end means the line may run until the next one, so no pause is inferred.
  let previousEnd = 0;
  lyrics.lines.forEach((line, index) => {
    const empty = !line.text.trim() && line.backgroundVocals.length === 0;
    if (line.startMs !== null && line.startMs - previousEnd >= PAUSE_MIN_MS)
      blocks.push({ kind: "pause", id: `pause-${index}`, startMs: previousEnd, endMs: line.startMs });
    if (empty) {
      // Synced formats mark instrumental breaks with blank lines.
      if (line.startMs !== null) previousEnd = line.startMs;
      return;
    }
    blocks.push({ kind: "lines", id: String(index), line: index, rows: groups[index] });
    previousEnd = lineEnd(line) ?? Number.POSITIVE_INFINITY;
  });
  return blocks;
}

type TextSegmenter = {
  segment(text: string): Iterable<{ segment: string; isWordLike?: boolean }>;
};
const IntlSegmenter = (
  Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      options?: { granularity: "grapheme" | "word" },
    ) => TextSegmenter;
  }
).Segmenter;
const unspacedScript =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** Splits text into unbreakable words; scripts without spaces fall back to dictionary words. */
function wordPieces(text: string, lang?: string): string[] {
  let segmenter: TextSegmenter | undefined;
  return text.split(/(\s+)/).flatMap((token) => {
    if (!token || /^\s+$/.test(token)) return token ? [token] : [];
    if (!IntlSegmenter || !unspacedScript.test(token))
      // Hyphens and dashes stay with the part before them and may end a line, as in plain text.
      return token.match(/[^-‐‑–—/]*[-‐‑–—/]+|[^-‐‑–—/]+/g) ?? [token];
    const pieces: string[] = [];
    segmenter ??= new IntlSegmenter(lang, { granularity: "word" });
    for (const part of segmenter.segment(token)) {
      // Keep punctuation on the word before it so it never starts a line.
      if (!part.isWordLike && pieces.length) pieces[pieces.length - 1] += part.segment;
      else pieces.push(part.segment);
    }
    return pieces;
  });
}

/** Word-synced line split into letters, each tagged with its segment so it can sweep on its own. */
function SweptText({ line, lang }: { line: LyricLine; lang?: string }) {
  const segmentStarts: number[] = [];
  let length = 0;
  for (const segment of line.segments) {
    segmentStarts.push(length);
    length += segment.text.length;
  }
  let segment = 0;
  let segmenter: TextSegmenter | undefined;
  const letterCounts = line.segments.map(() => 0);
  let offset = 0;
  const words = wordPieces(line.text, lang).map((piece) => {
    const start = offset;
    offset += piece.length;
    if (/^\s+$/.test(piece)) return { space: true as const, text: piece };
    let letterOffset = start;
    if (IntlSegmenter) segmenter ??= new IntlSegmenter(lang, { granularity: "grapheme" });
    const graphemes = segmenter ? Array.from(segmenter.segment(piece), (part) => part.segment) : Array.from(piece);
    return {
      space: false as const,
      letters: graphemes.map((text) => {
        while (segment + 1 < segmentStarts.length && segmentStarts[segment + 1] <= letterOffset) segment++;
        letterOffset += text.length;
        return { text, segment, index: letterCounts[segment]++ };
      }),
    };
  });
  return (
    <>
      {words.map((word, wordIndex) =>
        word.space ? (
          word.text
        ) : (
          <span className="lyricWord" key={wordIndex}>
            {word.letters.map((letter, letterIndex) => (
              <span
                key={letterIndex}
                className="lyricChar"
                data-segment={letter.segment}
                data-index={letter.index}
                data-count={letterCounts[letter.segment]}
              >
                {letter.text}
              </span>
            ))}
          </span>
        ),
      )}
    </>
  );
}


const LyricGroups = memo(function LyricGroups({
  lyrics,
  blocks,
  onSeek,
  credits,
}: {
  lyrics: TrackLyrics;
  blocks: Block[];
  onSeek?: (seconds: number) => void;
  credits?: ReactNode;
}) {
  const singerIds = lyrics.singers.map((singer) => singer.id);
  for (const block of blocks) {
    if (block.kind !== "lines") continue;
    for (const row of block.rows) {
    if (row.line.singer && !singerIds.includes(row.line.singer))
      singerIds.push(row.line.singer);
    for (const segment of row.line.segments) {
      if (segment.singer && !singerIds.includes(segment.singer))
        singerIds.push(segment.singer);
    }
    }
  }
  // Label a voice only where it changes, not on every line it sings.
  let leadVoices = "";
  return (
    <div className="lyricsLines">
      {blocks.map((block) =>
        block.kind === "pause" ? (
          <div className="lyricGroup lyricPauseGroup" data-block={block.id} key={block.id}>
            <div className="lyricPause" aria-hidden="true">
              {[0, 1, 2].map((dot) => (
                <span key={dot} className="lyricPauseDot" />
              ))}
            </div>
          </div>
        ) : (
        <div className="lyricGroup" data-block={block.id} key={block.id}>
          {block.rows.map(({ id, line: sourceLine, kind, language }) => {
            const line = lyricDisplayLine(sourceLine);
            const singerIndex = line.singer
              ? singerIds.indexOf(line.singer)
              : 0;
            const voices = [
              ...new Set(
                [
                  line.singer,
                  ...line.segments.map((segment) => segment.singer),
                ].filter((id): id is string => id !== null),
              ),
            ];
            const voiceKey = voices.join("\n");
            let showVoices = false;
            if (kind === "lead") {
              showVoices = voiceKey !== leadVoices;
              leadVoices = voiceKey;
            } else if (kind === "background") {
              showVoices = voiceKey !== leadVoices;
            }
            const voiceName = (id: string) =>
              lyrics.singers.find((singer) => singer.id === id)?.name ??
              `Voice ${singerIds.indexOf(id) + 1}`;
            const seekable =
              onSeek &&
              line.startMs !== null &&
              (kind === "lead" || kind === "background");
            const Line = seekable ? "button" : "p";
            return (
              <div
                key={id}
                className={`lyricRow lyricRow-${kind}`}
                data-singer-side={
                  singerIndex % 2 === 1 ? "alternate" : "primary"
                }
              >
                {singerIds.length > 1 &&
                  showVoices &&
                  voices.length > 0 && (
                    <span className="lyricSinger">
                      {voices.map(voiceName).join(" / ")}
                    </span>
                  )}
                <Line
                  className="lyricLine"
                  data-row={id}
                  data-detail={detailedLine(line)}
                  dir="auto"
                  lang={language ?? undefined}
                  type={seekable ? "button" : undefined}
                  onClick={
                    seekable
                      ? () =>
                          onSeek(
                            Math.max(
                              0,
                              (line.startMs! - lyrics.offsetMs) / 1000,
                            ),
                          )
                      : undefined
                  }
                >
                  {detailedLine(line) ? (
                    <SweptText line={line} lang={language ?? lyrics.language ?? undefined} />
                  ) : (
                    line.segments.map((segment, segmentIndex) => (
                      <span
                        key={segmentIndex}
                        className="lyricSegment"
                        title={
                          segment.singer && voices.length > 1
                            ? voiceName(segment.singer)
                            : undefined
                        }
                      >
                        {segment.text}
                      </span>
                    ))
                  )}
                  {!line.text && "\u00a0"}
                </Line>
              </div>
            );
          })}
        </div>
        ),
      )}
      {credits}
    </div>
  );
});

const sources = {
  amll: "AMLL TTML DB",
  "lrc.red": "lrc.red",
  lrclib: "LRCLIB",
};

/** Shown after the last line, where the song ends. */
function LyricsCredits({ lyrics }: { lyrics: TrackLyrics }) {
  return (
    <div className="lyricsCredits">
      <span className="lyricsSyncLabel">
        {lyrics.sync === "none"
          ? "Unsynced lyrics"
          : lyrics.hasWordSync
            ? "Word-by-word lyrics"
            : "Synced lyrics"}
      </span>
      {lyrics.source && (
        <span className="lyricsCredit">Lyrics from {sources[lyrics.source]}</span>
      )}
    </div>
  );
}

function SyncedLyrics({
  lyrics,
  clock,
  playing,
  reducedMotion,
  onSeek,
  menu,
  frozen = false,
}: {
  lyrics: TrackLyrics;
  clock: PlaybackClock;
  playing: boolean;
  frozen?: boolean;
  reducedMotion: boolean;
  onSeek?: (seconds: number) => void;
  menu: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const blocks = useMemo(() => lyricBlocks(lyrics, true), [lyrics]);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  // While fading out, the next song's clock must not scroll or restart these lyrics.
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const followingRef = useRef(true);
  const [following, setFollowing] = useState(true);
  const wake = useRef<() => void>(() => {});
  const resume = useRef<() => void>(() => {});
  // Player reports and menu state must not rebuild the song's word/letter tree.
  const credits = useMemo(() => <LyricsCredits lyrics={lyrics} />, [lyrics]);
  // When a line was last clicked: the jump in time that seek brings moves the lyrics there
  // smoothly, where any other jump snaps.
  const lineSeekAt = useRef(-Infinity);
  const seek = useCallback((seconds: number) => {
    lineSeekAt.current = performance.now();
    resume.current();
    onSeek?.(seconds);
  }, [onSeek]);

  useEffect(() => {
    wake.current();
  }, [playing, frozen]);

  // Before paint, so the lyrics are never seen unscrolled before they jump to the current line.
  useLayoutEffect(() => {
    const container = viewport.current;
    if (!container) return;
    const linesElement = container.querySelector<HTMLElement>(".lyricsLines")!;
    // Run again over lyrics already on screen (a timing nudge, a motion setting), this starts
    // from the styles their letters and groups still carry, so none is left behind by a value
    // that happens to match a fresh start. A new song's elements carry none, and aren't read.
    const redrawn = drawnLyrics.has(linesElement);
    drawnLyrics.add(linesElement);
    const creditsElement = linesElement.querySelector<HTMLElement>(".lyricsCredits");
    const credits = {
      element: creditsElement,
      transform: redrawn ? creditsElement?.style.transform ?? "" : "",
    };
    const startScroll = container.scrollTop;
    // The groups are the list's children, in the blocks' order, and each one's lines are in its
    // rows' order: read straight off the tree, where a search per line would walk the whole
    // song's letters for each of them.
    const groups = linesElement.children;
    const handoffs = lineHandoffs(lyrics.lines);
    const layout = blocks.map((block, blockIndex) => {
      const listed = groups[blockIndex] as HTMLElement | undefined;
      const blockElement = listed?.dataset.block === block.id
        ? listed
        : container.querySelector<HTMLElement>(`[data-block="${block.id}"]`)!;
      const lines = block.kind === "lines" ? blockElement.querySelectorAll<HTMLElement>("[data-row]") : null;
      const rows =
        block.kind === "lines"
          ? block.rows.map((row, rowIndex) => {
              const element = lines![rowIndex]?.dataset.row === row.id
                ? lines![rowIndex]
                : container.querySelector<HTMLElement>(`[data-row="${row.id}"]`)!;
              const segments = sweepSegments(row.line);
              return {
                ...row,
                element,
                detailed: detailedLine(row.line),
                letters: Array.from(
                  element.querySelectorAll<HTMLElement>(".lyricChar"),
                  (letter) => {
                    const motion = letterMotion(
                      segments[Number(letter.dataset.segment)],
                      Number(letter.dataset.index),
                      Number(letter.dataset.count),
                    );
                    if (redrawn) {
                      motion.transform = letter.style.transform;
                      motion.filter = letter.style.filter;
                    }
                    return {
                      element: letter,
                      motion,
                      // Where the stylesheet starts every letter (LyricsView.css): not yet sung.
                      head: (redrawn && letter.style.getPropertyValue("--lyric-head")) || UNSUNG_HEAD,
                    };
                  },
                ),
                until: row.kind === "background" ? Infinity : rowHandoff(row.line, handoffs[block.line]),
                active: false,
                snap: true,
              };
            })
          : [];
      const dots = block.kind === "pause"
        ? Array.from(
            blockElement.querySelectorAll<HTMLElement>(".lyricPauseDot"),
            (element) => {
              const motion = dotMotion();
              if (redrawn) motion.shadow = element.style.boxShadow;
              return { element, motion };
            },
          )
        : [];
      return {
        block,
        element: blockElement,
        rows,
        dots,
        dotsAnimating: false,
        dotsSnap: true,
        startMs:
          block.kind === "pause" ? block.startMs : lyrics.lines[block.line].startMs,
        top: 0,
        height: 0,
        nearby: null as boolean | null,
        moved: 0,
        anchor: 0,
        /** Where each later visual line of a wrapped lead line starts being sung, and how far below the first it sits. */
        wraps: [] as { startMs: number; offset: number }[],
        // The scroll position this block is drawn at; it trails the real scroll during a ripple.
        ripple: { value: startScroll, velocity: 0 },
        goal: startScroll,
        pending: startScroll,
        releaseAt: 0,
        transform: redrawn ? blockElement.style.transform : "",
        active: false,
        ending: false,
        opacity: "",
        blur: "",
      };
    });
    const rows = layout.flatMap((block) => block.rows);
    const animatingRows = new Set<(typeof rows)[number]>();
    // Skip style writes that would not change anything.
    const setStyle = <Key extends string>(
      element: HTMLElement,
      cache: Record<Key, string>,
      key: Key,
      property: string,
      value: string,
    ) => {
      if (cache[key] === value) return;
      cache[key] = value;
      element.style.setProperty(property, value);
    };
    let frame = 0;
    const frames = createFrameScheduler();
    let lastTime = Number.NaN;
    let focus = -1;
    /** How far the focused block's sung visual line sits below its first. */
    let wrapOffset = 0;
    let target = startScroll;
    // The scroll the WebView last applied while following, kept to avoid reading it back every frame.
    const scroll = { value: startScroll };
    const viewportStyle = { height: "" };
    let maximumScroll = 0;
    let viewportWidth = container.clientWidth;
    let viewportHeight = container.clientHeight;
    let lastFrame = 0;
    let wasPlaying = playingRef.current;
    let layoutDirty = true;
    let align = true;
    // Window resizes jump straight to the new position instead of springing through every intermediate size.
    let snapScroll = false;
    // Block the last ripple was centred on; the next wave sets off from there.
    let rippleFocus = -1;
    /** Sends each block towards the new scroll target a beat after its neighbour nearer the wave's start. */
    const ripple = (next: number, now: number) => {
      const direction = Math.sign(next - target);
      const origin =
        rippleFocus < 0
          ? focus
          : direction > 0
            ? Math.min(rippleFocus, focus)
            : Math.max(rippleFocus, focus);
      rippleFocus = focus;
      for (const [index, block] of layout.entries()) {
        const rank = Math.min(
          RIPPLE_MAX_LINES,
          Math.max(0, direction > 0 ? index - origin : origin - index),
        );
        const releaseAt = now + rank * RIPPLE_STAGGER_MS;
        // A block still waiting on the last wave leaves on time rather than being held back again.
        block.releaseAt =
          block.pending !== block.goal ? Math.min(block.releaseAt, releaseAt) : releaseAt;
        block.pending = next;
      }
    };
    const schedule = () => {
      if (!frame && !document.hidden) frame = frames.request(paint);
    };
    const paint = (now: number) => {
      frame = 0;
      if (document.hidden) return;
      // Read before this frame's style writes: read after them, it forced a style pass over every letter.
      const browsedScroll = followingRef.current ? 0 : container.scrollTop;
      const frameSeconds = lastFrame ? Math.max(0, (now - lastFrame) / 1000) : 1 / 60;
      const elapsed = Math.min(frameSeconds, 0.1);
      lastFrame = now;
      const sampledTime = frozenRef.current && Number.isFinite(lastTime)
        ? lastTime
        : clock.getSmooth() * 1000 + lyrics.offsetMs;
      const expectedAdvance = wasPlaying && playingRef.current ? frameSeconds * 1000 : 0;
      wasPlaying = playingRef.current;
      const discontinuity =
        !Number.isFinite(lastTime) ||
        sampledTime < lastTime - 50 ||
        sampledTime - lastTime > Math.max(350, expectedAdvance + 150);
      // The seek can take a moment to reach the clock, longer through a server.
      const lineSeek = discontinuity && Number.isFinite(lastTime) && now - lineSeekAt.current < LINE_SEEK_MS;
      if (lineSeek) lineSeekAt.current = -Infinity;
      // Small native-clock corrections must not switch focus back across a line boundary.
      const time = discontinuity ? sampledTime : Math.max(lastTime, sampledTime);
      for (const block of layout) {
        if (block.block.kind !== "pause") continue;
        const { startMs, endMs } = block.block;
        const active = time >= startMs && time < endMs;
        // The slot opens with the break and closes only once the dots have faded out.
        const ending = active && endMs - time < DOT_EXIT_MS;
        if (active !== block.active || discontinuity) {
          block.element.dataset.active = String(active);
          layoutDirty = true;
        }
        if (ending !== block.ending || discontinuity) {
          block.element.dataset.ending = String(ending);
          layoutDirty = true;
        }
        block.ending = ending;
        if (active || discontinuity) block.dotsAnimating = true;
        if (discontinuity) block.dotsSnap = true;
      }
      const measured = layoutDirty;
      if (layoutDirty) {
        const previousAnchor = layout[focus]?.anchor;
        setStyle(
          linesElement,
          viewportStyle,
          "height",
          "--lyrics-viewport-height",
          `${container.clientHeight}px`,
        );
        for (const block of layout) {
          const previousTop = block.top;
          block.top = block.element.offsetTop;
          block.height = block.element.offsetHeight;
          block.moved = block.top - previousTop;
          const lead = block.rows[0];
          const line = lead?.element;
          if (line) {
            // Anchor the first visual line, not the centre of a wrapped group or its annotations.
            const lineHeight = Number.parseFloat(getComputedStyle(line).lineHeight);
            block.anchor = block.top +
              line.getBoundingClientRect().top - block.element.getBoundingClientRect().top +
              lineHeight / 2;
            // A word-timed line that wraps is followed one visual line at a time as it is sung.
            block.wraps = [];
            if (lead.detailed && line.offsetHeight > lineHeight * 1.5) {
              const firstTop = lead.letters[0]?.element.offsetTop ?? 0;
              let lastTop = firstTop;
              for (const letter of lead.letters) {
                const top = letter.element.offsetTop;
                const startMs = letter.motion.segment.startMs;
                if (top <= lastTop + lineHeight / 2 || startMs === null) continue;
                lastTop = top;
                block.wraps.push({ startMs, offset: top - firstTop });
              }
            }
          } else {
            // The dots keep the same anchor while their surrounding slot expands or collapses.
            block.anchor = block.top + block.element.querySelector<HTMLElement>(".lyricPause")!.offsetHeight / 2;
          }
        }
        maximumScroll = Math.max(0, linesElement.offsetTop + linesElement.offsetHeight - container.clientHeight);
        if (previousAnchor !== undefined && followingRef.current && !discontinuity && !snapScroll) {
          // Reflow above the active line must not move it on screen or restart its wave.
          // Shifting where every block is drawn is enough; the realignment below moves the real scroll.
          const shift = layout[focus].anchor - previousAnchor;
          target = Math.max(0, Math.min(maximumScroll, target + shift));
          for (const block of layout) {
            // Every block is drawn where it was before the reflow and glides to its new place,
            // so a break opening or closing eases the lines apart instead of jumping them.
            block.ripple.value += block.moved;
            block.goal += shift;
            block.pending += shift;
          }
        }
        layoutDirty = false;
      }
      if (time !== lastTime || measured) {
        for (const row of rows) {
          const active = lyricActive(row.line, time) && time < row.until;
          const changed = active !== row.active;
          if (changed || discontinuity) {
            // Written only when it differs (unset reads as inactive): any data-active change restyles
            // every letter of the line (BigscreenArtwork.css matches `[data-active] > *`), and the first
            // frame would otherwise do that for the whole song.
            if ((row.element.dataset.active === "true") !== active) row.element.dataset.active = String(active);
            if (active) row.element.setAttribute("aria-current", "true");
            else row.element.removeAttribute("aria-current");
          }
          if (row.detailed && (active || changed || discontinuity)) {
            for (const letter of row.letters) {
              const head = Math.min(2, Math.max(-1, letterHead(letter.motion, time)));
              setStyle(letter.element, letter, "head", "--lyric-head", headValue(head));
            }
            animatingRows.add(row);
            if (discontinuity) row.snap = true;
          }
          row.active = active;
        }
        let next = layout.findIndex(
          ({ block }) =>
            block.kind === "pause" && time >= block.startMs && time < block.endMs,
        );
        if (next < 0) {
          // Prefer lead vocals; background-only activity still keeps its group in view.
          next = layout.findIndex(({ rows }) =>
            rows.some((row) => row.kind === "lead" && row.active && row.line.text.trim()));
          if (next < 0) next = layout.findIndex(({ rows }) =>
            rows.some((row) => row.kind === "background" && row.active));
        }
        if (next < 0) {
          // Hold the last block through short gaps; frame the first one before playback reaches it.
          next = layout.reduce(
            (previous, block, index) =>
              block.startMs !== null && block.startMs <= time ? index : previous,
            -1,
          );
          if (next < 0) next = layout.findIndex((block) => block.startMs !== null);
        }
        for (const [index, block] of layout.entries()) {
          const active =
            block.block.kind === "pause"
              ? block.element.dataset.active === "true"
              : block.rows.some((row) => row.active);
          if (next !== focus || active !== block.active || discontinuity) {
            const distance = Math.abs(index - next);
            setStyle(
              block.element,
              block,
              "opacity",
              "--lyric-opacity",
              String(
                active || index === next
                  ? 1
                  : index < next
                    ? 0.28
                    : Math.max(0.24, 0.72 - distance * 0.13),
              ),
            );
            // Few fixed steps: a line change only re-filters the handful of groups crossing a step.
            setStyle(
              block.element,
              block,
              "blur",
              "--lyric-blur",
              `${active || index === next ? 0 : blurSteps[Math.min(distance, blurSteps.length - 1)]}px`,
            );
          }
          block.active = active;
        }
        const wrap = next >= 0
          ? layout[next].wraps.reduce((offset, step) => (time >= step.startMs ? step.offset : offset), 0)
          : 0;
        if (next !== focus || measured || wrap !== wrapOffset) align = true;
        focus = next;
        wrapOffset = wrap;
        lastTime = time;
      }
      if (followingRef.current && focus >= 0 && align) {
        const block = layout[focus];
        // Land on a whole device pixel so lines come to rest crisp, with no leftover transform.
        const pixel = window.devicePixelRatio || 1;
        let next = Math.round(
          Math.max(
            0,
            Math.min(
              maximumScroll,
              block.anchor + wrapOffset - container.clientHeight * 0.43,
            ),
          ) * pixel,
        ) / pixel;
        if (next !== scroll.value) {
          // The real scroll jumps once per line; block transforms below hide the jump in the same frame,
          // so the wave itself is compositor-only and never scrolls the page frame by frame.
          container.scrollTop = next;
          next = scroll.value = container.scrollTop;
        }
        if (next !== target) ripple(next, now);
        target = next;
        align = false;
      }
      // Letters keep easing after their line ends or playback pauses, so this runs every frame.
      let settling = false;
      for (const row of animatingRows) {
        let rowMoving = false;
        for (const letter of row.letters) {
          if (reducedMotion) restLetter(letter.motion, letter.element);
          else
            rowMoving =
              animateLetter(letter.motion, letter.element, time, row.active, elapsed, row.snap) ||
              rowMoving;
        }
        row.snap = false;
        // Letters stay in their line's layer: promoting and dropping a layer per letter at every
        // line change cost more than repainting one line.
        if (!rowMoving && (reducedMotion || (!row.active &&
          !row.letters.some((letter) => releasing(letter.motion, time))))) animatingRows.delete(row);
        settling ||= rowMoving;
      }
      for (const block of layout) {
        if (block.block.kind !== "pause" || !block.dotsAnimating) continue;
        const { startMs, endMs } = block.block;
        let dotsMoving = false;
        for (const [index, dot] of block.dots.entries())
          dotsMoving =
            animateDot(
              dot.motion,
              dot.element,
              index,
              block.dots.length,
              time,
              startMs,
              endMs,
              elapsed,
              block.dotsSnap || reducedMotion,
              !reducedMotion,
            ) || dotsMoving;
        block.dotsSnap = false;
        block.dotsAnimating = dotsMoving || block.active;
        settling ||= dotsMoving;
      }
      const snapRipple = reducedMotion || (discontinuity && !lineSeek) || snapScroll;
      if (snapRipple) rippleFocus = focus;
      const visibleScroll = followingRef.current ? scroll.value : browsedScroll;
      for (const block of layout) {
        const spring = block.ripple;
        if (snapRipple) {
          // While browsing the page scrolls natively and every block sits where it is laid out.
          spring.value = block.goal = block.pending = scroll.value;
          spring.velocity = 0;
        } else {
          if (block.pending !== block.goal && now >= block.releaseAt) block.goal = block.pending;
          if (spring.value !== block.goal || spring.velocity)
            settling = advanceSpring(spring, block.goal, rippleSpring, elapsed) || settling;
          settling ||= block.pending !== block.goal;
        }
        // Subpixel offsets let the wave settle without stepping between device pixels.
        const offset = scroll.value - spring.value;
        const top = block.top - visibleScroll + offset;
        const destinationTop = block.top - visibleScroll;
        // Kept while browsing too: dropping a group's layer as its fade to the browsing look starts
        // ends that fade at once.
        const nearby =
          Math.max(top, destinationTop) + block.height >= -viewportHeight &&
          Math.min(top, destinationTop) <= viewportHeight * 2;
        if (block.nearby !== nearby) {
          block.nearby = nearby;
          block.element.dataset.nearby = String(nearby);
        }
        const transform = nearby && Math.abs(offset) > 0.01 ? `translate3d(0, ${offset.toFixed(3)}px, 0)` : "";
        if (block.transform !== transform) {
          block.transform = transform;
          block.element.style.transform = transform;
        }
      }
      // The credits sit right under the last line and ride its wave, rather than jumping with the real scroll.
      const lastTransform = layout[layout.length - 1]?.transform ?? "";
      if (credits.element && credits.transform !== lastTransform) {
        credits.transform = lastTransform;
        credits.element.style.transform = lastTransform;
      }
      snapScroll = false;
      if (playingRef.current || settling) schedule();
    };
    const hold = () => {
      if (!followingRef.current) return;
      followingRef.current = false;
      // Let the current ripple settle while native scrolling takes over, without a visual jump.
      for (const block of layout) block.goal = block.pending = scroll.value;
      setFollowing(false);
      schedule();
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(
          event.key,
        ) ||
        (event.key === " " && event.target === container)
      )
        hold();
    };
    const onFocus = (event: FocusEvent) => {
      // Clicking a line seeks to it; only tabbing through lines means the reader is browsing.
      if (event.target instanceof HTMLButtonElement && event.target.matches(":focus-visible")) hold();
    };
    resume.current = () => {
      followingRef.current = true;
      setFollowing(true);
      scroll.value = container.scrollTop;
      // Ripple back from where the reader left off.
      target = scroll.value;
      for (const block of layout) {
        block.ripple.value = block.goal = block.pending = scroll.value;
        block.ripple.velocity = 0;
      }
      align = true;
      schedule();
    };
    wake.current = schedule;
    const resize = new ResizeObserver(() => {
      layoutDirty = true;
      if (container.clientWidth !== viewportWidth || container.clientHeight !== viewportHeight) {
        viewportWidth = container.clientWidth;
        viewportHeight = container.clientHeight;
        snapScroll = true;
      }
      schedule();
    });
    resize.observe(container);
    resize.observe(linesElement);
    for (const block of layout) resize.observe(block.element);
    const onVisibility = () => {
      frames.cancel();
      frame = 0;
      lastTime = Number.NaN;
      lastFrame = 0;
      schedule();
    };
    const unsubscribe = clock.subscribe(() => { if (!frozenRef.current) schedule(); });
    container.addEventListener("wheel", hold, { passive: true });
    container.addEventListener("touchstart", hold, { passive: true });
    container.addEventListener("keydown", onKey);
    container.addEventListener("focusin", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    paint(performance.now());
    return () => {
      unsubscribe();
      frames.cancel();
      resize.disconnect();
      container.removeEventListener("wheel", hold);
      container.removeEventListener("touchstart", hold);
      container.removeEventListener("keydown", onKey);
      container.removeEventListener("focusin", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      wake.current = () => {};
      resume.current = () => {};
    };
  }, [lyrics, blocks, clock, reducedMotion]);

  return (
    <>
      <div
        className="lyricsViewport"
        ref={viewport}
        tabIndex={0}
        data-following={following}
        aria-label="Synced lyrics"
        lang={lyrics.language ?? undefined}
      >
        <LyricGroups
          lyrics={lyrics}
          blocks={blocks}
          credits={credits}
          onSeek={onSeek ? seek : undefined}
        />
      </div>
      <LyricsControls onResume={following ? undefined : () => resume.current()}>
        {menu}
      </LyricsControls>
    </>
  );
}

/** One pill: "Back to current line" while browsing, joined by the sync menu on hover. */
function LyricsControls({
  onResume,
  children,
}: {
  onResume?: () => void;
  children: ReactNode;
}) {
  return (
    <div className="lyricsControls" data-resume={Boolean(onResume)}>
      {onResume && (
        <button className="lyricsResume" type="button" onClick={onResume}>
          <img src="/play.svg" alt="" />
          Back to current line
        </button>
      )}
      {children}
    </div>
  );
}

function formatCorrection(correctionMs: number) {
  if (!correctionMs) return "Original";
  // A positive correction shows each line earlier.
  return `${(Math.abs(correctionMs) / 1000).toFixed(1)} s ${correctionMs > 0 ? "earlier" : "later"}`;
}

const nudges = [-500, -100, 100, 500];
const sourceNames: Record<LyricsSource, string> = { amll: "AMLL", "lrc.red": "lrc.red", lrclib: "LRCLIB" };

/** What one provider has for the song, in a few words. */
function sourceSummary(lyrics: TrackLyrics | "failed" | undefined): string {
  if (!lyrics) return "Checking…";
  if (lyrics === "failed") return "Couldn't check";
  if (lyrics.status === "instrumental") return "Instrumental";
  if (lyrics.status !== "lyrics") return "None";
  if (lyrics.hasWordSync) return lyrics.machineTimed ? "Words · AI" : "Words";
  return lyrics.sync === "none" ? "Text only" : "Lines";
}

/** Each provider's lyrics for the song, looked up while the menu is open. */
function useSourceProbes(track: Track, open: boolean) {
  const [probes, setProbes] = useState<Partial<Record<LyricsSource, TrackLyrics | "failed">>>({});
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const settle = (source: LyricsSource, result: TrackLyrics | "failed") => {
      if (!controller.signal.aborted) setProbes((current) => ({ ...current, [source]: result }));
    };
    setProbes({});
    for (const source of lyricsSources) {
      const cached = cachedLyrics(track, source);
      if (cached) settle(source, cached);
      else void loadLyrics(track, controller.signal, false, source).then(
        (result) => settle(source, needsLyricsRetry(result) ? "failed" : result),
        () => settle(source, "failed"),
      );
    }
    return () => controller.abort();
  }, [open, track]);
  return probes;
}
/** Playing this long with synced lyrics on screen, without retiming them, counts as the timing looking right. */
const WATCHED_MS = 30_000;

function SyncMenu({
  track,
  timed,
  source,
  using,
  onSource,
  unsynced,
  correctionMs,
  edited,
  analyzing,
  canAnalyze,
  onAutoSync,
  onNudge,
  onReset,
  onToggleSync,
}: {
  unsynced: boolean;
  correctionMs: number;
  edited: boolean;
  analyzing: boolean;
  canAnalyze: boolean;
  onAutoSync: () => void;
  onNudge: (deltaMs: number) => void;
  onReset: () => void;
  onToggleSync: () => void;
  track: Track;
  timed: boolean;
  source: LyricsSource | undefined;
  using: LyricsSource | null;
  onSource: (source: LyricsSource | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const probes = useSourceProbes(track, open);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useFadeOutOnUnmount(panel);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const selected = panel.current?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:enabled');
    (selected ?? panel.current?.querySelector("button:enabled"))?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const choose = (action: () => void) => () => {
    setOpen(false);
    trigger.current?.focus();
    action();
  };
  return (
    <div className="lyricsSyncMenu" ref={root}>
      <button
        ref={trigger}
        className="lyricsSyncTrigger"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <img src="/resync.svg" alt="" />
        {timed ? "Sync" : "Source"}
      </button>
      {open && (
        <div ref={panel} className="lyricsSyncPanel uiMenu" role="menu" aria-label="Lyric sync" onKeyDown={event => moveMenuFocus(event)}>
          <div className="lyricsSources" role="group" aria-label="Lyrics source">
            <span className="uiMenuHeading">Source</span>
            {([undefined, ...lyricsSources] as const).map((option) => {
              const probe = option && probes[option];
              return (
                <button
                  key={option ?? "auto"}
                  className="menuItem"
                  type="button"
                  role="menuitemradio"
                  aria-checked={source === option}
                  disabled={option !== undefined && typeof probe === "object" && probe.status !== "lyrics"}
                  onClick={choose(() => onSource(option))}
                >
                  <span className="uiMenuCheck" aria-hidden="true" />
                  {option ? sourceNames[option] : "Automatic"}
                  <strong>
                    {option ? sourceSummary(probe) : !source && using ? sourceNames[using] : ""}
                  </strong>
                </button>
              );
            })}
          </div>
          {!timed ? null : unsynced ? (
            <button className="menuItem" type="button" role="menuitem" onClick={choose(onToggleSync)}>
              Turn sync back on
            </button>
          ) : (
            <>
              <button
                className="menuItem"
                type="button"
                role="menuitem"
                disabled={!canAnalyze || analyzing}
                onClick={choose(onAutoSync)}
              >
                {analyzing ? "Analyzing…" : "Auto-sync now"}
              </button>
              <div className="lyricsSyncTiming" role="group" aria-label="Timing">
                <span className="lyricsSyncTimingLabel">
                  Timing<strong>{formatCorrection(correctionMs)}</strong>
                </span>
                <span className="lyricsSyncNudges">
                  {nudges.map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      role="menuitem"
                      aria-label={`Show lyrics ${Math.abs(delta) / 1000} s ${delta > 0 ? "earlier" : "later"}`}
                      onClick={() => onNudge(delta)}
                    >
                      {delta > 0 ? "+" : "−"}
                      {Math.abs(delta) / 1000}
                    </button>
                  ))}
                </span>
                <span className="lyricsSyncHint">+ shows lines sooner</span>
              </div>
              <button className="menuItem" type="button" role="menuitem" disabled={!edited} onClick={choose(onReset)}>
                Reset timing
              </button>
              <button className="menuItem" type="button" role="menuitem" onClick={choose(onToggleSync)}>
                Turn off sync for this song
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const NOTICE_MS = 4000;

/** A status line. Replaced, a copy of it fades out where it was while its replacement rises (LyricsView.css). */
function LyricsMessage({ kind = "line", children }: { kind?: "line" | "block" | "alert"; children: ReactNode }) {
  const ref = useRef<HTMLParagraphElement & HTMLDivElement>(null);
  useLayoutEffect(() => () => {
    const element = ref.current;
    const stage = element?.parentElement;
    if (!element || !stage || !expressiveMotion()) return;
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = element;
    const opacity = getComputedStyle(element).opacity;
    // Only a replacement fades: closing the lyrics removes the stage too, and StrictMode's rehearsal leaves the element.
    queueMicrotask(() => {
      if (element.isConnected || !stage.isConnected) return;
      const copy = element.cloneNode(true) as HTMLElement;
      copy.removeAttribute("role");
      copy.setAttribute("aria-hidden", "true");
      copy.inert = true;
      Object.assign(copy.style, {
        position: "absolute", left: `${offsetLeft}px`, top: `${offsetTop}px`, width: `${offsetWidth}px`, height: `${offsetHeight}px`,
        margin: "0", boxSizing: "border-box", pointerEvents: "none", animation: "none",
      });
      stage.append(copy);
      const remove = () => copy.remove();
      // On the curve its replacement rises on (lyricsArrive), so one of the two is always readable.
      copy.animate([{ opacity }, { opacity: 0 }], motion.smooth).finished.then(remove, remove);
    });
  }, []);
  return kind === "line"
    ? <p ref={ref} className="lyricsMessage" role="status">{children}</p>
    : <div ref={ref} className="lyricsMessage" role={kind === "alert" ? "alert" : "status"}>{children}</div>;
}

export function LyricsView({
  track,
  clock,
  playing,
  compact = false,
  onSeek,
  motion = "system",
  autoSync = false,
  globalOffsetMs = 0,
  shown = true,
  resting = false,
  leaving = false,
  covered = false,
  arriving = false,
}: LyricsViewProps) {
  const [lyrics, setLyrics] = useState<TrackLyrics | null>(
    () => track ? cachedLyrics(track) ?? null : null,
  );
  const [error, setError] = useState(false);
  const [detected, setDetected] = useState<{ lyrics: TrackLyrics; correctionMs: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // "system" is the stored name for following the app's Reduce motion setting.
  const appReducedMotion = useReducedMotion();
  const heldForSkip = useLyricsHeldForSkip(track?.globalId);
  const reducedMotion =
    motion === "reduced" || (motion === "system" && appReducedMotion);

  // Lyric timing choices and analysis remain local to this device.
  const [override, setOverride] = useState<LyricSyncOverride | undefined>(
    () => track ? lyricSyncOverride(track.globalId) : undefined,
  );
  useEffect(() => {
    const controller = new AbortController();
    setLyrics(track ? cachedLyrics(track) ?? null : null);
    setError(false);
    if (track) {
      void loadLyrics(track, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setLyrics(result);
        })
        .catch(() => {
          if (!controller.signal.aborted) setError(true);
        });
    }
    return () => controller.abort();
  }, [
    track?.globalId,
    track?.name,
    track?.artist,
    track?.album,
    track?.durationSeconds,
    track?.isrc,
    track?.version,
    track?.provider,
    track?.providerTrackId,
    attempt,
    override?.source,
  ]);

  const timed = lyrics?.status === "lyrics" && lyrics.sync !== "none";
  const [remoteAnalyses, setRemoteAnalyses] = useState(0);
  useEffect(() => subscribeLocalStorage(key => {
    if (track && key === lyricSyncKey) setOverride(lyricSyncOverride(track.globalId));
    if (key === lyricAutoSyncKey) setRemoteAnalyses(count => count + 1);
  }), [track?.globalId]);
  const updateOverride = (next: LyricSyncOverride) => {
    if (!track) return;
    setOverride(next);
    saveLyricSyncOverride(track.globalId, next);
  };
  const [notice, setNotice] = useState<{ text: string; id: number } | null>(null);
  const showNotice = (text: string) => setNotice((current) => ({ text, id: (current?.id ?? 0) + 1 }));
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const autoSyncedNotice = (correctionMs: number) =>
    `Lyrics auto-synced · ${formatCorrection(correctionMs)}`;

  const manual = override?.correctionMs !== undefined;
  useEffect(() => {
    if (!autoSync || manual || !isTauri() || !track || !lyrics || !timed) return;
    let cancelled = false;
    void detectLyricOffset(track, lyrics)
      .then((result) => {
        if (cancelled) return;
        const correctionMs = result.confident ? result.correctionMs : 0;
        setDetected({ lyrics, correctionMs });
        if (correctionMs && firstAutoSyncNotice(track.globalId, correctionMs)) showNotice(autoSyncedNotice(correctionMs));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [autoSync, manual, track, lyrics, timed]);

  const [analyzing, setAnalyzing] = useState(false);
  const forceAutoSync = () => {
    if (!track || !lyrics) return;
    setAnalyzing(true);
    void detectLyricOffset(track, lyrics)
      .then((result) => {
        // Asked for explicitly, the best match is applied even when it is too weak to apply on its
        // own; the listener can see whether it fits and nudge it, which also tunes auto-sync.
        const correctionMs = result.confident ? result.correctionMs : result.bestMs;
        if (correctionMs === null) {
          showNotice("Too few timed lines to auto-sync this song");
          return;
        }
        // A weak guess of several seconds is almost always a repeated section, not the real offset.
        if (!result.confident && Math.abs(correctionMs) > LARGE_SHIFT_MS) {
          showNotice("No reliable sync found · timing left as is");
          return;
        }
        // An explicit request is the listener's choice, so it is kept like a manual edit.
        updateOverride({ ...override, correctionMs });
        if (!result.confident) showNotice(`Best guess · ${formatCorrection(correctionMs)}`);
        else showNotice(correctionMs ? autoSyncedNotice(correctionMs) : "Lyrics are already in sync");
      })
      .catch(() => showNotice("Couldn't analyze this song"))
      .finally(() => setAnalyzing(false));
  };

  // A song analyzed ahead of playback opens in sync instead of jumping once the result arrives.
  const storedCorrectionMs = useMemo(
    () => autoSync && !manual && isTauri() && track && lyrics && timed
      ? storedLyricOffset(track, lyrics)
      : undefined,
    [autoSync, manual, track, lyrics, timed, remoteAnalyses],
  );
  const correctionMs = manual
    ? override!.correctionMs!
    : autoSync && detected?.lyrics === lyrics ? detected.correctionMs : storedCorrectionMs ?? 0;
  const unsynced = timed && override?.unsynced === true;
  const syncedLyrics = useMemo(
    () => lyrics && (correctionMs || globalOffsetMs)
      ? { ...lyrics, offsetMs: lyrics.offsetMs + correctionMs + globalOffsetMs }
      : lyrics,
    [lyrics, correctionMs, globalOffsetMs],
  );
  // Where the listener leaves each song's timing tunes how readily auto-sync trusts itself.
  const recordSample = (finalMs: number, edited: boolean) => {
    if (!track || !lyrics || !timed) return;
    const evidence = storedLyricEvidence(track, lyrics);
    if (evidence) recordSyncSample(track.globalId, { ...evidence, finalMs, edited });
  };
  const watching = playing && timed && !unsynced && autoSync;
  const watch = useRef({ ms: 0, since: 0 });
  const latest = useRef({ recordSample, correctionMs });
  latest.current = { recordSample, correctionMs };
  useEffect(() => {
    if (!watching) return;
    watch.current.since = performance.now();
    return () => {
      watch.current.ms += performance.now() - watch.current.since;
    };
  }, [watching]);
  // Declared after the watch effect, so its time is counted before this runs on unmount.
  useEffect(
    () => () => {
      if (watch.current.ms >= WATCHED_MS) latest.current.recordSample(latest.current.correctionMs, false);
    },
    [],
  );
  const plainLyrics = useMemo(
    () => lyrics && unsynced ? { ...lyrics, sync: "none" as const, hasWordSync: false } : lyrics,
    [lyrics, unsynced],
  );
  const chooseSource = (source: LyricsSource | undefined) => {
    if (!track || source === override?.source) return;
    // Another provider's lines are timed afresh, so this song's timing choices start over.
    updateOverride(source ? { source } : {});
    if (manual) recordSyncSample(track.globalId, null);
  };
  const menu = track && lyrics?.status === "lyrics" && (
    <SyncMenu
      track={track}
      timed={timed}
      source={override?.source}
      using={lyrics.source}
      onSource={chooseSource}
      unsynced={unsynced}
      correctionMs={correctionMs}
      edited={manual}
      analyzing={analyzing}
      canAnalyze={isTauri()}
      onAutoSync={forceAutoSync}
      onNudge={(deltaMs) => {
        const next = Math.max(-MAX_CORRECTION_MS, Math.min(MAX_CORRECTION_MS, correctionMs + deltaMs));
        updateOverride({ ...override, correctionMs: next });
        recordSample(next, true);
      }}
      onReset={() => {
        updateOverride({ unsynced: override?.unsynced });
        if (track) recordSyncSample(track.globalId, null);
      }}
      onToggleSync={() => updateOverride({ ...override, unsynced: !unsynced })}
    />
  );

  const unavailableDuringFailure =
    lyrics !== null && needsLyricsRetry(lyrics);
  // Lyrics that had to load rise in over the loading text, as cached ones arrive with the page.
  const loadedLate = useRef(false);
  if (track && !error && !lyrics) loadedLate.current = true;
  const Container = compact ? "div" : "main";
  return (
    <Container
      id={compact ? undefined : "lyricsPage"}
      className="lyricsView"
      data-compact={compact || undefined}
      aria-label={compact ? undefined : "Lyrics"}
      aria-hidden={!shown}
      data-shown={shown}
      data-resting={resting}
      data-leaving={leaving}
      data-covered={covered}
      data-arriving={arriving}
      data-loaded-late={loadedLate.current}
      data-reduced-motion={reducedMotion}
    >
      <section className="lyricsStage" aria-label="Song lyrics">
        {!track ? (
          <LyricsMessage key="idle">
            Play a song to see its lyrics.
          </LyricsMessage>
        ) : error || unavailableDuringFailure ? (
          <LyricsMessage key="error" kind="alert">
            <p>Could not load lyrics. Try again.</p>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Retry
            </button>
          </LyricsMessage>
        ) : !lyrics ? (
          <LyricsMessage key="loading">
            Loading lyrics…
          </LyricsMessage>
        ) : lyrics.status === "instrumental" ? (
          <LyricsMessage key="instrumental">
            Instrumental — this song has no lyrics.
          </LyricsMessage>
        ) : lyrics.status === "unavailable" ? (
          override?.source ? (
            <LyricsMessage key="unavailable-source" kind="block">
              <p>No lyrics from {sourceNames[override.source]} for this song.</p>
              <button type="button" onClick={() => chooseSource(undefined)}>
                Use automatic source
              </button>
            </LyricsMessage>
          ) : (
            <LyricsMessage key="unavailable">
              No lyrics available for this song.
            </LyricsMessage>
          )
        ) : timed && !unsynced ? (
          <SyncedLyrics
            lyrics={syncedLyrics!}
            clock={clock}
            playing={playing && shown && !heldForSkip}
            frozen={!shown || heldForSkip}
            reducedMotion={reducedMotion}
            onSeek={onSeek}
            menu={menu}
          />
        ) : (
          <>
            <div
              className="lyricsViewport lyricsPlain"
              tabIndex={0}
              aria-label="Unsynced lyrics"
              lang={lyrics.language ?? undefined}
            >
              <p className="lyricsSyncNote">
                {unsynced ? "Sync turned off for this song" : "Timing unavailable"}
              </p>
              <LyricGroups
                lyrics={plainLyrics!}
                blocks={lyricBlocks(plainLyrics!, false)}
                credits={<LyricsCredits lyrics={plainLyrics!} />}
              />
            </div>
            {menu && <LyricsControls>{menu}</LyricsControls>}
          </>
        )}
        {notice && (
          <div className="lyricsNotice" role="status" key={notice.id}>
            {notice.text}
          </div>
        )}
      </section>
    </Container>
  );
}
