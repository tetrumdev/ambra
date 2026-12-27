import { afterEach, expect, test } from "bun:test";
import { loadDiscover, loadRecommendationMix, type RemoteTrack } from "../src/api/server";
import { setServerForTesting } from "../src/api/serverConnection";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const remote: RemoteTrack = {
  id: "tidal:42", provider: "tidal", providerTrackId: "42", title: "Song", primaryArtist: { providerId: "7", name: "Artist", imageUrl: null },
  artists: [{ providerId: "7", name: "Artist", imageUrl: null }], album: { providerId: "8", title: "Album", coverUrl: "https://resources.tidal.com/cover.jpg", artists: [], genres: [], releaseDate: null, version: null, label: null, upc: null },
  durationSeconds: 180, playback: { kind: "dash", url: "/api/providers/tidal/tracks/42/manifest.mpd" }, version: null,
  trackNumber: null, discNumber: null, explicit: false, isrc: "GB123", copyright: null, quality: null, maximumSamplingRateKHz: null, maximumBitDepth: null,
};

test("mix covers load through the connected server", async () => {
  setServerForTesting("http://paired-server:38147", "paired-token");
  globalThis.fetch = (async (url, init) => {
    expect(String(url)).toBe("http://paired-server:38147/api/recommendations/mixes");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return Response.json({ mixes: [{ id: "genre-1", title: "Shoegaze Mix", detail: "Slowdive", albumImageUrls: ["/api/music/local/files/a.jpg"] }], status: "ready", refreshAfterMs: null });
  }) as typeof fetch;
  const value = await loadDiscover(new AbortController().signal);
  expect(value.mixes[0].albumImageUrls).toEqual(["http://paired-server:38147/api/music/local/files/a.jpg?access_token=2.paired-token"]);
});

test("an Ambra mix holds catalog songs, history songs and local files, all playable from the connected server", async () => {
  setServerForTesting("http://paired-server:38147", "paired-token");
  globalThis.fetch = (async url => {
    expect(String(url)).toBe("http://paired-server:38147/api/recommendations/mixes/artist-7");
    return Response.json([remote,
      { globalId: "local:a", provider: "local", audio: "/api/music/local/files/a.flac", cover: "/api/music/local/files/a.jpg" },
      { globalId: "qobuz:9", provider: "qobuz", audio: "http://127.0.0.1:38147/api/providers/qobuz/tracks/9/stream", cover: "https://static.qobuz.com/a.jpg" }]);
  }) as typeof fetch;
  const [catalog, local, history] = await loadRecommendationMix("ambra", "artist-7", new AbortController().signal);
  expect(catalog.audio).toBe("http://paired-server:38147/api/providers/tidal/tracks/42/manifest.mpd?access_token=2.paired-token");
  expect(catalog).toMatchObject({ globalId: "tidal:42", artist: "Artist", name: "Song", album: "Album", playbackKind: "dash", cover: remote.album!.coverUrl });
  expect(local.audio).toBe("http://paired-server:38147/api/music/local/files/a.flac?access_token=2.paired-token");
  expect(local.cover).toBe("http://paired-server:38147/api/music/local/files/a.jpg?access_token=2.paired-token");
  expect(history.audio).toBe("http://paired-server:38147/api/providers/qobuz/tracks/9/stream?access_token=2.paired-token");
});

test("outages are surfaced without inventing recommendations", async () => {
  globalThis.fetch = (async () => Response.json({ error: "Unavailable" }, { status: 503 })) as typeof fetch;
  expect(loadDiscover(new AbortController().signal)).rejects.toThrow("Unavailable");
});

test("request cancellation reaches transport", async () => {
  const controller = new AbortController();
  controller.abort();
  globalThis.fetch = (async (_, init) => { init?.signal?.throwIfAborted(); throw new Error("Should abort"); }) as typeof fetch;
  expect(loadDiscover(controller.signal)).rejects.toThrow();
});
