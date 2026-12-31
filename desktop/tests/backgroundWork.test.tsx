import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { usePlaylistImprovement } from "../src/hooks/usePlaylistImprovement";
import { updateServiceAvailability, useServiceAvailability } from "../src/hooks/useServiceAvailability";
import { usePlaybackNotice } from "../src/hooks/useSustained";
import { createPlaybackClock } from "../src/utils/playbackClock";
import { useServicePlaylists } from "../src/hooks/useServicePlaylists";
import { refreshServerDownloads, useDownloadJobs } from "../src/utils/offlineDownloads";
import type { RemoteTrack, StreamingProvider } from "../src/api/server";
import type { Playlist, Track } from "../src/types/music";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
const services = { tidal: true, qobuz: false, spotify: false };
let root: Root;

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
  });
  updateServiceAvailability(services);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  globalThis.fetch = originalFetch;
  localStorage.clear();
});
afterAll(() => { dom.happyDOM.abort(); });

test("failed background playlist scans retry at the next scheduled check", async () => {
  const playlists: Playlist[] = [{ id: "one", name: "One", trackIds: ["tidal:one"] }];
  let attempts = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/api/search/providers")) {
      if (++attempts <= 3) return new Response(null, { status: 503 });
      return Response.json({ providers: [] });
    }
    return Response.json(services);
  }) as typeof fetch;
  const originalTimeout = dom.setTimeout;
  const originalInterval = dom.setInterval;
  let firstCheck!: () => void;
  let periodicCheck!: () => void;
  dom.setTimeout = ((callback, delay) => {
    if (delay === 60_000) { firstCheck = callback; return 0; }
    return originalTimeout.call(dom, callback, delay);
  }) as typeof dom.setTimeout;
  dom.setInterval = ((callback, delay) => {
    if (delay === 900_000) { periodicCheck = callback; return 0; }
    return originalInterval.call(dom, callback, delay);
  }) as typeof dom.setInterval;
  function View() {
    usePlaylistImprovement(playlists, [{ globalId: "tidal:one", provider: "tidal" } as Track], () => true, true);
    return null;
  }
  try {
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<View />));
    await act(async () => firstCheck());
    expect(attempts).toBe(1);
    await act(async () => periodicCheck());
    expect(attempts).toBe(2);
  } finally {
    dom.setTimeout = originalTimeout;
    dom.setInterval = originalInterval;
  }
});

test("service playlist refreshes retain identical listings and apply real changes", async () => {
  let name = "One";
  let listings = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/api/providers/tidal/playlists")) {
      listings++;
      return Response.json([{ id: "one", name, trackCount: 0, editable: true }]);
    }
    return Response.json(services);
  }) as typeof fetch;
  let store!: ReturnType<typeof useServicePlaylists>;
  function View() {
    store = useServicePlaylists(null, true);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<View />));
  const initial = store.playlists;
  expect(initial.map(playlist => playlist.name)).toEqual(["One"]);
  await act(async () => store.refresh());
  expect(listings).toBe(2);
  expect(store.playlists).toBe(initial);
  name = "Renamed";
  await act(async () => store.refresh());
  expect(store.playlists.map(playlist => playlist.name)).toEqual(["Renamed"]);
});

