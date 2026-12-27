import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { TrackLyrics, LyricLine } from "../src/types/lyrics";
import type { Track } from "../src/types/music";
import type { PlaybackClock } from "../src/utils/playbackClock";

const motion = { ...await import("../src/utils/lyricsMotion") };
const animatedRows: string[] = [];
mock.module("../src/utils/lyricsMotion", () => ({
  ...motion,
  animateLetter: (...args: Parameters<typeof motion.animateLetter>) => {
    animatedRows.push(args[1].closest<HTMLElement>("[data-row]")!.dataset.row!);
    return motion.animateLetter(...args);
  },
}));

const data: TrackLyrics = {
  status: "lyrics", instrumental: false, sync: "word", hasWordSync: true,
  plainLyrics: null, source: "amll", originalFormat: "ttml", offsetMs: 0,
  language: "en", singers: [], failedProviders: [],
  lines: Array.from({ length: 100 }, (_, index): LyricLine => ({
    text: "Hold this note", startMs: index * 4000, endMs: index * 4000 + 3000,
    segments: [
      { text: "Hold ", startMs: index * 4000, endMs: index * 4000 + 1500, granularity: "word", singer: null },
      { text: "this note", startMs: index * 4000 + 1500, endMs: index * 4000 + 3000, granularity: "word", singer: null },
    ],
    singer: null, translations: [], romanization: [], backgroundVocals: [], key: null,
  })),
};
mock.module("../src/utils/lyricsCache", () => ({
  cachedLyrics: () => data, loadLyrics: async () => data,
}));
const dom = new Window({ url: "http://localhost/" });
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
let now = 0;
const realNow = performance.now;
let wordSplits = 0;
let segmenters = 0;
const Segmenter = Intl.Segmenter;
const observers: ResizeObserverCallback[] = [];
Object.defineProperty(Intl, "Segmenter", { configurable: true, value: class extends Segmenter {
  constructor(...args: ConstructorParameters<typeof Segmenter>) {
    super(...args);
    segmenters++;
  }
  segment(text: string) { wordSplits++; return super.segment(text); }
} });
const { LyricsView } = await import("../src/components/LyricsView");

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: () => ({ lineHeight: "64px", display: "block" }),
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    ResizeObserver: class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {} unobserve() {} disconnect() {}
    },
  });
  Object.defineProperty(dom.document, "hidden", { value: false });
  // Lyrics draw once as they mount, on the same clock as the frames after it.
  performance.now = () => now;
});
afterAll(() => {
  performance.now = realNow;
  Object.defineProperty(Intl, "Segmenter", { configurable: true, value: Segmenter });
  dom.happyDOM.abort();
});

const track = {
  globalId: "qobuz:lyrics-performance", provider: "qobuz", providerTrackId: "lyrics-performance",
  playbackKind: "direct", audio: "", cover: "", nativeCover: null, name: "Test",
  album: "Test", artist: "Test", artists: [], albumArtists: [], durationSeconds: 400,
} satisfies Track;

