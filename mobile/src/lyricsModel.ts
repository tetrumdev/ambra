import type { LyricAnnotation, LyricLine, TrackLyrics } from "../../desktop/src/utils/lyricsWire";
import { lyricDisplayLine } from "../../desktop/src/utils/lyricTypography";
import { letterMotion, type LetterMotion } from "../../desktop/src/utils/lyricsMotion";
import { detailedLine, lineHandoffs, lyricActive, rowHandoff, sweepSegments } from "../../desktop/src/utils/lyricsTiming";
import type { Track } from "./client";

export type LyricWord = { text: string; letters: { text: string; motion: LetterMotion }[]; space: boolean };
export type LyricWordRun = LyricWord & { trailing: string; break: boolean };

/** A soft space stays with the preceding word, so wrapping cannot indent the next visual line. */
export function lyricWordRuns(words: LyricWord[]): LyricWordRun[] {
  const runs: LyricWordRun[] = [];
  for (const word of words) {
    if (!word.space) { runs.push({ ...word, trailing: "", break: false }); continue; }
    if (/[\r\n]/.test(word.text)) {
      const count = word.text.match(/\r\n|\r|\n/g)?.length ?? 0;
      for (let index = 0; index < count; index++) runs.push({ ...word, trailing: "", break: true });
    } else {
      const previous = runs[runs.length - 1];
      if (previous && !previous.break) previous.trailing += word.text;
    }
  }
  return runs;
}
/** Where a word too wide for the line takes a hyphen: the last timed or guessed syllable break within `limit` letters. */
export function hyphenPoint(letters: { text: string; motion: { segment: unknown } }[], limit: number) {
  const text = letters.map(letter => letter.text.toLowerCase());
  // A final silent "e" doesn't make a syllable ("compen-sate", not "compensa-te").
  const vowel = (index: number) => /^[aeiouyà-ÿ]$/.test(text[index] ?? "") && !(index === text.length - 1 && text[index] === "e");
  const letter = (index: number) => /^\p{L}$/u.test(text[index] ?? "");
  for (let index = Math.min(limit, text.length - 3); index >= 2; index--) {
    if (!letter(index - 1) || !letter(index)) continue;
    if (letters[index].motion.segment !== letters[index - 1].motion.segment) return index;
    if (vowel(index - 1) && !vowel(index) && vowel(index + 1)) return index;
    if (vowel(index - 2) && !vowel(index - 1) && !vowel(index) && vowel(index + 1) && !/^(th|ch|sh|ph|wh|gh|ck|ng|qu)$/.test(text[index - 1] + text[index])) return index;
  }
  return Math.max(1, limit);
}
export type LyricRow = { id: string; line: LyricLine; kind: "lead" | "background" | "romanization"; alternate: boolean; singer: string; words: LyricWord[]; until: number };
type FocusTimeline = { times: number[]; blocks: number[] };
export type LyricBlock = ({ kind: "lines"; id: string; line: number; rows: LyricRow[] } | { kind: "pause"; id: string; startMs: number; endMs: number }) & {
  /** Only this compact index needs to cross to the display-rate clock. */
  focus?: FocusTimeline;
};

export function lyricsKey(track: Track) {
  return JSON.stringify([track.globalId, track.name, track.artist, track.album, track.durationSeconds, track.providerTrackId, track.isrc, track.version]);
}

type Segmenter = { segment(text: string): Iterable<{ segment: string; isWordLike?: boolean }> };
const SegmenterClass = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: "grapheme" | "word" }) => Segmenter }).Segmenter;
const segmenters = new Map<string, Segmenter | null>();
function segmenter(language: string | null, granularity: "grapheme" | "word") {
  const key = `${granularity}:${language ?? ""}`;
  if (segmenters.has(key)) return segmenters.get(key) ?? null;
  let created: Segmenter | null = null;
  try { if (SegmenterClass) created = new SegmenterClass(language || undefined, { granularity }); } catch { /* Invalid locale: split by code point. */ }
  if (segmenters.size >= 16) segmenters.delete(segmenters.keys().next().value!);
  segmenters.set(key, created);
  return created;
}

function splitWords(text: string, language: string | null) {
  const grapheme = segmenter(language, "grapheme");
  const dictionary = segmenter(language, "word");
  return text.split(/(\s+)/).flatMap(token => {
    if (!token || /^\s+$/.test(token)) return token ? [token] : [];
    if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(token)) return token.match(/[^-‐‑–—/]*[-‐‑–—/]+|[^-‐‑–—/]+/g) ?? [token];
    return dictionary ? Array.from(dictionary.segment(token), part => part.segment) : Array.from(token);
  }).map(text => {
    const space = /^\s+$/.test(text);
    const letters = space ? [] : grapheme && /[^\x00-\x7f]/.test(text)
      ? Array.from(grapheme.segment(text), part => part.segment) : Array.from(text);
    return { text, space, letters };
  });
}

