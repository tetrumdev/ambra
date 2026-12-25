import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useContext, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

const calls: string[] = [];
let paired = false;
let identity = "a".repeat(64);
let bridge = "http://127.0.0.1:9";
let targetBridge = bridge;
let targetIdentity = identity;
let networkState = "Offline";
let pairingStatus = "pending";
let commandFailure: string | null = null;
let connectionMethod: string | null = null;
const methodSelections: (string | null)[] = [];
let showSettings = false;
let mounts = 0;
const tauriCore = await import("@tauri-apps/api/core");
mock.module("@tauri-apps/api/core", () => ({ ...tauriCore, isTauri: () => true, invoke: async (command: string, args?: { method?: string | null }) => {
  calls.push(command);
  if (command === "server_connection") return { mode: paired ? "join" : "host", baseUrl: bridge, token: null, server: paired ? { id: "home", name: "Home", address: "music.local", publicKey: identity } : null, clientId: "test", clientName: "Test", connectionMethod };
  if (command === commandFailure) throw new Error("Connection failed safely");
  if (command === "set_connection_method") { connectionMethod = args?.method ?? null; methodSelections.push(connectionMethod); }
  if (command === "network_connection_status") return { state: networkState, error: networkState === "Offline" ? "Server unavailable" : null };
  if (command === "poll_pairing") return pairingStatus;
  if (command === "join_server" || command === "connect_local_desktop") { paired = true; bridge = targetBridge; identity = targetIdentity; }
  if (command === "leave_server") { paired = false; bridge = "http://127.0.0.1:9"; }
  if (command === "saved_servers") return [];
  if (command === "discover_servers") return [{ id: "independent", name: "Independent server", address: "music.local", version: "1" }];
  if (command === "start_pairing") return { address: "ambra://pair/key", requestId: "pending", code: "123456", serverName: "Independent server" };
  return null;
} }));
const nativeEvents = new Map<string, () => void>();
const tauriEvent = await import("@tauri-apps/api/event");
mock.module("@tauri-apps/api/event", () => ({ ...tauriEvent, listen: async (name: string, handler: () => void) => {
  nativeEvents.set(name, handler);
  return () => { if (nativeEvents.get(name) === handler) nativeEvents.delete(name); };
} }));
mock.module("../src/App", () => ({ default: ({ localOnly }: { localOnly: boolean }) => {
  const [instance] = useState(() => ++mounts);
  const { reconnect } = useContext(ClientConnectionContext);
  return <main data-instance={instance}>Normal local player {String(localOnly)}
    <button onClick={reconnect}>Refresh network</button>
    <input aria-label="Retained navigation state" defaultValue="local state" />
    {showSettings && <ServerSettings active />}
  </main>;
} }));
mock.module("../src/hooks/AudioSettingsContext", () => ({ AudioSettingsProvider: ({ children }: { children: ReactNode }) => children }));
mock.module("../src/hooks/useStartupWindow", () => ({ useStartupWindow: () => {} }));
const { Root } = await import("../src/Root");
const { ServerSettings } = await import("../src/components/settings/ServerSettings");
const { ClientConnectionContext } = await import("../src/hooks/ClientConnectionContext");
const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
beforeAll(() => {
  Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Event: dom.Event, ResizeObserver: dom.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.fetch = (async () => { throw new TypeError("No server installed"); }) as typeof fetch;
});


afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });
for (const configured of [false, true]) test(`normal UI opens with ${configured ? "unreachable paired server" : "no server configured"}`, async () => {
  paired = configured;
  const container = document.createElement("div"); const root = createRoot(container);
  try {
    await act(async () => { root.render(<Root />); await new Promise(resolve => setTimeout(resolve, 10)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(container.textContent).toContain("Normal local player true");
    expect(container.textContent).not.toContain("Add a server");
    if (configured) {
      const notice = container.querySelector<HTMLButtonElement>('[aria-label="Connection and sync notices"]');
      expect(notice).not.toBeNull();
      await act(async () => notice!.click());
      // Just opened, an unreachable server isn't called out yet.
      expect(container.textContent).not.toContain("Can't reach Home.");
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 8_050)); });
      expect(container.textContent).toContain("Can't reach Home.");
    }
    expect(calls.some(command => command.includes("start_local") || command === "import_local_music" || command === "set_shared_output")).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
}, 15_000);
test("Server settings opens optional setup, discovers external servers and accepts pairing links without hosting controls", async () => {
  paired = false;
  const { connectToServer } = await import("../src/api/serverConnection"); await connectToServer();
  localStorage.setItem("ambra.playlists.v1", "keep local playlists");
  const container = document.createElement("div"); const root = createRoot(container);
  await act(async () => { root.render(<ServerSettings active />); });
  expect(container.querySelector('button[aria-label^="Connection type:"]')).toBeNull();
  expect(container.textContent).toContain("No server");
  const connect = [...container.querySelectorAll("button")].find(button => button.textContent === "Add a server")!;
  expect(connect).toBeDefined();
  await act(async () => connect.click());
  expect(container.textContent).toContain("Independent server");
  expect(container.textContent).not.toContain("Start server");
  expect(container.textContent).not.toContain("Start a server here");
  expect(container.textContent).not.toContain("Approve");
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Server address or pairing link"]')!;
  await act(async () => {
    input.value = "ambra://pair/key";
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    // Discovery uses the same secure pairing path as manual and pairing-link entry.
    [...container.querySelectorAll("button")].find(button => button.textContent === "Connect")!.click();
  });
  expect(calls).toContain("start_pairing");
  expect(container.textContent).toContain("Settings → Devices");
  expect(container.textContent).toContain("123 456");
  const copy = [...container.querySelectorAll("button")].find(button => button.textContent === "Copy code")!;
  await act(async () => copy.click());
  expect(await navigator.clipboard.readText()).toBe("123456");
  expect(copy.textContent).toBe("Copied");
  expect(localStorage.getItem("ambra.playlists.v1")).toBe("keep local playlists");
  await act(async () => root.unmount());
});

