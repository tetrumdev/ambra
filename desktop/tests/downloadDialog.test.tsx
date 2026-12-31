import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { DownloadDialog } from "../src/components/DownloadDialog";
import { DownloadJobs, DownloadRing } from "../src/components/DownloadJobs";
import { Dropdown } from "../src/design-system/Dropdown";
import { closeDownloadDialog, openDownloadDialog, refreshServerDownloads, startDownload, type DownloadJob } from "../src/utils/offlineDownloads";
import { downloadActions } from "../src/utils/downloadActions";
import { setServerOnline } from "../src/api/serverConnection";
import { setReducedMotion } from "../src/utils/reducedMotion";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
const requests: Record<string, unknown>[] = [];
const asked: string[] = [];
const notices: string[] = [];
let oldServer = false;
let jobId = 1;
let root: Root | undefined;
let host: HTMLDivElement;
let jobs: DownloadJob[] = [];
let rejectDownload = false;
let entries: { id: string }[] = [];
const job = (overrides: Partial<DownloadJob> = {}): DownloadJob => ({
  id: 1, target: "server", clientId: null, targetName: "Server", quality: "max",
  total: 2, done: 0, failed: 0, current: null, error: null, finished: false, createdAt: 1,
  ...overrides,
});

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator,
    HTMLElement: dom.HTMLElement, Node: dom.Node, ResizeObserver: dom.ResizeObserver, getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.localStorage, CustomEvent: dom.CustomEvent,
  });
  dom.addEventListener("ambra:shortcut", event => { notices.push((event as unknown as CustomEvent<{ text: string }>).detail.text); });
  setReducedMotion(true);
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/downloads/clients")) return Response.json([{ id: "laptop", name: "Laptop" }]);
    if (url.includes("/api/downloads/jobs/")) {
      asked.push(url.slice(url.indexOf("/jobs/")));
      if (oldServer) return new Response(null, { status: 404 });
      if (url.endsWith("/forget")) return new Response(null, { status: 204 });
      jobs = [job({ id: 9, title: "MEGA" })];
      return Response.json({ jobs });
    }
    if (init?.method === "POST") {
      requests.push(JSON.parse(String(init.body)));
      if (rejectDownload) return Response.json({ error: "Server unavailable" }, { status: 503 });
      jobs = [job({ id: jobId, quality: requests.at(-1)!.quality as DownloadJob["quality"] })];
      return Response.json({ jobs });
    }
    if (url.endsWith("/api/downloads")) return Response.json({ entries, jobs });
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => { closeDownloadDialog(); root?.unmount(); });
  root = undefined;
  host?.remove();
  requests.length = asked.length = notices.length = 0;
  oldServer = false;
  jobId = 1;
  dom.localStorage.clear();
  jobs = [];
  entries = [];
  rejectDownload = false;
});
afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await refreshServerDownloads();
  await act(async () => {
    root!.render(<><DownloadDialog /><DownloadRing /><DownloadJobs tracks={[]} /></>);
    openDownloadDialog(["qobuz:1", "tidal:2"], "MEGA");
  });
}
const trigger = () => host.querySelector<HTMLButtonElement>(".downloadQuality .dropdownTrigger")!;
const option = (index: number) => host.querySelectorAll<HTMLButtonElement>('.downloadQuality [role="menuitemradio"]')[index];
const place = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
  .find(element => element.textContent?.startsWith(label))!;
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
  .find(element => element.textContent?.trim() === label)!;
async function key(value: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: value, code: value, bubbles: true, cancelable: true }));
  });
}

test("quality popup supports keyboard selection and sends chosen quality to the server", async () => {
  await mount();
  expect(host.querySelector("select")).toBeNull();
  trigger().focus();
  await key("ArrowDown");
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(option(0));
  await key("End");
  expect(document.activeElement).toBe(option(3));
  await key("Home");
  await key("ArrowUp");
  expect(document.activeElement).toBe(option(3));
  await act(async () => option(3).click());
  expect(trigger().textContent).toContain("Lossy (up to 320 kbps)");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  await act(async () => button("Download").click());
  expect(requests).toEqual([{
    tracks: [{ provider: "qobuz", providerTrackId: "1" }, { provider: "tidal", providerTrackId: "2" }],
    quality: "lossy", target: "server", clientIds: [], title: "MEGA",
  }]);
});