/** Keep words intact while preserving each grapheme's original provider timing. */
export function lyricWords(line: LyricLine, language: string | null): LyricWord[] {
  return timedWords(line, language);
}

function timedWords(line: LyricLine, language: string | null, cache?: Map<string, ReturnType<typeof splitWords>>): LyricWord[] {
  if (!detailedLine(line)) return [];
  const segments = sweepSegments(line);
  let pieces = cache?.get(line.text);
  if (!pieces) {
    pieces = splitWords(line.text, language);
    cache?.set(line.text, pieces);
  }
  let segmentIndex = 0;
  let boundary = segments[0]?.text.length ?? 0;
  let offset = 0;
  const counts = segments.map(() => 0);
  const words = pieces.map(({ text, space, letters }) => {
    if (space) offset += text.length;
    return { text, space, letters: letters.map(text => {
      while (segmentIndex + 1 < segments.length && offset >= boundary) boundary += segments[++segmentIndex].text.length;
      offset += text.length;
      return { text, segment: segmentIndex, index: counts[segmentIndex]++ };
    }) };
  });
  return words.map(word => ({ ...word, letters: word.letters.map(letter => ({ text: letter.text, motion: letterMotion(segments[letter.segment], letter.index, counts[letter.segment]) })) }));
}

function annotationLine(annotation: LyricAnnotation, parent: LyricLine): LyricLine {
  const starts = annotation.segments.flatMap(segment => segment.startMs === null ? [] : [segment.startMs]);
  const ends = annotation.segments.flatMap(segment => segment.endMs === null ? [] : [segment.endMs]);
  return { ...parent, text: annotation.segments.map(segment => segment.text).join(""), segments: annotation.segments, startMs: starts.length ? Math.min(...starts) : parent.startMs, endMs: ends.length ? Math.max(...ends) : parent.endMs };
}

export function lyricBlocks(lyrics: TrackLyrics): LyricBlock[] {
  const ids = lyrics.singers.map(singer => singer.id);
  for (const line of lyrics.lines.flatMap(line => [line, ...line.backgroundVocals])) {
    for (const id of [line.singer, ...line.segments.map(segment => segment.singer)]) if (id && !ids.includes(id)) ids.push(id);
  }
  const blocks: LyricBlock[] = [];
  let leadVoices = "";
  let previousEnd = 0;
  const timed = lyrics.sync !== "none";
  const handoffs = lineHandoffs(lyrics.lines);
  const words = new Map<string, ReturnType<typeof splitWords>>();
  lyrics.lines.forEach((raw, index) => {
    // Line-only providers can omit ends. A later lead line must supersede that open-ended line.
    const nextStart = raw.endMs === null && raw.startMs !== null
      ? lyrics.lines.slice(index + 1).find(line => line.startMs !== null && line.startMs > raw.startMs!)?.startMs : undefined;
    const source = nextStart !== undefined && nextStart !== null ? { ...raw, endMs: nextStart } : raw;
    if (timed && source.startMs !== null && source.startMs - previousEnd >= 4000) blocks.push({ kind: "pause", id: `pause-${index}`, startMs: previousEnd, endMs: source.startMs });
    if (timed && !source.text.trim() && !source.backgroundVocals.length) { if (source.startMs !== null) previousEnd = source.startMs; return; }
    const rows: LyricRow[] = [];
    const add = (raw: LyricLine, id: string, kind: LyricRow["kind"]) => {
      const line = lyricDisplayLine(raw);
      const voices = [...new Set([line.singer, ...line.segments.map(segment => segment.singer)].filter((id): id is string => id !== null))];
      const key = voices.join("\n");
      const singer = ids.length > 1 && key !== leadVoices && kind !== "romanization" ? voices.map(id => lyrics.singers.find(singer => singer.id === id)?.name ?? `Voice ${ids.indexOf(id) + 1}`).join(" / ") : "";
      if (kind === "lead") leadVoices = key;
      rows.push({ id, line, kind, alternate: line.singer ? ids.indexOf(line.singer) % 2 === 1 : false, singer, words: timedWords(line, lyrics.language, words), until: kind === "background" ? Infinity : rowHandoff(line, handoffs[index]) });
    };
    const annotations = (line: LyricLine, prefix: string) => line.romanization.forEach((annotation, index) => add(annotationLine(annotation, line), `${prefix}-romanization-${index}`, "romanization"));
    add(source, String(index), "lead");
    annotations(source, String(index));
    source.backgroundVocals.forEach((line, sub) => { const id = `${index}-bg-${sub}`; add(line, id, "background"); annotations(line, id); });
    blocks.push({ kind: "lines", id: String(index), line: index, rows });
    const ends = [source.endMs, ...source.backgroundVocals.map(line => line.endMs)].filter((end): end is number => end !== null);
    previousEnd = ends.length ? Math.max(...ends) : Infinity;
  });
  if (timed && blocks.length) blocks[0].focus = focusTimeline(lyrics, blocks);
  return blocks;
}