test("Connect this desktop selects the local server in one step and can retry a failure", async () => {
  const { LocalServerSettings } = await import("../src/components/settings/LocalServerSettings");
  const { connectToServer, getServerConnection } = await import("../src/api/serverConnection");
  paired = false;
  await connectToServer();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onConnected = mock(() => {});
  const local = {
    overview: {
      config: { id: "home", name: "Home", listening: "0.0.0.0:38147", bind: "0.0.0.0:38147", discovery: true, p2p: true, tailcat: true, pwnat: false, publicEndpoint: null, pairedClients: 0, path: "server.json" },
      installation: { installed: true, available: true, path: "ambra" }, configurationError: null, windows: false,
    },
    error: "", refresh: async () => {}, updateConfig: () => {},
  };
  const connect = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Connect this desktop")!;
  const from = calls.length;
  try {
    await act(async () => root.render(<LocalServerSettings active local={local} onConnected={onConnected} />));
    commandFailure = "connect_local_desktop";
    await act(async () => connect().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Connection failed safely");
    expect(getServerConnection()?.server).toBeNull();
    expect(connect().disabled).toBe(false);

    commandFailure = null;
    await act(async () => connect().click());
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(getServerConnection()?.server?.id).toBe("home");
    expect(calls.slice(from).filter(command => command === "connect_local_desktop")).toHaveLength(2);
    expect(calls.slice(from)).not.toContain("start_pairing");
    expect(container.textContent).not.toContain("Approve this desktop");
  } finally {
    commandFailure = null;
    await act(async () => root.unmount());
  }
});

test("Server tab shows current transport separately from selection and keeps client connection actions", async () => {
  paired = true;
  const { connectToServer } = await import("../src/api/serverConnection"); await connectToServer();
  const container = document.createElement("div"); const root = createRoot(container);
  for (const [connected, state, method, expected] of [
    [true, "ConnectedLocal", "Lan", "Connected · Local network"],
    [true, "ConnectedPwnat", "Pwnat", "Connected · pwnat"],
    [true, "ConnectedHyperDHT", "HyperDHT", "Connected · HyperDHT"],
    [false, "Reconnecting", "HyperDHT", "Disconnected"],
    [false, "ConnectingPwnat", "Pwnat", "Disconnected"],
    [false, "Offline", null, "Disconnected"],
  ] as const) {
    await act(async () => root.render(<ClientConnectionContext.Provider value={{ connected, network: { state, method }, sharedPlayback: false, setSharedPlayback: async () => {}, reconnect: () => {} }}><ServerSettings active /></ClientConnectionContext.Provider>));
    const connectionType = container.querySelector<HTMLButtonElement>('button[aria-label^="Connection type:"]')!;
    expect(connectionType.textContent).toBe("Automatic");
    expect(container.textContent).toContain(expected);
    expect(connectionType.disabled).toBe(false);
  }
  expect(container.textContent).toContain("Disconnect");
  expect(container.textContent).toContain("Add a server");
  expect(container.textContent).not.toContain("Stop server");
  await act(async () => root.unmount());
});

test("connection dropdown applies every transport, restores automatic and retains selection after failure", async () => {
  paired = true; connectionMethod = null;
  const { connectToServer } = await import("../src/api/serverConnection"); await connectToServer();
  const container = document.createElement("div"); const root = createRoot(container);
  await act(async () => root.render(<ServerSettings active />));
  const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Connection type:"]')!;
  const options = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  const open = () => act(async () => { trigger().click(); });
  const choose = async (label: string) => {
    await open();
    await act(async () => { options().find(option => option.textContent === label)!.click(); });
  };
  const methods = [
    ["Lan", "Local network"], ["Public", "Internet (direct)"], ["HyperDHT", "HyperDHT"],
    ["TcpPunch", "Direct TCP (Nostr)"], ["Pwnat", "pwnat"], ["Tailcat", "Tailcat"], ["", "Automatic"],
  ] as const;
  const start = methodSelections.length;
  try {
    expect(container.querySelector("select")).toBeNull();
    await open();
    expect(options().map(option => option.textContent)).toEqual(["Automatic", ...methods.slice(0, -1).map(([, label]) => label)]);
    expect(options()[0].getAttribute("aria-checked")).toBe("true");
    await open();
    for (const [method, label] of methods) {
      await choose(label);
      expect(trigger().textContent).toBe(label);
      expect(connectionMethod).toBe(method || null);
    }
    expect(methodSelections.slice(start)).toEqual(["Lan", "Public", "HyperDHT", "TcpPunch", "Pwnat", "Tailcat", null]);
    commandFailure = "set_connection_method";
    await choose("HyperDHT");
    expect(trigger().textContent).toBe("Automatic");
    expect(container.textContent).toContain("Connection failed safely");
    expect(trigger().disabled).toBe(false);
  } finally {
    commandFailure = null; connectionMethod = null;
    await act(async () => root.unmount());
  }
});

test("cached metadata rebases only onto its verified server while device files remain untouched", async () => {
  const { connectToServer, forDeviceStorage, fromDeviceStorage, serverCacheKey } = await import("../src/api/serverConnection");
  paired = true; identity = "a".repeat(64); bridge = "http://127.0.0.1:44000"; await connectToServer();
  const saved = forDeviceStorage(JSON.stringify({ tracks: [{ globalId: "qobuz:1", audio: `${bridge}/api/song?access_token=secret` }, { globalId: "local:file", audio: "asset://localhost/Music/file.flac" }] }));
  expect(saved).not.toContain("secret");
  const firstKey = serverCacheKey("provider-library");
  bridge = "http://127.0.0.1:45000"; await connectToServer();
  expect(fromDeviceStorage(saved)).toContain(`${bridge}/api/song`);
  identity = "b".repeat(64); await connectToServer();
  expect(fromDeviceStorage(saved)).toContain("http://127.0.0.1:44000/api/song");
  expect(fromDeviceStorage(saved)).not.toContain("http://127.0.0.1:45000/api/song");
  expect(fromDeviceStorage(saved)).toContain("asset://localhost/Music/file.flac");
  expect(serverCacheKey("provider-library")).not.toBe(firstKey);
});


test("runtime pairing, server switching, disconnect and failure keep the same application mounted", async () => {
  localStorage.setItem("ambra.shared-playback.v1", "false");
  paired = false; bridge = "http://127.0.0.1:9"; showSettings = true;
  pairingStatus = "approved"; networkState = "ConnectedLocal";
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (url) => {
    if (String(url).includes("?since=")) return new Promise<Response>(() => {});
    return Response.json({ revision: 0, values: {} });
  }) as typeof fetch;
  const container = document.createElement("div"); const root = createRoot(container);
  const click = async (text: string) => {
    const button = [...container.querySelectorAll("button")].find(button => button.textContent === text);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => { root.render(<Root />); });
    const main = container.querySelector("main")!;
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Retained navigation state"]')!;
    input.value = "keep open settings and navigation";
    const initialMounts = mounts;
    const callStart = calls.length;
    for (const [index, action] of ["Add a server", "Add a server", "Add a server"].entries()) {
      targetIdentity = String(index + 1).repeat(64); targetBridge = `http://127.0.0.1:${46000 + index}`;
      await click(action);
      await click("Connect");
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 1550)); });
      expect(container.textContent).toContain("Normal local player false");
      expect(container.textContent).toContain("Disconnect");
      expect(container.querySelector("main") === main).toBe(true);
      expect(input.value).toBe("keep open settings and navigation");
      expect(mounts).toBe(initialMounts);
      if (index === 0) {
        commandFailure = "leave_server";
        await click("Disconnect");
        expect(container.textContent).toContain("Connection failed safely");
        expect(container.querySelector("main") === main).toBe(true);
        expect(paired).toBe(true);
        commandFailure = null;
      }
      if (index > 0) {
        await click("Disconnect");
        expect(container.textContent).toContain("Normal local player true");
        expect(container.textContent).toContain("No server");
      }
    }
    commandFailure = "start_pairing";
    await click("Add a server"); await click("Connect");
    expect(container.textContent).toContain("Connection failed safely");
    expect(container.querySelector("main") === main).toBe(true);
    const changes = calls.slice(callStart);
    expect(changes).toContain("join_server"); expect(changes).toContain("leave_server");
    expect(changes).not.toContain("restart_app");
    expect(changes).not.toContain("pause_native_audio");
    expect(changes).not.toContain("set_shared_output");
  } finally {
    await act(async () => root.unmount());
    showSettings = false; commandFailure = null; networkState = "Offline";
    globalThis.fetch = previousFetch;
  }
});