test("Escape dismisses only the quality popup and restores trigger focus", async () => {
  await mount();
  await act(async () => trigger().click());
  await key("ArrowDown");
  await key("Escape");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  expect(host.querySelector("dialog")!.open).toBe(true);
  expect(option(0)).toBeUndefined();
  await key("ArrowDown");
  expect(option(0).getAttribute("aria-checked")).toBe("true");
  expect(requests).toEqual([]);
});

test("a closing dropdown restores focus and releases its DOM, including on rapid reopen", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setReducedMotion(false);
  try {
    await act(async () => root!.render(<Dropdown label="Quality" value="max" options={[{ value: "max", label: "Max" }]} onChange={() => {}} />));
    const trigger = host.querySelector<HTMLButtonElement>(".dropdownTrigger")!;
    trigger.focus();
    await key("ArrowDown");
    const popup = host.querySelector<HTMLElement>(".dropdownMenu")!;
    popup.getBoundingClientRect = () => new dom.DOMRect(20, 40, 240, 160);
    await key("Escape");

    expect(document.activeElement === trigger).toBe(true);
    expect(document.querySelector(".dropdownMenu")).toBeNull();
    await key("ArrowDown");
    expect(document.querySelectorAll(".dropdownMenu")).toHaveLength(1);
    expect(host.querySelector<HTMLElement>(".dropdownMenu")?.hasAttribute("data-instant")).toBe(true);
  } finally {
    setReducedMotion(true);
  }
});

test("several places can be chosen at once, and the quality and server are remembered", async () => {
  await mount();
  await act(async () => trigger().click());
  await act(async () => option(2).click());
  await act(async () => place("Laptop").click());
  await act(async () => button("Download").click());
  expect(requests.map(({ quality, target, clientIds }) => ({ quality, target, clientIds }))).toEqual([
    { quality: "cd", target: "clients", clientIds: ["laptop"] }, { quality: "cd", target: "server", clientIds: [] },
  ]);
  await act(async () => openDownloadDialog(["qobuz:1"], "Another"));
  expect(trigger().textContent).toContain("CD (16-bit / 44.1 kHz)");
  expect(place("Server").getAttribute("aria-checked")).toBe("true");
  expect(place("Laptop").getAttribute("aria-checked")).toBe("false");
  // With nowhere to put them there is nothing to start.
  await act(async () => place("Server").click());
  expect(button("Download").disabled).toBe(true);
});

test("a download closes the dialog, shows how far it is and says when it ends", async () => {
  await mount();
  await act(async () => button("Download").click());
  expect(host.querySelector("dialog")!.open).toBe(false);
  expect(notices).toEqual(["Downloading MEGA"]);
  jobs = [job({ title: "MEGA", done: 1, current: "qobuz:1" })];
  await act(async () => { await refreshServerDownloads(); });
  expect(host.querySelector(".downloadRing")!.getAttribute("aria-valuenow")).toBe("50");
  expect(host.querySelector(".downloadJob")!.textContent).toBe("MEGA1 of 2 to the server");
  jobs = [job({ title: "MEGA", done: 2, finished: true })];
  await act(async () => { await refreshServerDownloads(); });
  expect(host.querySelector(".downloadRing")).toBeNull();
  expect(host.querySelector(".downloadJobs")).toBeNull();
  expect(notices.at(-1)).toBe("Downloaded MEGA");
});

test("songs that failed stay listed until they are tried again or dismissed", async () => {
  jobs = [job({ title: "MEGA", done: 1, failed: 1, error: "Download timed out", finished: true })];
  await mount();
  // It ended before this app was open, so it isn't announced.
  expect(notices).toEqual([]);
  expect(host.textContent).toContain("1 of 2 songs couldn’t be downloaded · The connection dropped");
  await act(async () => button("Try Again").click());
  expect(asked).toEqual(["/jobs/1/retry"]);
  expect(host.querySelectorAll(".downloadJob")).toHaveLength(1);
  expect(host.textContent).not.toContain("couldn’t be downloaded");

  jobs = [job({ id: 10, done: 0, failed: 2, finished: true })];
  await act(async () => { await refreshServerDownloads(); });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Dismiss"]')!.click());
  expect(asked.at(-1)).toBe("/jobs/10/forget");
  expect(host.querySelector(".downloadJobs")).toBeNull();
  // A list that still has it doesn't bring it back.
  await act(async () => { await refreshServerDownloads(); });
  expect(host.querySelector(".downloadJobs")).toBeNull();
});

