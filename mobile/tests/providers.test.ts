import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { demo, described } from "../../desktop/tests/fixtures/providers";

const secure = new Map<string, string>([["ambra.token", "test-token"], ["ambra.pairingPayload.v1", "test-pairing"]]);
const files = new Map<string, string>();
const native: { operation: string; args: unknown }[] = [];
const opened: string[] = [];
mock.module("expo-secure-store", () => ({
  getItemAsync: async (key: string) => secure.get(key) ?? null, setItemAsync: async (key: string, value: string) => { secure.set(key, value); },
  deleteItemAsync: async (key: string) => { secure.delete(key); },
}));
mock.module("expo-constants", () => ({ default: { deviceName: "Test phone" } }));
mock.module("react-native", () => ({ AppState: { addEventListener: () => ({ remove() {} }) }, Platform: { OS: "ios" } }));
mock.module("expo-file-system/legacy", () => ({
  documentDirectory: "file:///documents/",
  getInfoAsync: async (path: string) => ({ exists: files.has(path) }),
  readAsStringAsync: async (path: string) => files.get(path)!,
  writeAsStringAsync: async (path: string, value: string) => { files.set(path, value); },
}));
mock.module("expo-document-picker", () => ({}));
mock.module("expo-sharing", () => ({}));
mock.module("expo-web-browser", () => ({ openBrowserAsync: async (url: string) => { opened.push(url); }, dismissBrowser() {}, WebBrowserPresentationStyle: {} }));
mock.module("../modules/ambra-activity/src", () => ({ subscribeDownloadExpiry: () => () => {}, endDownloadActivity: undefined, showDownloadActivity: async () => {}, finishDownloadActivity: async () => {} }));
let downloads: unknown[] = [];
mock.module("../modules/ambra-network/src", () => ({
  nativeNetworkAvailable: true,
  networkCall: async (operation: string, args: unknown) => {
    native.push({ operation, args });
    if (operation === "offline_list") return downloads;
    if (operation === "login_result") return { url: "http://127.0.0.1:8898/demo?code=1" };
    return { baseUrl: "http://phone.test/capability" };
  },
}));

const store = await import("../../desktop/src/utils/providers");
const client = await import("../src/client");
const library = await import("../src/library");
const phone = await import("../src/downloads");
const tools = await import("../src/playlistTools");
const { musicProviderName } = await import("../../desktop/src/utils/musicProviderName");
const originalFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = originalFetch; });

/** The phone's own module as a launch of the app has it, over whatever its files hold. */
let launches = 0;
async function launch() {
  // The launch before is still listening here, which a closed app wouldn't be.
  const kept = new Map(files);
  store.setProviders(store.builtInProviders);
  await settle();
  files.clear();
  for (const [path, value] of kept) files.set(path, value);
  return await import(`../src/providers?launch=${++launches}`) as typeof import("../src/providers");
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const svg = "<svg xmlns='http://www.w3.org/2000/svg'><title>é</title></svg>";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
let list: Record<string, unknown>[] | null;
let connected: Record<string, boolean>;
let loginUrl = "";
const asked: string[] = [];
const ids = () => store.providers().map(({ id }) => id);

beforeEach(async () => {
  files.clear(); native.length = 0; opened.length = 0; asked.length = 0; downloads = [];
  list = [described("qobuz"), demo, described("tidal", "notInstalled"), described("spotify")];
  connected = { qobuz: false, demo: true, tidal: false, spotify: false };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = String(input).replace("http://phone.test/capability", "");
    asked.push(path);
    if (path === "/api/providers") return list ? json({ providers: list }) : json({ error: "Not found" }, 404);
    if (path.endsWith("/icon")) return new Response(svg);
    if (path === "/api/auth/status") return json(connected);
    if (path === "/api/state") return json({ revision: 1, values: {} });
    if (path === "/api/providers/demo/playlists") return json([{ id: "one", name: "Demo list", trackCount: 2, editable: true }]);
    if (path.includes("/start?")) return json({ status: "callbackRequired", loginUrl, attemptId: "a1" });
    return json({ tracks: [] });
  }) as typeof fetch;
  await client.restore();
});

