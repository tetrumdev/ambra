import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ServiceAuthStatus, StreamingProvider } from "../src/api/server";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
const requests: { url: string; body: Record<string, unknown> }[] = [];
const native: { command: string; args?: Record<string, unknown> }[] = [];
const pages = {
  tidal: "https://login.tidal.com/authorize?redirect_uri=https%3A%2F%2Ftidal.com%2Fandroid%2Flogin%2Fauth",
  qobuz: "https://www.qobuz.com/signin/oauth?redirect_url=http%3A%2F%2F127.0.0.1%3A8788%2Fqobuz",
  spotify: "https://accounts.spotify.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8898%2Flogin",
} as Record<string, string>;
let address = "first";
let connected: ServiceAuthStatus = { tidal: false, qobuz: false, spotify: false };
let finish!: (url: string) => void;
let close!: (error: Error) => void;
let ignoreClose = false;
let localRunning = false;
let localAccounts: ServiceAuthStatus;
const tauri = { ...await import("@tauri-apps/api/core") };
mock.module("@tauri-apps/api/core", () => ({ ...tauri, isTauri: () => true,
  invoke: async (command: string, args?: Record<string, unknown>) => {
    native.push({ command, args });
    if (command === "server_connection") return {
      mode: "join", baseUrl: `http://${address}:38147`, token: null, fallback: false,
      server: { id: address, name: address, publicKey: address }, clientId: "desktop", clientName: "Desktop",
    };
    if (command === "local_server_overview" && localRunning) return {
      installation: { installed: true, available: true, path: "/test/ambra" },
      config: { id: "local", name: "Home server", bind: "0.0.0.0:38147", listening: "0.0.0.0:38147",
        discovery: true, p2p: true, tailcat: true, pwnat: false, publicEndpoint: null, pairedClients: 0, path: "/test/server.json" },
      configurationError: null, windows: false,
    };
    if (command === "local_server_action") {
      const action = args?.action as { type: string; provider: StreamingProvider };
      if (action.type === "service-status") return localAccounts;
      if (action.type === "sign-out") {
        localAccounts = { ...localAccounts, [action.provider]: false };
        return localAccounts;
      }
    }
    if (command === "open_service_login") return new Promise<string>((resolve, reject) => { finish = resolve; close = reject; });
    if (command === "cancel_service_login" && !ignoreClose) close?.(new Error("Sign-in cancelled"));
    return null;
  },
}));
mock.module("../src/components/SpotifyPlaybackSettings", () => ({ SpotifyPlaybackSettings: () => null }));
const { signInService } = await import("../src/utils/serviceSignIn");
const { connectToServer } = await import("../src/api/serverConnection");
const { ServiceSettings } = await import("../src/components/ServiceSettings");
const { ClientConnectionContext } = await import("../src/hooks/ClientConnectionContext");
const { useManagedServer } = await import("../src/components/settings/ManagedServer");
const { ServerUpdate } = await import("../src/components/settings/ServerUpdate");
function Services({ onConnected }: { onConnected: () => void }) {
  return <ServiceSettings active managed={useManagedServer(true)} onServiceConnected={onConnected} onOpenConnection={() => {}} />;
}
let version = "0.6.2";
/** The server's answer to an update check; null stands for a server without the route. */
let update: { version: string; latest: string; available: boolean; blocked: string | null } | null = null;
beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement, ResizeObserver: dom.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ url, body });
    if (url.endsWith("/api/auth/status")) return Response.json(connected);
    if (url.endsWith("/api/server/info")) return Response.json({ version });
    if (url.endsWith("/api/local/update")) {
      if (init?.method === "POST") { version = update!.latest; update = { ...update!, version, available: false }; return Response.json({ version }); }
      return update ? Response.json(update) : new Response(null, { status: 404 });
    }
    const provider = url.match(/\/api\/auth\/(tidal|qobuz|spotify)\//)?.[1] as StreamingProvider;
    if (url.endsWith("/start?browser=true")) return Response.json({ status: "callbackRequired", loginUrl: pages[provider], attemptId: "a".repeat(32) });
    if (url.endsWith("/complete")) { connected[provider] = true; return Response.json({ status: "connected" }); }
    if (url.endsWith("/cancel")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
});
beforeEach(async () => {
  address = "first"; await connectToServer();
  requests.length = 0; native.length = 0; ignoreClose = false; localRunning = false;
  localAccounts = { tidal: true, qobuz: false, spotify: false };
  connected = { tidal: false, qobuz: false, spotify: false };
});
afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); };

const logins = {
  tidal: [["login.tidal.com/authorize"], ["https://tidal.com/android/login/auth"]],
  qobuz: [["www.qobuz.com/signin/oauth"], ["http://127.0.0.1:8788/qobuz"]],
  spotify: [["accounts.spotify.com/authorize"], ["http://127.0.0.1:*/login"]],
};
for (const provider of ["tidal", "qobuz", "spotify"] as const) {
  test(`${provider} browser redirects complete sign-in automatically on the selected server`, async () => {
    const result = signInService(provider, new AbortController().signal);
    await flush();
    expect(native.find(call => call.command === "open_service_login")?.args).toEqual({
      loginUrl: pages[provider], attemptId: "a".repeat(32), pages: logins[provider][0], redirects: logins[provider][1],
    });
    const callback = `http://127.0.0.1/login?code=${provider}-test-code`;
    finish(callback);
    await result;
    expect(requests.find(request => request.url.endsWith("/complete"))).toEqual({
      url: `http://first:38147/api/auth/${provider}/complete`, body: { callbackUrl: callback, attemptId: "a".repeat(32) },
    });
    expect(connected[provider]).toBe(true);
  });
}