test("late hydration from the old server cannot replace the new server state", async () => {
  const { connectToServer } = await import("../src/api/serverConnection");
  const { hydrateServerState, getServerItem, resetServerState } = await import("../src/utils/serverState");
  const previousFetch = globalThis.fetch;
  let finishOld!: (value: Response) => void;
  paired = true; bridge = "http://127.0.0.1:47000"; await connectToServer();
  globalThis.fetch = (() => new Promise<Response>(resolve => { finishOld = resolve; })) as typeof fetch;
  const old = hydrateServerState().catch(() => {});
  bridge = "http://127.0.0.1:48000"; identity = "c".repeat(64); await connectToServer();
  globalThis.fetch = (async url => String(url).includes("?since=") ? new Promise<Response>(() => {})
    : Response.json({ revision: 1, values: { "ambra.playlists.v1": "new server" } })) as typeof fetch;
  await hydrateServerState();
  finishOld(Response.json({ revision: 99, values: { "ambra.playlists.v1": "old server" } }));
  await old;
  expect(getServerItem("ambra.playlists.v1")).toBe("new server");
  resetServerState(); globalThis.fetch = previousFetch;
});


test("failed shared saves prevent selection changes and keep edits for retry", async () => {
  const { setServerItem, getServerItem, serverStateStatus } = await import("../src/utils/serverState");
  const previousFetch = globalThis.fetch;
  let failSave = true;
  globalThis.fetch = (async (url, init) => {
    if (String(url).includes("?since=")) return new Promise<Response>(() => {});
    if (init?.method === "POST") {
      if (failSave) throw new TypeError("Offline");
      return Response.json({ revision: 1 });
    }
    return Response.json({ revision: 0, values: {} });
  }) as typeof fetch;
  paired = true; identity = "d".repeat(64); bridge = "http://127.0.0.1:49000";
  networkState = "ConnectedLocal"; showSettings = true;
  const container = document.createElement("div"); const root = createRoot(container);
  try {
    await act(async () => { root.render(<Root />); });
    expect(serverStateStatus().ready).toBe(true);
    await act(async () => setServerItem("ambra.playlists.v1", "unsaved shared edits"));
    const previousLeaves = calls.filter(command => command === "leave_server").length;
    const disconnect = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Disconnect")!;
    await act(async () => disconnect().click());
    expect(paired).toBe(true);
    expect(calls.filter(command => command === "leave_server")).toHaveLength(previousLeaves);
    expect(getServerItem("ambra.playlists.v1")).toBe("unsaved shared edits");
    expect(serverStateStatus().pending).toBe(true);
    failSave = false;
    await act(async () => disconnect().click());
    expect(paired).toBe(false);
    expect(serverStateStatus().pending).toBe(false);
    expect(container.textContent).toContain("Normal local player true");
  } finally {
    await act(async () => root.unmount()); showSettings = false; networkState = "Offline";
    globalThis.fetch = previousFetch;
  }
});