test("library stats load unopened playlists for enabled services and drop unlisted tracks", async () => {
  const connected = { tidal: true, qobuz: true, spotify: true };
  updateServiceAvailability(connected);
  const playlist = (id: string) => ({ id, name: id, trackCount: 1, editable: false });
  let tidalPlaylists = [playlist("one"), playlist("two")];
  let qobuzUnavailable = true;
  const requested: string[] = [];
  globalThis.fetch = (async (input) => {
    const path = String(input).match(/\/api\/providers\/(tidal|qobuz|spotify)\/playlists(?:\/(\w+))?$/);
    if (!path) return Response.json(connected);
    const provider = path[1] as StreamingProvider;
    const id = path[2];
    if (!id) return Response.json(provider === "tidal" ? tidalPlaylists : [playlist("one")]);
    requested.push(`${provider}:${id}`);
    if (provider === "qobuz" && qobuzUnavailable) return new Response(null, { status: 503 });
    const trackId = `${provider}:song`;
    const track: RemoteTrack = {
      id: trackId, provider, providerTrackId: "song", title: "Song", version: null,
      primaryArtist: { providerId: "artist", name: "Artist", imageUrl: null },
      artists: [], album: null, durationSeconds: 200, trackNumber: null, discNumber: null,
      explicit: false, isrc: null, copyright: null, quality: null,
      maximumSamplingRateKHz: null, maximumBitDepth: null,
      playback: { kind: "direct", url: "/api/stream/song" },
    };
    return Response.json({
      playlist: playlist(id), entries: [], revision: "1", tracks: [track], unavailableCount: 0,
    });
  }) as typeof fetch;
  let store!: ReturnType<typeof useServicePlaylists>;
  function View({ sources }: { sources: Record<StreamingProvider, boolean> }) {
    store = useServicePlaylists(null, true, false, sources);
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = (tidal: boolean, qobuz: boolean) => act(async () => {
    root.render(<View sources={{ tidal, qobuz, spotify: false }} />);
  });
  const ids = () => store.statsTracks.map(track => track.globalId).sort();
  try {
    await render(false, false);
    expect(requested).toEqual([]);
    await render(true, true);
    expect(requested.sort()).toEqual(["qobuz:one", "tidal:one", "tidal:two"]);
    expect(ids()).toEqual(["tidal:song"]);
    qobuzUnavailable = false;
    await act(async () => store.refresh());
    expect(ids()).toEqual(["qobuz:song", "tidal:song"]);
    await render(true, false);
    expect(ids()).toEqual(["tidal:song"]);
    tidalPlaylists = [];
    await act(async () => store.refresh());
    expect(ids()).toEqual([]);
  } finally {
    await act(async () => updateServiceAvailability(services));
  }
});

test("download progress renders job subscribers while availability changes reach the library", async () => {
  let done = 0;
  let entries: { id: string }[] = [];
  globalThis.fetch = (async (url) => String(url).endsWith("/api/downloads")
    ? Response.json({ entries, jobs: [{ id: 1, done }] }) : Response.json(services)) as typeof fetch;
  let availabilityRenders = 0;
  let latestProgress = -1;
  function Availability() {
    useServiceAvailability();
    availabilityRenders++;
    return null;
  }
  function Jobs() {
    latestProgress = useDownloadJobs()[0]?.done ?? -1;
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<><Availability /><Jobs /></>));
  const initialRenders = availabilityRenders;
  for (done = 0; done < 5; done++) {
    await act(async () => refreshServerDownloads());
    expect(latestProgress).toBe(done);
  }
  expect(availabilityRenders).toBe(initialRenders);
  entries = [{ id: "tidal:one" }];
  await act(async () => refreshServerDownloads());
  expect(availabilityRenders).toBe(initialRenders + 1);
});

test("service adds appear before the POST resolves, serialize and reconcile once after a failure", async () => {
  updateServiceAvailability(services);
  const playlist = { id: "fast", name: "Fast", trackCount: 0, editable: true };
  const writes: string[] = [];
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/playlists")) return Response.json([playlist]);
    if (!String(url).endsWith("/playlists/fast")) return Response.json(services);
    if (init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)).track.globalId);
      await gate;
      return writes.length === 1 ? Response.json({ error: "Denied" }, { status: 403 }) : Response.json({ ok: true });
    }
    reads++;
    return Response.json({ playlist: { ...playlist, trackCount: 1 }, revision: "2", entries: [], unavailableCount: 0,
      tracks: [{ id: "tidal:b", provider: "tidal", providerTrackId: "b", title: "B",
        primaryArtist: { name: "Artist" }, artists: [], playback: { kind: "direct", url: "/api/b" } }] });
  }) as typeof fetch;
  let store!: ReturnType<typeof useServicePlaylists>;
  function View() { store = useServicePlaylists(null, true); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<View />));
  const id = "service:tidal:fast";
  const song = (name: string) => ({ globalId: `tidal:${name}`, name }) as Track;
  await act(async () => {
    store.addTrack(id, song("a"));
    store.addTracks(id, [song("a"), song("b")]);
  });
  expect(writes).toEqual(["tidal:a"]);
  expect(store.playlists[0].trackIds).toEqual(["tidal:a", "tidal:b"]);
  await act(async () => release());
  expect(writes).toEqual(["tidal:a", "tidal:b"]);
  expect(reads).toBe(1);
  expect(store.playlists[0].trackIds).toEqual(["tidal:b"]);
  expect(store.error).toContain("Denied");
  expect(store.busy.has(id)).toBe(false);
});

