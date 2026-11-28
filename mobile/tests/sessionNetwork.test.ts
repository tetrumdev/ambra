import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const foreground = new Set<(state: string) => void>();
mock.module("expo-secure-store", () => ({
  getItemAsync: async (key: string) => key === "ambra.session" ? null : key === "ambra.token" ? "isolated-test-token" : "isolated-test-payload",
  setItemAsync: async () => {}, deleteItemAsync: async () => {},
}));
mock.module("react-native", () => ({ AppState: {
  addEventListener: (_event: string, listener: (state: string) => void) => {
    foreground.add(listener); return { remove: () => foreground.delete(listener) };
  },
} }));
mock.module("../modules/ambra-network/src", () => ({
  nativeNetworkAvailable: true,
  networkCall: async () => ({ baseUrl: "http://isolated.test" }),
}));
const client = await import("../src/client");
const originalFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = originalFetch; });
beforeEach(async () => { await client.restore(); });
const snapshot = (instanceId = "first", queue = true) => ({
  instanceId, revision: 2, queueRevision: 7, playing: false, positionSeconds: 0,
  duration: 0, buffering: false, error: null, output: null, outputOnline: false,
  ...(queue ? { queue: { version: 1, current: null, upcoming: [], tracks: [] } } : {}),
});
const respond = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("ownership refresh omits unchanged queue and fetches a full snapshot after server replacement", async () => {
  const paths: string[] = [];
  let replacement = false;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname + new URL(String(url)).search;
    paths.push(path);
    return respond(snapshot(replacement ? "replacement" : "first", !path.includes("queue=")));
  }) as unknown as typeof fetch;
  const stop = new AbortController();
  await client.refreshSession(stop.signal);
  await client.refreshSession(stop.signal);
  expect(paths).toEqual(["/api/session", "/api/session?queue=7&patches=1"]);
  expect(client.sessionView()?.queue.tracks).toEqual([]);
  replacement = true;
  await client.refreshSession(stop.signal);
  expect(paths.slice(-2)).toEqual(["/api/session?queue=7&patches=1", "/api/session"]);
  expect(client.sessionView()?.instanceId).toBe("replacement");
});

test("polling removes foreground abort listeners on every successful poll and teardown", async () => {
  const added = AbortSignal.prototype.addEventListener;
  const removed = AbortSignal.prototype.removeEventListener;
  const listeners = new Map<AbortSignal, Set<unknown>>();
  AbortSignal.prototype.addEventListener = function(this: AbortSignal, ...args: Parameters<AbortSignal["addEventListener"]>) {
    const [type, listener] = args;
    if (type === "abort") {
      const set = listeners.get(this) ?? new Set(); set.add(listener); listeners.set(this, set);
    }
    return added.apply(this, args);
  };
  AbortSignal.prototype.removeEventListener = function(this: AbortSignal, ...args: Parameters<AbortSignal["removeEventListener"]>) {
    const [type, listener] = args;
    if (type === "abort") listeners.get(this)?.delete(listener);
    return removed.apply(this, args);
  };
  const stop = new AbortController();
  let polls = 0;
  globalThis.fetch = (async () => {
    polls++;
    if (polls === 100) stop.abort();
    return respond(snapshot());
  }) as unknown as typeof fetch;
  try {
    await client.follow(stop.signal);
    expect(polls).toBe(100);
    expect([...listeners.values()].reduce((sum, set) => sum + set.size, 0)).toBe(0);
    expect(foreground.size).toBe(0);
  } finally {
    AbortSignal.prototype.addEventListener = added;
    AbortSignal.prototype.removeEventListener = removed;
  }
});

test("Expo's fetch failing to connect marks the server unreachable without showing the raw error", async () => {
  globalThis.fetch = (async () => respond(snapshot())) as unknown as typeof fetch;
  await client.refreshSession(new AbortController().signal);
  expect(client.serverAnswering()).toBe(true);
  await Bun.sleep(2); // reachability compares millisecond timestamps
  // expo/fetch's FetchError: a plain Error, not React Native's TypeError.
  globalThis.fetch = (async () => { throw new Error("fetch failed: Could not connect to the server."); }) as unknown as typeof fetch;
  const failure = await client.refreshSession(new AbortController().signal).catch((error: Error) => error);
  expect(client.serverAnswering()).toBe(false);
  expect(String(failure)).not.toContain("fetch failed");
});

test("Qobuz songs play on the phone as HLS, which Apple's player can seek", () => {
  expect(client.phonePlaybackSource("/api/providers/qobuz/tracks/11339501/stream")).toBe("/api/providers/qobuz/tracks/11339501/playlist.m3u8");
  expect(client.phonePlaybackSource("/api/providers/qobuz/tracks/7/stream?access_token=x")).toBe("/api/providers/qobuz/tracks/7/playlist.m3u8?access_token=x");
  // Others are left as they are.
  for (const source of ["/api/providers/tidal/tracks/7/playlist.m3u8", "/api/providers/spotify/tracks/7/stream", "/api/downloads/play/qobuz/7", "/api/providers/qobuz/tracks/7/streamed"]) {
    expect(client.phonePlaybackSource(source)).toBe(source);
  }
  // The server's FLAC downloads play as HLS too; its other downloads stay as they are.
  const flac = (id: string) => id === "qobuz:7";
  expect(client.phonePlaybackSource("/api/downloads/play/qobuz/7", flac)).toBe("/api/downloads/play/qobuz/7/playlist.m3u8");
  expect(client.phonePlaybackSource("/api/downloads/play/qobuz/7?access_token=x", flac)).toBe("/api/downloads/play/qobuz/7/playlist.m3u8?access_token=x");
  expect(client.phonePlaybackSource("/api/downloads/play/tidal/9", flac)).toBe("/api/downloads/play/tidal/9");
});