function clockAt(seconds: number) {
  let time = seconds;
  const listeners = new Set<() => void>();
  const clock: PlaybackClock = {
    get: () => time, getSmooth: () => time, setRunning: () => {}, running: () => true,
    set: next => { time = next; for (const listener of listeners) listener(); },
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return clock;
}

async function paint(clock: PlaybackClock, seconds: number, frameMilliseconds = 1000 / 60) {
  animatedRows.length = 0;
  await act(async () => {
    clock.set(seconds);
    now += frameMilliseconds;
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(now);
  });
}

test("only singing and settling rows animate, including after seeking backward", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(0.5);
  try {
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing autoSync={false} />));
    await paint(clock, 0.5); // First paint initializes every letter, including offscreen lines.
    await paint(clock, 0.516);
    expect(new Set(animatedRows)).toEqual(new Set(["0"]));
    await paint(clock, 200.5);
    await paint(clock, 200.516);
    expect(new Set(animatedRows)).toEqual(new Set(["50"]));
    await paint(clock, 0.5);
    await paint(clock, 0.516);
    expect(new Set(animatedRows)).toEqual(new Set(["0"]));
    expect(container.querySelector('[data-row="0"]')?.getAttribute("aria-current")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("lyrics open on the current line without waiting for a frame", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    frames.clear();
    await act(async () => root.render(<LyricsView track={track} clock={clockAt(200.5)} playing autoSync={false} />));
    expect(container.querySelector('[data-row="50"]')?.getAttribute("aria-current")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a song's first paint leaves unsung letters and the viewport's own style alone", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(0.5);
  try {
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing autoSync={false} />));
    await paint(clock, 0.5);
    await paint(clock, 0.516);
    // The measured height goes on the list that uses it. On the viewport it would be inherited
    // by every letter under it, and each would be styled again.
    const viewport = container.querySelector<HTMLElement>(".lyricsViewport")!;
    const lines = container.querySelector<HTMLElement>(".lyricsLines")!;
    expect(viewport.style.getPropertyValue("--lyrics-viewport-height")).toBe("");
    expect(lines.style.getPropertyValue("--lyrics-viewport-height")).toEndWith("px");
    // Letters the sweep hasn't reached are drawn by the stylesheet alone.
    const sung = [...container.querySelectorAll<HTMLElement>('[data-row="0"] .lyricChar')];
    const unsung = [...container.querySelectorAll<HTMLElement>('[data-row="50"] .lyricChar')];
    expect(sung.some(letter => letter.style.getPropertyValue("--lyric-head") !== "")).toBe(true);
    expect(unsung.length).toBeGreaterThan(0);
    expect(unsung.every(letter => letter.style.getPropertyValue("--lyric-head") === "")).toBe(true);
    const styles = await Bun.file(new URL("../src/components/LyricsView.css", import.meta.url)).text();
    expect(styles).toMatch(/@property --lyrics-viewport-height \{[^}]*inherits: false/);
    expect(styles).toMatch(/\.lyricsViewport:not\(\.lyricsPlain\) \.lyricChar \{\s*--lyric-head: -100%;/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("unrelated player updates do not split every lyric into letters again", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(0.5);
  const seek = mock();
  try {
    const before = segmenters;
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing onSeek={seek} autoSync={false} />));
    expect(segmenters - before).toBe(data.lines.length);
    const splits = wordSplits;
    expect(splits).toBeGreaterThan(0);
    const observerCount = observers.length;
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing onSeek={seek} autoSync={false} arriving />));
    expect(wordSplits).toBe(splits);
    expect(observers.length).toBe(observerCount);
    const line = container.querySelector<HTMLButtonElement>('[data-row="1"]')!;
    await act(async () => line.click());
    expect(seek).toHaveBeenCalledWith(4);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("frozen lyrics stay idle on clock updates and catch up when shown", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(0.5);
  try {
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing shown={false} autoSync={false} />));
    await paint(clock, 0.5);
    expect(container.querySelector('[data-row="0"]')?.getAttribute("aria-current")).toBe("true");
    // The held letters finish easing first.
    for (let frame = 0; frames.size && frame < 200; frame++) await paint(clock, 0.5);
    await act(async () => clock.set(200.5));
    expect(frames.size).toBe(0);
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing autoSync={false} />));
    expect(frames.size).toBe(1);
    await paint(clock, 200.5);
    expect(container.querySelector('[data-row="50"]')?.getAttribute("aria-current")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test.each([60, 144])("line transitions at %i Hz move only nearby groups, including after a seek", async refreshRate => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(103.98);
  try {
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing autoSync={false} />));
    const viewport = container.querySelector<HTMLElement>(".lyricsViewport")!;
    Object.defineProperties(viewport, { clientHeight: { value: 600 }, clientWidth: { value: 760 } });
    const lines = container.querySelector<HTMLElement>(".lyricsLines")!;
    Object.defineProperties(lines, { offsetHeight: { value: 10_000 }, offsetTop: { value: 0 } });
    const groups = Array.from(container.querySelectorAll<HTMLElement>(".lyricGroup"));
    for (const [index, group] of groups.entries()) {
      Object.defineProperties(group, { offsetTop: { value: index * 100 }, offsetHeight: { value: 80 } });
    }
    observers[observers.length - 1]([], {} as ResizeObserver);
    await paint(clock, 103.98, 1000 / refreshRate);
    await paint(clock, 104.01, 1000 / refreshRate);
    await paint(clock, 104.026, 1000 / refreshRate);
    const moving = groups.filter(group => group.style.transform !== "");
    expect(moving.length).toBeGreaterThan(0);
    expect(moving.length).toBeLessThan(25);
    expect(groups[0].style.transform).toBe("");
    expect(groups[99].style.transform).toBe("");
    expect(groups[26].style.transform).not.toBe("");
    expect(groups.filter(group => group.dataset.nearby === "true").length).toBeLessThan(25);
    expect(groups[26].dataset.nearby).toBe("true");
    await paint(clock, 200.5, 1000 / refreshRate);
    await paint(clock, 203.98, 1000 / refreshRate);
    await paint(clock, 204.01, 1000 / refreshRate);
    await paint(clock, 204.026, 1000 / refreshRate);
    expect(groups.filter(group => group.style.transform !== "").length).toBeLessThan(25);
    expect(groups[26].style.transform).toBe("");
    expect(groups[51].style.transform).not.toBe("");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test.each([false, true])("manual scrolling settles the lyric ripple without snapping (playing=%s)", async playing => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clock = clockAt(103.98);
  try {
    await act(async () => root.render(<LyricsView track={track} clock={clock} playing={playing} autoSync={false} />));
    const viewport = container.querySelector<HTMLElement>(".lyricsViewport")!;
    Object.defineProperties(viewport, { clientHeight: { value: 600 }, clientWidth: { value: 760 } });
    const lines = container.querySelector<HTMLElement>(".lyricsLines")!;
    Object.defineProperties(lines, { offsetHeight: { value: 10_000 }, offsetTop: { value: 0 } });
    const groups = Array.from(container.querySelectorAll<HTMLElement>(".lyricGroup"));
    for (const [index, group] of groups.entries()) {
      Object.defineProperties(group, { offsetTop: { value: index * 100 }, offsetHeight: { value: 80 } });
    }
    observers[observers.length - 1]([], {} as ResizeObserver);
    await paint(clock, 103.98);
    await paint(clock, 104.01);
    await paint(clock, 104.026);
    const offset = (group: HTMLElement) => Number(group.style.transform.match(/translate3d\(0, ([-\d.]+)px, 0\)/)?.[1] ?? 0);
    const before = offset(groups[26]);
    expect(before).toBeGreaterThan(20);
    const wheel = new dom.WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
    await act(async () => { viewport.dispatchEvent(wheel); });
    expect(wheel.defaultPrevented).toBe(false);
    expect(viewport.dataset.following).toBe("false");
    // Native scrolling remains in charge of the wheel's distance.
    viewport.scrollTop += 120;
    const manualScroll = viewport.scrollTop;
    await paint(clock, 104.042);
    expect(Math.abs(offset(groups[26]) - before)).toBeLessThan(20);
    expect(viewport.scrollTop).toBe(manualScroll);
    for (let frame = 0; frame < 180; frame++) await paint(clock, 104.042);
    expect(groups.every(group => group.style.transform === "")).toBe(true);
    await paint(clock, 108.5);
    expect(viewport.scrollTop).toBe(manualScroll);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("held-note release excludes future notes and keeps the sung note's trailing animation", () => {
  const letter = motion.letterMotion(data.lines[1].segments[0], 0, 4);
  expect(motion.releasing(letter, 0)).toBe(false);
  expect(motion.releasing(letter, 4000)).toBe(true);
  expect(motion.releasing(letter, 5500)).toBe(true);
  expect(motion.releasing(letter, 5949)).toBe(true);
  expect(motion.releasing(letter, 5950)).toBe(false);
});