test("undoing a service add waits for it to arrive, then removes just those songs", async () => {
  updateServiceAvailability(services);
  const there = ["old"];
  const removals: string[][] = [];
  let refuse = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const listing = () => ({ id: "fast", name: "Fast", trackCount: there.length, editable: true });
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/playlists")) return Response.json([listing()]);
    if (!String(url).endsWith("/playlists/fast")) return Response.json(services);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.action === "remove") {
        removals.push(body.trackIds);
        for (const id of body.trackIds) there.splice(there.indexOf(id), 1);
        return Response.json({ ok: true });
      }
      await gate;
      if (refuse) return Response.json({ error: "Denied" }, { status: 403 });
      there.push(body.track.globalId.split(":")[1]);
      return Response.json({ ok: true });
    }
    return Response.json({ playlist: listing(), revision: "2", entries: [], unavailableCount: 0,
      tracks: there.map(id => ({ id: `tidal:${id}`, provider: "tidal", providerTrackId: id, title: id,
        primaryArtist: { name: "Artist" }, artists: [], playback: { kind: "direct", url: `/api/${id}` } })) });
  }) as typeof fetch;
  let store!: ReturnType<typeof useServicePlaylists>;
  function View() { store = useServicePlaylists("service:tidal:fast", true); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<View />));
  const id = "service:tidal:fast";
  const song = (name: string) => ({ globalId: `tidal:${name}`, name }) as Track;
  let undone: unknown;
  await act(async () => {
    store.addTracks(id, [song("a"), song("b")]);
    void store.undoAdd(id, ["tidal:a", "tidal:b"]).then(result => { undone = result; });
  });
  expect(removals).toEqual([]);
  await act(async () => { release(); await Bun.sleep(20); });
  expect(removals).toEqual([["a", "b"]]);
  expect(undone).toBe(true);
  expect(there).toEqual(["old"]);
  expect(store.playlists[0].trackIds).toEqual(["tidal:old"]);

  // The service turned the song down, so there is nothing to take out and nothing is sent.
  refuse = true;
  await act(async () => { store.addTrack(id, song("c")); undone = await store.undoAdd(id, ["tidal:c"]); });
  expect(undone).toBe(false);
  expect(removals).toHaveLength(1);
});

test("a failed background refresh keeps the playlists and says nothing", async () => {
  updateServiceAvailability(services);
  let failing: "nothing" | "status" | "listing" = "nothing";
  globalThis.fetch = (async (url) => {
    const listing = String(url).endsWith("/playlists");
    if (failing === (listing ? "listing" : "status")) throw new DOMException("signal timed out", "TimeoutError");
    return Response.json(listing ? [{ id: "one", name: "One", trackCount: 0, editable: true }] : services);
  }) as typeof fetch;
  let store!: ReturnType<typeof useServicePlaylists>;
  function View() { store = useServicePlaylists(null, true); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<View />));
  for (failing of ["status", "listing"] as const) {
    await act(async () => store.refresh());
    expect(store.error).toBeNull();
    expect(store.groups.map(group => [group.playlists.length, group.error])).toEqual([[1, null]]);
  }
});

test("playback errors surface only once wanted music has stayed silent", async () => {
  const clock = createPlaybackClock();
  let notice: string | null | undefined;
  function View({ error, playing }: { error: string | null; playing: boolean }) {
    notice = usePlaybackNotice(error, playing, clock, 20);
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = async (error: string | null, playing: boolean) => act(async () => root.render(<View error={error} playing={playing} />));
  const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  // Paused: nothing to interrupt.
  await render("Desk is offline", false);
  await wait();
  expect(notice).toBeNull();
  // Playing on regardless.
  await act(async () => clock.setRunning(true));
  await render("Could not open audio source", true);
  await wait();
  expect(notice).toBeNull();
  // Silent, but back in time.
  await act(async () => clock.setRunning(false));
  expect(notice).toBeNull();
  await render(null, true);
  await wait();
  expect(notice).toBeNull();
  // The error stops the music for good.
  await render("Could not open audio source", false);
  expect(notice).toBeNull();
  await wait();
  expect(notice).toBe("Could not open audio source");
  await render(null, true);
  expect(notice).toBeNull();
});