test("a download an older server can't stop comes back rather than seem stopped", async () => {
  oldServer = true;
  jobs = [job({ id: 20, title: "MEGA", done: 1 })];
  await mount();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Stop downloading MEGA"]')!.click());
  expect(notices).toEqual(["Couldn’t stop the download"]);
  expect(host.querySelectorAll(".downloadJob")).toHaveLength(1);
  oldServer = false;
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Stop downloading MEGA"]')!.click());
  expect(host.querySelector(".downloadJobs")).toBeNull();
});

test("Download starts at once, and an older server's job is still named and tried again", async () => {
  jobId = 40;
  await mount();
  await act(async () => { closeDownloadDialog(); await startDownload(["qobuz:1", "tidal:2", "local:3"], "MEGA"); });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ target: "server", quality: "max", title: "MEGA", tracks: [{ providerTrackId: "1" }, { providerTrackId: "2" }] });
  expect(notices).toEqual(["Downloading MEGA"]);
  await act(async () => startDownload(["qobuz:1"], "Song"));
  expect(notices.at(-1)).toBe("Already downloading");

  oldServer = true;
  jobId = 41;
  jobs = [job({ id: 40, done: 1, failed: 1, finished: true, error: "error sending request" })];
  await act(async () => { await refreshServerDownloads(); });
  expect(host.querySelector(".downloadJob strong")!.textContent).toBe("MEGA");
  await act(async () => button("Try Again").click());
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ target: "server", title: "MEGA" });
  expect(host.querySelectorAll(".downloadJob")).toHaveLength(1);
  // Kept for the next start: the older server still lists the one that failed.
  expect(JSON.parse(dom.localStorage.getItem("ambra.started-downloads.v1")!).forgotten).toContain(40);
});

test("a menu gathers its downloads in one submenu, by what each place has", async () => {
  const labels = (ids: string[], available = true) => downloadActions(ids, "MEGA", available).map(action => [action.label, action.submenu!.map(item => item.label)]);
  setServerOnline(true);
  entries = [{ id: "qobuz:1" }];
  await refreshServerDownloads();
  expect(labels(["tidal:2"])).toEqual([["Manage Downloads", ["Download to Server", "Download To…"]]]);
  expect(labels(["qobuz:1"])).toEqual([["Manage Downloads", ["Download To…", "Remove from Server"]]]);
  expect(labels(["qobuz:1", "tidal:2"])).toEqual([["Manage Downloads", ["Download to Server", "Download To…", "Remove from Server"]]]);
  expect(labels(["qobuz:1"], false)).toEqual([["Manage Downloads", ["Remove from Server"]]]);
  expect(labels(["tidal:2"], false)).toEqual([]);
  setServerOnline(false);
});

test("another device's own downloads are left to it", async () => {
  jobs = [job({ id: 30, target: "client", clientId: "phone", targetName: "Phone", failed: 2, finished: true, error: "x" })];
  await mount();
  expect(host.querySelector(".downloadJobs")).toBeNull();
});

test("a rejected download leaves the dialog open and shows the error", async () => {
  await mount();
  rejectDownload = true;
  await act(async () => button("Download").click());
  expect(host.querySelector("dialog")!.open).toBe(true);
  expect(host.textContent).toContain("Server unavailable");
  expect(host.querySelector(".downloadJobs")).toBeNull();
});

test("queue icon keeps its size regardless of player stylesheet load order", () => {
  const controls = readFileSync(new URL("../src/components/ExtraCtrls.css", import.meta.url), "utf8");
  const player = readFileSync(new URL("../src/components/NowPlayingBar.css", import.meta.url), "utf8");
  const container = document.createElement("div");
  container.innerHTML = '<div id="extraCtrls"><button id="queueBtn"><img id="queueImg" src="/queue.svg"></button></div>';
  document.body.append(container);
  const style = document.createElement("style");
  document.head.append(style);
  try {
    for (const css of [controls + player, player + controls]) {
      style.textContent = css;
      expect(dom.getComputedStyle(container.querySelector("img")!).width).toBe("32px");
      expect(dom.getComputedStyle(container.querySelector("img")!).height).toBe("32px");
      expect(dom.getComputedStyle(container.querySelector("button")!).width).toBe("35px");
    }
  } finally { container.remove(); style.remove(); }
});