test("a server from before this keeps the three services, with the app's own logos", async () => {
  list = null;
  const providers = await launch();
  await providers.refreshServerProviders();
  expect(ids()).toEqual(["qobuz", "tidal", "spotify"]);
  expect(providers.providerImage("tidal")).toBeNull();
  expect(phone.isDownloadable("tidal:1")).toBe(true);
});

test("services, their order and logos are kept on this phone for a launch without a server", async () => {
  await (await launch()).refreshServerProviders();
  await settle();
  expect(ids()).toEqual(["qobuz", "demo", "tidal", "spotify"]);

  globalThis.fetch = (async () => { throw new TypeError("Network request failed"); }) as unknown as typeof fetch;
  const offline = await launch();
  expect(ids()).toEqual(["qobuz", "tidal", "spotify"]);
  await offline.loadProviders();
  expect(ids()).toEqual(["qobuz", "demo", "tidal", "spotify"]);
  expect(musicProviderName("demo")).toBe("Demo Tunes");
  const image = offline.providerImage("demo")!;
  expect(Buffer.from(image.replace("data:image/svg+xml;base64,", ""), "base64").toString("utf8")).toBe(svg);
  await offline.refreshServerProviders();
  expect(ids()).toEqual(["qobuz", "demo", "tidal", "spotify"]);
});

test("a service this app never heard of has playlists, which stay to look at once it signs out", async () => {
  await library.refreshLibrary();
  expect(library.librarySnapshot().servicePlaylists.demo).toMatchObject([{ name: "Demo list", editable: true }]);
  connected = { ...connected, demo: false };
  await library.refreshLibrary();
  expect(library.librarySnapshot().servicePlaylists.demo).toMatchObject([{ name: "Demo list", editable: false }]);
  expect(asked.filter(path => path.endsWith("/playlists"))).toHaveLength(1);
});

test("a song downloaded here plays after its service is gone from the server", async () => {
  list = [described("qobuz")];
  await (await launch()).refreshServerProviders();
  downloads = [{ id: "demo:42", provider: "demo", providerTrackId: "42", url: "http://127.0.0.1:7000/secret/demo-42.flac", coverUrl: null, metadata: {}, sizeBytes: 1 }];
  await phone.refreshPhoneDownloads();
  expect(ids()).toEqual(["qobuz"]);
  expect(phone.phoneUrlForSource("/api/providers/demo/tracks/42/stream")).toBe("http://127.0.0.1:7000/secret/demo-42.flac");
  expect(phone.onPhone("demo:42")).toBe(true);
  expect(phone.isStreaming("demo:42")).toBe(true);
  expect(phone.isDownloadable("demo:42")).toBe(false);
});

test("sign-in opens only a page and callback the service's description allows", async () => {
  await (await launch()).refreshServerProviders();
  loginUrl = "https://attacker.test/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8898%2Fdemo";
  await expect(tools.signIn("demo", new AbortController().signal, () => {})).rejects.toThrow("not a trusted");
  loginUrl = "https://demo.example/authorize?redirect_uri=http%3A%2F%2F192.168.1.2%3A8898%2Fdemo";
  await expect(tools.signIn("demo", new AbortController().signal, () => {})).rejects.toThrow("Unexpected");
  expect(opened).toEqual([]);
  expect(native.some(({ operation }) => operation === "login_listen")).toBe(false);
  loginUrl = "https://demo.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8898%2Fdemo";
  await tools.signIn("demo", new AbortController().signal, () => {});
  expect(opened).toEqual([loginUrl]);
  expect(native.find(({ operation }) => operation === "login_listen")?.args).toEqual({ redirect: "http://127.0.0.1:8898/demo" });
  expect(asked).toContain("/api/auth/demo/complete");
});
