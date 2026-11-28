import { expect, test } from "bun:test";
import { lyricWindows, timingKey } from "../../desktop/src/utils/lyricsSyncModel";
import type { TrackLyrics } from "../../desktop/src/utils/lyricsWire";
import { lyricSyncFor, lyricSyncKeys, sharedLyricSync } from "../src/lyricSync";

const line = (startMs: number, text: string) => ({ text, startMs, endMs: startMs + 2000, segments: [], words: [], singer: null, translations: [], romanization: [], backgroundVocals: [], key: null });
const lyrics = { status: "lyrics", instrumental: false, sync: "line", hasWordSync: false, plainLyrics: null, lines: [line(1000, "one"), line(4000, "two")], source: "lrclib", originalFormat: "lrc", offsetMs: 0, language: null, singers: [], failedProviders: [] } as TrackLyrics;

test("the phone uses the auto-sync and timing desktop saved on the server", () => {
  const evidence = { "qobuz:1": { timing: timingKey(lyrics, lyricWindows(lyrics)), bestMs: 1200, prominence: 6, margin: 1, vocalEndMs: null, ending: 3 } };
  const state = (values: Record<string, unknown>) => sharedLyricSync(key => key in values ? JSON.stringify(values[key]) : null);
  const on = { [lyricSyncKeys.preferences]: { ui: { autoSyncLyrics: true, lyricsOffsetMs: -100 } }, [lyricSyncKeys.autoSync]: evidence };
  expect(lyricSyncFor(state(on), "qobuz:1", lyrics)).toEqual({ correctionMs: 1200, unsynced: false, auto: true });
  expect(state(on).globalMs).toBe(-100);
  // A listener's own correction wins over auto-sync, as on desktop.
  expect(lyricSyncFor(state({ ...on, [lyricSyncKeys.overrides]: { "qobuz:1": { correctionMs: 300 } } }), "qobuz:1", lyrics).correctionMs).toBe(300);
  // Auto-sync turned off on desktop, or found for different lyrics, changes nothing.
  expect(lyricSyncFor(state({ ...on, [lyricSyncKeys.preferences]: { ui: { autoSyncLyrics: false } } }), "qobuz:1", lyrics).correctionMs).toBe(0);
  expect(lyricSyncFor(state(on), "qobuz:1", { ...lyrics, offsetMs: 500 }).correctionMs).toBe(0);
});