test("old shared commands and queued controls cannot affect a newly selected server", async () => {
  const { connectToServer } = await import("../src/api/serverConnection");
  const { coreCommand, coreView, followCore } = await import("../src/api/core");
  const previousFetch = globalThis.fetch;
  paired = true; bridge = "http://127.0.0.1:50000"; await connectToServer();
  let finish!: (response: Response) => void;
  const sent: string[] = [];
  globalThis.fetch = ((url) => {
    sent.push(String(url));
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch;
  try {
    const old = coreCommand("play").catch(error => error);
    const queued = coreCommand("pause").catch(error => error);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sent).toHaveLength(1);
    bridge = "http://127.0.0.1:51000"; identity = "e".repeat(64); await connectToServer();
    const session = { instanceId: "server", revision: 1, queueRevision: 1, queue: { tracks: [], history: [], current: null, upcoming: [] } };
    finish(Response.json(session));
    await old; await queued;
    expect(sent).toHaveLength(1);
    expect(coreView()).toBeNull();
    globalThis.fetch = (async url => { sent.push(String(url)); return Response.json(session); }) as typeof fetch;
    await coreCommand("play");
    expect(sent.at(-1)).toStartWith(bridge);
    expect(coreView()?.instanceId).toBe("server");
    // Releasing shared playback cancels both the core poll and clock sampling.
    const signals: AbortSignal[] = [];
    globalThis.fetch = ((_url, init) => { signals.push(init!.signal!); return new Promise<Response>(() => {}); }) as typeof fetch;
    const stop = followCore();
    expect(signals.length).toBeGreaterThan(0);
    expect(nativeEvents.has("tauri://focus")).toBe(true);
    stop();
    await Promise.resolve();
    expect(nativeEvents.has("tauri://focus")).toBe(false);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  } finally { globalThis.fetch = previousFetch; }
});

test("switching servers from shared playback commits pairing before releasing the shared UI", async () => {
  localStorage.setItem("ambra.shared-playback.v1", "false");
  const previousFetch = globalThis.fetch;
  paired = true; identity = "f".repeat(64); bridge = "http://127.0.0.1:52000";
  targetIdentity = "9".repeat(64); targetBridge = "http://127.0.0.1:53000";
  pairingStatus = "approved"; networkState = "ConnectedLocal"; showSettings = true;
  globalThis.fetch = (async url => String(url).includes("?since=") ? new Promise<Response>(() => {})
    : Response.json({ revision: 0, values: {} })) as typeof fetch;
  const container = document.createElement("div"); const root = createRoot(container);
  try {
    await act(async () => { root.render(<Root />); });
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Shared playback"]')!.click());
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Shared playback"]')!.checked).toBe(true);
    const started = calls.length;
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Add a server")!.click());
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Connect")!.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1550)); });
    const switched = calls.slice(started);
    expect(switched.indexOf("join_server")).toBeGreaterThanOrEqual(0);
    expect(switched.indexOf("join_server")).toBeLessThan(switched.indexOf("set_shared_output"));
    expect(switched.indexOf("join_server")).toBeLessThan(switched.indexOf("cancel_pairing"));
    // Read the live module export after the transition.
    expect((await import("../src/api/serverConnection")).serverConnection?.baseUrl).toBe(targetBridge);
    // The listener's choice stands: it comes back once the new server is connected.
    expect(switched.lastIndexOf("set_shared_output")).toBeGreaterThan(switched.indexOf("join_server"));
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Shared playback"]')!.checked).toBe(true);
    expect(switched).not.toContain("restart_app");
  } finally {
    await act(async () => root.unmount()); showSettings = false; networkState = "Offline";
    globalThis.fetch = previousFetch;
  }
});

test("shared playback retains its owner through bounded reconnect and releases after failure", async () => {
  paired = true; identity = "7".repeat(64); bridge = "http://127.0.0.1:54000";
  networkState = "ConnectedHyperDHT";
  const preference = localStorage.getItem("ambra.shared-playback.v1");
  localStorage.setItem("ambra.shared-playback.v1", "true");
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async url => String(url).includes("?since=") ? new Promise<Response>(() => {})
    : Response.json({ revision: 0, values: {} })) as typeof fetch;
  const container = document.createElement("div"); const root = createRoot(container);
  try {
    await act(async () => { root.render(<Root />); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const main = container.querySelector("main");
    const started = calls.length;
    for (const state of ["Reconnecting", "ConnectingHyperDHT", "Authenticating", "ConnectedHyperDHT"]) {
      networkState = state;
      await act(async () => container.querySelector<HTMLButtonElement>("main button")!.click());
      expect(container.querySelector("main") === main).toBe(true);
      expect(calls.slice(started)).not.toContain("pause_native_audio");
      expect(calls.slice(started)).not.toContain("set_shared_output");
    }
    networkState = "Offline";
    await act(async () => container.querySelector<HTMLButtonElement>("main button")!.click());
    expect(calls.slice(started)).toContain("pause_native_audio");
    expect(container.querySelector("main") === main).toBe(false);
    expect(container.textContent).toContain("Normal local player true");
  } finally {
    await act(async () => root.unmount());networkState = "Offline";globalThis.fetch = previousFetch;
    if (preference === null) localStorage.removeItem("ambra.shared-playback.v1");else localStorage.setItem("ambra.shared-playback.v1",preference);
  }
});

test("shared playback can be turned off during reconnect without restarting on recovery", async () => {
  paired = true; identity = "8".repeat(64); bridge = "http://127.0.0.1:55000";
  networkState = "ConnectedHyperDHT";showSettings = true;
  const preference = localStorage.getItem("ambra.shared-playback.v1");
  localStorage.setItem("ambra.shared-playback.v1", "true");
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async url => String(url).includes("?since=") ? new Promise<Response>(() => {})
    : Response.json({ revision: 0, values: {} })) as typeof fetch;
  const container = document.createElement("div");const root = createRoot(container);
  try {
    await act(async () => { root.render(<Root />); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve,0)); });
    networkState = "Reconnecting";
    await act(async () => container.querySelector<HTMLButtonElement>("main button")!.click());
    const toggle = () => container.querySelector<HTMLInputElement>('input[aria-label="Shared playback"]')!;
    expect(toggle().checked).toBe(true);expect(toggle().disabled).toBe(false);
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(false);
    const local = container.querySelector("main");
    networkState = "ConnectedHyperDHT";
    await act(async () => container.querySelector<HTMLButtonElement>("main button")!.click());
    expect(toggle().checked).toBe(false);
    expect(container.querySelector("main") === local).toBe(true);
  } finally {
    await act(async () => root.unmount());networkState = "Offline";showSettings = false;globalThis.fetch = previousFetch;
    if (preference === null) localStorage.removeItem("ambra.shared-playback.v1");else localStorage.setItem("ambra.shared-playback.v1",preference);
  }
});
