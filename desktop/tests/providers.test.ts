import { afterEach, beforeEach, expect, test } from "bun:test";
import { demo, described } from "./fixtures/providers";
import type { Track } from "../src/types/music";

const saved = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  saved.clear();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
  } });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

/** The store as a freshly started app has it. */
let starts = 0;
const start = () => import(`../src/utils/providers?start=${++starts}`) as Promise<typeof import("../src/utils/providers")>;
const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
const server = (list: unknown[]) => async (path: string) => path === "/api/providers" ? Response.json({ providers: list }) : new Response(svg);
const ids = (store: typeof import("../src/utils/providers")) => store.providers().map(provider => provider.id);

test("names, icons, order and artwork rules are there on the next start, without a server", async () => {
  const store = await start();
  let changes = 0;
  store.subscribeProviders(() => changes++);
  await store.refreshProviders(server([described("spotify"), demo, described("tidal"), described("qobuz")]));
  const next = await start();
  await next.refreshProviders(async () => { throw new TypeError("offline"); }).catch(() => {});
  expect(ids(next)).toEqual(["qobuz", "demo", "tidal", "spotify"]);
  expect(next.provider("demo")).toEqual(store.provider("demo")!);
  expect(next.provider("demo")!.icon).toStartWith("data:image/svg+xml,");
  expect(next.artworkProvider(new URL("https://a.demo-cdn.example/x_600.jpg"))?.id).toBe("demo");
  expect(next.artworkProvider(new URL("https://demo-cdn.example.evil/x_600.jpg"))).toBeUndefined();

  // The same answer again redraws nothing and loads no logo twice.
  const before = changes;
  const asked: string[] = [];
  await store.refreshProviders(async path => { asked.push(path); return server([described("spotify"), demo, described("tidal"), described("qobuz")])(path); });
  expect(changes).toBe(before);
  expect(asked).toEqual(["/api/providers"]);
});

test("a server from before this keeps today's three services", async () => {
  const store = await start();
  expect(ids(store)).toEqual(["qobuz", "tidal", "spotify"]);
  await store.refreshProviders(server([demo]));
  expect(ids(store)).toEqual(["demo"]);
  await store.refreshProviders(async () => new Response(null, { status: 404 }));
  expect(ids(store)).toEqual(["qobuz", "tidal", "spotify"]);
  expect(store.providers().every(store.isInstalled)).toBe(true);
  // Any other failure changes nothing.
  await expect(store.refreshProviders(async () => new Response(null, { status: 503 }))).rejects.toThrow();
  expect(ids(store)).toEqual(["qobuz", "tidal", "spotify"]);
});

test("the built-in services say what their manifests do", async () => {
  const store = await start();
  for (const { id, name, display, login, artwork, capabilities } of store.builtInProviders) {
    const manifest = store.parseProviders([described(id)])[0];
    expect({ name, login, thumbnail: artwork.thumbnail, lossless: display.lossless, order: display.order, mixes: display.mixesTitle, albums: display.albumsTitle })
      .toEqual({ name: manifest.name, login: manifest.login, thumbnail: manifest.artwork.thumbnail, lossless: manifest.display.lossless,
        order: manifest.display.order, mixes: manifest.display.mixesTitle, albums: manifest.display.albumsTitle });
    expect(manifest.capabilities).toEqual(expect.arrayContaining(capabilities));
  }
});

test("malformed descriptors are dropped and an icon can only be drawn from its own text", async () => {
  const store = await start();
  const list = store.parseProviders([null, "x", { id: "../x", name: "X" }, { id: "local", name: "X" }, { id: "nameless" },
    { ...demo, icon: "https://tracker.example/pixel.png" }, { id: "bare", name: "Bare", display: 5, login: null, state: "??" }]);
  expect(list.map(provider => provider.id)).toEqual(["bare", "demo"]);
  expect(list[1].icon).toBeNull();
  expect(list[0]).toMatchObject({ state: "stopped", capabilities: [], login: { pages: [], redirects: [], manualCallback: false } });
});

test("abilities follow the signed-in account, and a service that can't play says why", async () => {
  const store = await start();
  const narrowed = { ...described("spotify"), account: { signedIn: true, capabilities: ["search"] } };
  store.setProviders([narrowed, described("tidal", "notInstalled"), described("qobuz", "disabled"), { ...demo, state: "failed" }]);
  expect(store.providerCan("spotify", "search")).toBe(true);
  expect(store.providerCan("spotify", "connect")).toBe(false);
  expect(store.providerCan("tidal", "credits")).toBe(true);
  expect(store.providerCan("unheard-of", "search")).toBe(false);
  expect(store.providerProblem("tidal")).toContain("isn’t installed");
  expect(store.providerProblem("unheard-of")).toContain("isn’t installed");
  expect(store.providerProblem("qobuz")).toContain("turned off");
  expect(store.providerProblem("demo")).toContain("stopped working");
  expect(store.providerProblem("spotify")).toBe("Signed out of Spotify");
});

test("artwork sizes are replaced as the server does it", async () => {
  const { resizeArtwork } = await start();
  const sized = { after: "_", size: "300", only: ["max", "#"] };
  expect(resizeArtwork("/images/06_34_600.jpg", sized)).toBe("/images/06_34_300.jpg");
  expect(resizeArtwork("/images/id_max.jpg", sized)).toBe("/images/id_300.jpg");
  expect(resizeArtwork("/images/artist_portrait.jpg", sized)).toBe("/images/artist_portrait.jpg");
  expect(resizeArtwork("/images/id/1280x1280.jpg", { after: "", size: "320x320", only: [] })).toBe("/images/id/320x320.jpg");
});

test("saved data naming any service stays valid", async () => {
  const { isSavedTrack } = await import("../src/utils/playlistStorage");
  const { entityProvider } = await import("../src/utils/browse");
  const { sharedPlaylistOrder } = await import("../src/utils/playlistOrder");
  const track = { globalId: "gone:1", provider: "gone", providerTrackId: "1", audio: "", cover: "", name: "", album: "", artist: "",
    playbackKind: "direct", durationSeconds: 1, artists: [], albumArtists: [] } as unknown as Track;
  expect(isSavedTrack(track)).toBe(true);
  expect(isSavedTrack({ ...track, provider: "../gone" })).toBe(false);
  expect(entityProvider("gone:album:1")).toBe("gone");
  expect(sharedPlaylistOrder(JSON.stringify({ gone: ["a"], spotify: [] }), { ambra: ["b"] })).toEqual({ ambra: ["b"], gone: ["a"], spotify: [] });
});
