import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, IS_REACT_ACT_ENVIRONMENT: true,
});

const calls: string[] = [];
const tauri = await import("@tauri-apps/api/core");
mock.module("@tauri-apps/api/core", () => ({ ...tauri, isTauri: () => true, invoke: async (command: string, args?: { action?: { type: string } }) => {
  calls.push(args?.action?.type ?? command);
} }));
mock.module("../src/hooks/ClientConnectionContext", () => ({ useClientConnection: () => ({ connected: false, setSharedPlayback: async () => {} }) }));
let selected: { server: { id: string } } | null = null;
const connection = await import("../src/api/serverConnection");
mock.module("../src/api/serverConnection", () => ({ ...connection, getServerConnection: () => selected }));
mock.module("../src/components/settings/ServerSettings", () => ({ applyConnection: async (command: string) => { calls.push(command); } }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LocalServerSettings } = await import("../src/components/settings/LocalServerSettings");

afterEach(() => { calls.length = 0; selected = null; });

async function setUp() {
  let connected = 0;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const local = { overview: { installation: { path: "", installed: false, available: true }, config: null, configurationError: null, windows: true },
    error: "", refresh: async () => {}, updateConfig: () => {} };
  await act(async () => root.render(<LocalServerSettings active local={local} onConnected={() => connected++} />));
  const button = [...host.querySelectorAll("button")].find(candidate => candidate.textContent === "Set up server")!;
  await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  const status = host.querySelector('[role="status"]')?.textContent;
  await act(async () => root.unmount());
  return { connected, status };
}

test("setting up a server downloads it, starts it and connects this desktop", async () => {
  expect(await setUp()).toEqual({ connected: 1, status: "The server is installed and running." });
  expect(calls).toEqual(["install_server_command", "start", "connect_local_desktop"]);
});

test("setting up a server leaves the one already selected alone", async () => {
  selected = { server: { id: "other" } };
  expect(await setUp()).toEqual({ connected: 0, status: "The server is installed and running." });
  expect(calls).toEqual(["install_server_command", "start"]);
});
