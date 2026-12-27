import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { demo, described } from "./fixtures/providers";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
const requests: { method: string; path: string; body: unknown }[] = [];
let list: Record<string, unknown>[] | null;
let accounts: Record<string, boolean>;
const tauri = { ...await import("@tauri-apps/api/core") };
mock.module("@tauri-apps/api/core", () => ({ ...tauri, isTauri: () => true, invoke: async (command: string) =>
  command === "server_connection" ? { mode: "join", baseUrl: "http://home:38147", token: null, fallback: false,
    server: { id: "home", name: "Home", publicKey: "home" }, clientId: "desktop", clientName: "Desktop" } : null }));
mock.module("../src/components/SpotifyPlaybackSettings", () => ({ SpotifyPlaybackSettings: () => <p id="spotifyPanel" /> }));

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Element: dom.Element,
    HTMLElement: dom.HTMLElement, ResizeObserver: dom.ResizeObserver, MutationObserver: dom.MutationObserver, matchMedia: dom.matchMedia.bind(dom),
    getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = (async (input, init) => {
    const path = String(input).replace("http://home:38147", "");
    requests.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/providers") return list ? Response.json({ providers: list }) : new Response(null, { status: 404 });
    if (path.endsWith("/icon")) return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>");
    if (path.startsWith("/api/auth/status")) return Response.json(accounts);
    if (path === "/api/providers/demo/playlists") return Response.json([{ id: "one", name: "Demo list", trackCount: 0, editable: true }]);
    if (path.startsWith("/api/local/providers/")) return Response.json({});
    return new Response(null, { status: 404 });
  }) as typeof fetch;
});
const { connectToServer } = await import("../src/api/serverConnection");
const { refreshServerProviders } = await import("../src/api/server");
const { unavailableReason, updateServiceAvailability, useServiceAvailability } = await import("../src/hooks/useServiceAvailability");
const { setServerOnline } = await import("../src/api/serverConnection");
const { useServicePlaylists } = await import("../src/hooks/useServicePlaylists");
const { SearchBar } = await import("../src/components/SearchBar");
const { ServiceSettings } = await import("../src/components/ServiceSettings");
const { ClientConnectionContext } = await import("../src/hooks/ClientConnectionContext");
const { useManagedServer } = await import("../src/components/settings/ManagedServer");

let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  list = [described("qobuz", "disabled"), demo, described("tidal", "notInstalled"), described("spotify")];
  accounts = { qobuz: false, demo: true, tidal: false, spotify: false };
  await connectToServer();
  setServerOnline(true);
  updateServiceAvailability(accounts);
  await refreshServerProviders();
  requests.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const render = async (children: ReactNode) => {
  await act(async () => root.render(<ClientConnectionContext.Provider value={{
    connected: true, starting: false, sharedPlayback: false, network: { state: "ConnectedLocal" }, setSharedPlayback: async () => {}, reconnect: () => {},
  }}>{children}</ClientConnectionContext.Provider>));
  await flush();
};
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find(item => item.getAttribute("aria-label") === label || item.textContent === label);
function Services() {
  return <ServiceSettings active managed={useManagedServer(true)} onServiceConnected={() => {}} onOpenConnection={() => {}} />;
}

test("search offers a service the app has never heard of, by its own name and logo", async () => {
  await render(<SearchBar query="" onQueryChange={() => {}} provider="all" providers={["demo"]} onProviderChange={() => {}} onConfirm={() => {}} focusRequest={null} />);
  await act(async () => host.querySelector<HTMLElement>("[aria-label^='Search in']")!.click());
  const option = [...host.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(item => item.textContent === "Demo Tunes");
  expect(option?.querySelector("img")?.getAttribute("src")).toStartWith("data:image/svg+xml,");
});

test("its playlists load, stay when it signs out, and can't be changed until it is back", async () => {
  let store!: ReturnType<typeof useServicePlaylists>;
  function View() { useServiceAvailability(); store = useServicePlaylists(null, true); return null; }
  await render(<View />);
  expect(store.playlists.map(({ name, provider, editable }) => ({ name, provider, editable }))).toEqual([{ name: "Demo list", provider: "demo", editable: true }]);
  expect(unavailableReason("demo:1")).toBeUndefined();
  accounts = { ...accounts, demo: false };
  await act(async () => updateServiceAvailability(accounts));
  await act(async () => store.refresh());
  expect(store.playlists.map(({ name, editable }) => ({ name, editable }))).toEqual([{ name: "Demo list", editable: false }]);
  expect(store.addTracks("service:demo:one", [])).toBe(false);
  expect(unavailableReason("demo:1")).toBe("Signed out of Demo Tunes");
  expect(unavailableReason("tidal:1")).toContain("isn’t installed");
  expect(unavailableReason("qobuz:1")).toContain("turned off");
});

test("settings show every service's state and only the actions it can take", async () => {
  await render(<Services />);
  const rows = [...host.querySelectorAll(".settingRow")].slice(0, 4).map(row =>
    [row.querySelector(".settingRowLabel")?.textContent, row.querySelector(".settingRowHint")?.textContent, row.querySelector("button")?.textContent]);
  expect(rows).toEqual([["Qobuz", "Turned off", "Turn on"], ["Demo Tunes", "Connected", "Sign out"], ["TIDAL", "Not installed", "Install"], ["Spotify", "Signed out", "Sign in"]]);
  expect(host.querySelector("#spotifyPanel")).not.toBeNull();
  expect(button("Update Demo Tunes")).toBeUndefined();
  expect(button("Roll back Demo Tunes")).toBeUndefined();
  expect(button("Uninstall TIDAL")).toBeUndefined();

  const posts = () => requests.filter(({ method }) => method === "POST").map(({ path, body }) => [path, body]);
  await act(async () => button("Install TIDAL")!.click());
  await flush();
  await act(async () => button("Uninstall Demo Tunes")!.click());
  expect(posts()).toEqual([["/api/local/providers/install", { id: "tidal" }]]);
  expect(document.querySelector("dialog")?.textContent).toContain("library, playlists, favourites and history are kept");
  await act(async () => document.querySelector<HTMLButtonElement>("dialog .uiButtonPrimary")!.click());
  await flush();
  expect(posts()[1]).toEqual(["/api/local/providers/demo/uninstall", undefined]);

  list = [{ ...demo, availableVersion: "1.1.0", previousVersion: "0.9.0" }];
  await act(async () => refreshServerProviders());
  for (const [label, path] of [["Update", "update"], ["Roll back", "rollback"], ["Restart", "restart"], ["Turn off", "disable"]]) {
    await act(async () => button(`${label} Demo Tunes`)!.click());
    await flush();
    expect(posts().at(-1)).toEqual([`/api/local/providers/demo/${path}`, undefined]);
  }
  // No service left with devices or live playback of its own.
  expect(host.querySelector("#spotifyPanel")).toBeNull();
});

test("a server from before this shows its three services with sign-in only", async () => {
  list = null;
  accounts = { tidal: true, qobuz: false, spotify: false };
  updateServiceAvailability(accounts);
  await refreshServerProviders();
  await render(<Services />);
  expect([...host.querySelectorAll(".settingRowLabel")].map(label => label.textContent)).toEqual(["Qobuz", "TIDAL", "Spotify"]);
  expect(button("Sign out of TIDAL")).toBeDefined();
  expect(host.textContent).not.toContain("Manage services");
});