test("cancellation closes the browser, clears the pending attempt, and never completes it", async () => {
  const controller = new AbortController();
  const result = signInService("tidal", controller.signal);
  const outcome = result.then(() => null, error => error);
  await flush(); controller.abort();
  expect(await outcome).toBeTruthy();
  expect(native.some(call => call.command === "cancel_service_login")).toBe(true);
  expect(requests.some(request => request.url.endsWith("/cancel"))).toBe(true);
  expect(requests.some(request => request.url.endsWith("/complete"))).toBe(false);
});

test("a late callback after switching servers cannot authorize the newly selected server", async () => {
  ignoreClose = true;
  const result = signInService("qobuz", new AbortController().signal);
  const outcome = result.then(() => null, error => error);
  await flush(); address = "second"; await connectToServer();
  finish("http://127.0.0.1:8788/qobuz?code_autorisation=late-test-code");
  expect(await outcome).toBeTruthy();
  expect(requests.some(request => request.url.endsWith("/complete"))).toBe(false);
  expect(requests.some(request => request.url.includes("second") && request.url.endsWith("/cancel"))).toBe(false);
});

test("Services completes automatic sign-in with optional callback entry available", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onConnected = mock();
  try {
    await act(async () => root.render(<ClientConnectionContext.Provider value={{
      connected: true, sharedPlayback: false, network: { state: "ConnectedLocal" },
      setSharedPlayback: async () => {}, reconnect: () => {},
    }}><Services onConnected={onConnected} /></ClientConnectionContext.Provider>));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Sign in to TIDAL"]')!;
    await act(async () => { button.click(); });
    expect(container.textContent).toContain("Waiting for sign-in");
    expect(container.querySelector('[aria-label="TIDAL callback URL"]')).not.toBeNull();
    const callbacks = onConnected.mock.calls.length;
    await act(async () => { finish("https://tidal.com/android/login/auth?code=test-code"); });
    // A signed-in account on the selected server can be signed out from here.
    expect(container.querySelector('[aria-label="Sign out of TIDAL"]')).not.toBeNull();
    expect(onConnected.mock.calls.length).toBe(callbacks + 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("local account sign-out is routed to this computer when another server is selected", async () => {
  localRunning = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onConnected = mock();
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(item => item.getAttribute("aria-label") === label || item.textContent === label)!;
  try {
    await act(async () => root.render(<ClientConnectionContext.Provider value={{
      connected: true, sharedPlayback: false, network: { state: "ConnectedLocal" },
      setSharedPlayback: async () => {}, reconnect: () => {},
    }}><Services onConnected={onConnected} /></ClientConnectionContext.Provider>));
    expect(button("Sign out of TIDAL")).toBeUndefined();
    await act(async () => { button("Server: first").click(); });
    await act(async () => { button("This computer").click(); });
    await act(async () => { button("Sign out of TIDAL").click(); });
    await act(async () => { document.querySelector<HTMLButtonElement>("dialog .uiButtonPrimary")!.click(); });
    expect(native.some(call => call.command === "local_server_action" &&
      JSON.stringify(call.args?.action) === JSON.stringify({ type: "sign-out", provider: "tidal" }))).toBe(true);
    expect(localAccounts.tidal).toBe(false);
    expect(requests.some(request => request.url.endsWith("/disconnect"))).toBe(false);
    expect(onConnected).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a paired device installs the server's update and sees the new version", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter(item => item.textContent === label).at(-1);
  const render = (key: string) => act(async () => {
    root.render(<ClientConnectionContext.Provider value={{
      connected: true, starting: false, sharedPlayback: false, network: { state: "ConnectedLocal" },
      setSharedPlayback: async () => {}, reconnect: () => {},
    }}><ServerUpdate key={key} active name="Home" /></ClientConnectionContext.Provider>);
    await flush();
  });
  try {
    version = "0.6.2"; update = null;
    await render("old");
    expect(container.textContent).toContain("Too old to update from here");
    expect(button("Update server")).toBeUndefined();

    update = { version, latest: "0.6.3", available: true, blocked: "Run `ambra update` on its computer." };
    await render("blocked");
    expect(container.textContent).toContain("0.6.3 is available. Run `ambra update`");
    expect(button("Update server")).toBeUndefined();

    update = { ...update, blocked: null };
    await render("available");
    await act(async () => { button("Update server")!.click(); });
    expect(version).toBe("0.6.2");
    await act(async () => { document.querySelector<HTMLButtonElement>("dialog .uiButtonPrimary")!.click(); await flush(); await flush(); });
    expect(container.textContent).toContain("Ambra Server 0.6.3");
    expect(container.textContent).toContain("Up to date");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
