import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTrackSearch } from "../src/hooks/useTrackSearch";
import type { SearchProvider } from "../src/api/server";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
let root: Root;
type Held = { query: string; provider: string; answer: (names: string[]) => void; fail: () => void };
let requests: Held[] = [];
/** Every state rendered, so a single wrong frame is caught. */
let seen: ReturnType<typeof useTrackSearch>[] = [];

beforeAll(() => {
  Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.fetch = ((input: string) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/search/providers") return Promise.resolve(Response.json({ providers: ["tidal", "qobuz", "spotify"] }));
    if (url.pathname !== "/api/search/catalog") return Promise.resolve(Response.json({ tidal: true, qobuz: true, spotify: true }));
    // Deliberately deaf to its abort signal, like an answer already on its way.
    return new Promise<Response>(resolve => requests.push({
      query: url.searchParams.get("query")!, provider: url.searchParams.get("provider")!,
      answer: names => resolve(Response.json({ tracks: [], albums: [], artists: names.map(name => ({ id: `${url.searchParams.get("provider")}:${name}`, provider: url.searchParams.get("provider"), name, imageUrl: null })) })),
      fail: () => resolve(Response.json({ error: "down" }, { status: 500 })),
    }));
  }) as typeof fetch;
});
afterEach(async () => { await act(async () => root.unmount()); requests = []; seen = []; });
afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });

function Probe({ query, provider }: { query: string; provider: SearchProvider }) {
  seen.push(useTrackSearch(query, provider));
  return null;
}
async function search(query: string, provider: SearchProvider) {
  await act(async () => { root.render(<Probe query={query} provider={provider} />); });
}
async function until(ready: () => boolean) {
  for (let tries = 0; tries < 200 && !ready(); tries++) await act(async () => { await Bun.sleep(10); });
  expect(ready()).toBe(true);
}
const now = () => seen.at(-1)!;
const settledEmpty = () => seen.filter(state => state.query && !state.isSearching && !state.error && !state.artists.length);
const asked = (query: string, provider: string) => requests.find(request => request.query === query && request.provider === provider);
async function mount() {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
}

test("a new service is pending from its first frame, and only an answer makes it empty", async () => {
  await mount();
  await search("pearl jam", "tidal");
  await until(() => !!asked("pearl jam", "tidal"));
  await act(async () => asked("pearl jam", "tidal")!.answer(["Pearl Jam"]));
  await until(() => now().artists.length === 1);
  await search("pearl jam", "spotify");
  expect(now().isSearching).toBe(true);
  expect(now().artists).toEqual([]);
  expect(settledEmpty()).toHaveLength(0);
  await until(() => !!asked("pearl jam", "spotify"));
  await act(async () => { for (const request of requests) request.answer([]); });
  await until(() => !now().isSearching);
  expect(now().error).toBeNull();
  expect(settledEmpty().length).toBeGreaterThan(0);
});

test("earlier results are marked stale, and a late answer to them never replaces the new query", async () => {
  await mount();
  await search("black", "qobuz");
  await until(() => !!asked("black", "qobuz"));
  await act(async () => asked("black", "qobuz")!.answer(["Black"]));
  await until(() => !now().isSearching);
  await search("blackb", "qobuz");
  expect(now()).toMatchObject({ query: "blackb", staleQuery: "black", isSearching: true });
  await until(() => !!asked("blackb", "qobuz"));
  await search("radiohead", "qobuz");
  await until(() => !!asked("radiohead", "qobuz"));
  await act(async () => asked("radiohead", "qobuz")!.answer(["Radiohead"]));
  await until(() => now().staleQuery === null && now().artists.length === 1);
  await act(async () => asked("blackb", "qobuz")!.answer(["Blackbird"]));
  await act(async () => { await Bun.sleep(30); });
  expect(now().artists.map(artist => artist.name)).toEqual(["Radiohead"]);
});

test("a failed search reports its service and can be retried, unlike an empty one", async () => {
  await mount();
  await search("slint", "tidal");
  await until(() => !!asked("slint", "tidal"));
  await act(async () => { for (const request of requests) request.fail(); });
  await until(() => !!now().error);
  expect(now()).toMatchObject({ canRetry: true, error: "TIDAL could not be searched. Please try again." });
  requests = [];
  await act(async () => now().retry());
  await until(() => !!asked("slint", "tidal"));
  await act(async () => asked("slint", "tidal")!.answer(["Slint"]));
  await until(() => !now().isSearching && now().artists.length === 1);
  expect(now().error).toBeNull();
});
