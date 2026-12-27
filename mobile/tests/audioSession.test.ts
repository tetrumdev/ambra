import { expect, mock, test } from "bun:test";

test("a change iOS never answers doesn't hold up the songs after it", async () => {
  let calls = 0;
  mock.module("expo-audio", () => ({ setAudioModeAsync: () => { calls++; return new Promise(() => {}); }, setIsAudioActiveAsync: async () => {} }));
  const { configureAudioSession } = await import("../src/audioSession");
  const started = Date.now();
  await configureAudioSession(false);
  await configureAudioSession(true);
  expect(calls).toBe(2);
  expect(Date.now() - started).toBeLessThan(7000);
}, 10_000);