function upperBound(times: number[], time: number) {
  "worklet";
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle] <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Compile the worklet's focus precedence into disjoint time ranges. */
function focusTimeline(lyrics: TrackLyrics, blocks: LyricBlock[]): FocusTimeline {
  type Interval = { start: number; end: number; index: number };
  const pauses: Interval[] = [];
  const leads: Interval[] = [];
  const backgrounds: Interval[] = [];
  const started = new Map<number, number>();
  const boundaries = new Set<number>();
  const add = (to: Interval[], start: number | null, end: number | null, index: number) => {
    if (start === null || !Number.isFinite(start) || (end !== null && !(end > start))) return;
    boundaries.add(start);
    if (end !== null && Number.isFinite(end)) boundaries.add(end);
    to.push({ start, end: end ?? Infinity, index });
  };
  blocks.forEach((block, index) => {
    const start = block.kind === "pause" ? block.startMs : lyrics.lines[block.line].startMs;
    if (start !== null && Number.isFinite(start)) {
      started.set(start, index);
      boundaries.add(start);
    }
    if (block.kind === "pause") {
      add(pauses, block.startMs, block.endMs, index);
      return;
    }
    const lead = block.rows[0].line;
    if (lead.text.trim()) add(leads, lead.startMs, lead.endMs, index);
    for (const row of block.rows) if (row.kind === "background") add(backgrounds, row.line.startMs, row.line.endMs, index);
  });
  const times = [...boundaries].sort((a, b) => a - b);
  const focused = new Array<number>(times.length);
  const next = Array.from({ length: times.length + 1 }, (_, index) => index);
  const indexAt = new Map(times.map((time, index) => [time, index]));
  // Once a range has a winner, skip it for every lower-priority interval.
  const freeAt = (index: number) => {
    while (next[index] !== index) {
      next[index] = next[next[index]];
      index = next[index];
    }
    return index;
  };
  for (const intervals of [pauses, leads, backgrounds]) {
    for (const { start, end, index } of intervals) {
      const until = indexAt.get(end) ?? times.length;
      for (let slot = freeAt(indexAt.get(start)!); slot < until; slot = next[slot]) {
        focused[slot] = index;
        next[slot] = freeAt(slot + 1);
      }
    }
  }
  let previous = 0;
  for (let index = 0; index < times.length; index++) {
    previous = Math.max(previous, started.get(times[index]) ?? 0);
    focused[index] ??= previous;
  }
  return { times, blocks: focused };
}

export function timelineFocus(timeline: FocusTimeline, timeMs: number) {
  "worklet";
  return timeline.blocks[upperBound(timeline.times, timeMs) - 1] ?? 0;
}

export function focusBlock(lyrics: TrackLyrics, blocks: LyricBlock[], timeMs: number) {
  "worklet";
  const timeline = blocks[0]?.focus;
  if (timeline && Number.isFinite(timeMs)) return timelineFocus(timeline, timeMs);
  const pause = blocks.findIndex(block => block.kind === "pause" && timeMs >= block.startMs && timeMs < block.endMs);
  if (pause >= 0) return pause;
  const lead = blocks.findIndex(block => block.kind === "lines" && block.rows[0].line.text.trim() && lyricActive(block.rows[0].line, timeMs));
  if (lead >= 0) return lead;
  const background = blocks.findIndex(block => block.kind === "lines" && block.rows.some(row => row.kind === "background" && lyricActive(row.line, timeMs)));
  if (background >= 0) return background;
  let previous = -1;
  blocks.forEach((block, index) => { const start = block.kind === "pause" ? block.startMs : lyrics.lines[block.line].startMs; if (start !== null && start <= timeMs) previous = index; });
  return previous >= 0 ? previous : 0;
}

export function lyricSeekSeconds(startMs: number, offsetMs: number) { return Math.max(0, (startMs - offsetMs) / 1000); }
