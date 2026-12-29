import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { DspPanel } from "../src/components/settings/DspPanel";
import { LocalSettings } from "../src/components/settings/LocalSettings";
import { createRoot, type Root } from "react-dom/client";
import { ExtraCtrls, formatLevels } from "../src/components/ExtraCtrls";
import { ConnectDevices } from "../src/components/ConnectDevices";
import { NowPlayingBar } from "../src/components/NowPlayingBar";
import type { ConnectCommand, RepeatMode } from "../src/api/connect";
import type { AudioDeckController } from "../src/hooks/useAudioPlayer";
import type { Track } from "../src/types/music";
import { AudioSettingsProvider, type AudioSettingsApi } from "../src/hooks/AudioSettingsContext";
import { defaultAudioSettings } from "../src/utils/audioSettings";
import * as connection from "../src/api/serverConnection";
import { useEndpoints } from "../src/utils/playbackTarget";
import { createPlaybackClock } from "../src/utils/playbackClock";

const dom = new Window({ url: "http://localhost/" });
let root: Root | undefined;
let host: HTMLDivElement;
let saved: number[] = [];

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator,
    HTMLElement: dom.HTMLElement, Element: dom.Element, WheelEvent: dom.WheelEvent, IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: dom.getComputedStyle.bind(dom), ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  saved = [];
});
afterAll(() => { dom.happyDOM.abort(); });

test("browser settings do not offer a native scan or report a false success", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<LocalSettings onRescanLocalMusic={async () => 0} />));
  expect(host.querySelectorAll("button:disabled")).toHaveLength(2);
  expect(host.textContent).toContain("desktop app");
});

test("DSP protects a dirty preset and clears its warning after saving", async () => {
  function Panel() {
    const [id, select] = useState<string | null>(null);
    return <DspPanel active presetId={id} onPresetChange={select} />;
  }
  const api: AudioSettingsApi = {
    native: false, devices: async () => [], load: async () => defaultAudioSettings(), save: async () => {},
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<AudioSettingsProvider api={api}><Panel /></AudioSettingsProvider>));
  const click = (label: string) => act(async () => {
    Array.from(host.querySelectorAll("button")).find(button => button.textContent === label)!.click();
  });
  await click("New preset");
  await click("Add band");
  await click("Delete");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Save or discard");
  await click("Save preset");
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.querySelector(".dspPresetItem span")?.textContent).toBe("1 band");
  await click("Delete");
  expect(host.querySelector(".dspPresetItem")).toBeNull();
});

async function mount(volume = 50, saving?: Promise<void>) {
  let settings = defaultAudioSettings();
  settings.outputs[0].volume = volume;
  const api: AudioSettingsApi = {
    native: false,
    load: async () => settings,
    devices: async () => [],
    save: async next => { await saving; settings = next; saved.push(next.outputs[0].volume); },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<AudioSettingsProvider api={api}><ExtraCtrls /></AudioSettingsProvider>));
}

function dispatchWheel(deltaY: number, deltaMode = 0, target: Element = host.querySelector("#volumeBtn")!) {
  const event = new dom.WheelEvent("wheel", { deltaY, deltaMode, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

test.each([100, 120, 144, 150, 160])("a %s-pixel mouse-wheel event changes volume by exactly five points", async delta => {
  await mount();
  await act(async () => { expect(dispatchWheel(delta).defaultPrevented).toBe(true); });
  expect(saved).toEqual([45]);
  await act(async () => { dispatchWheel(-delta); });
  expect(saved).toEqual([45, 50]);
});

test("the volume button shows every output's level", () => {
  expect(formatLevels([40])).toBe("40%");
  expect(formatLevels([40, 40, 40, 40])).toBe("40%");
  expect(formatLevels([65, 40])).toBe("65 · 40%");
  expect(formatLevels([65, 40, 80])).toBe("65 · 40 · 80%");
  expect(formatLevels([65, 40, 80, 25])).toBe("25–80%");
});

test("line and page wheel events use the same five-point step", async () => {
  await mount();
  await act(async () => { dispatchWheel(3, 1); });
  expect(saved.at(-1)).toBe(45);
  await act(async () => { dispatchWheel(-1, 2); });
  expect(saved.at(-1)).toBe(50);
});

test("rapid wheel events accumulate before React renders", async () => {
  await mount();
  await act(async () => {
    dispatchWheel(144);
    dispatchWheel(150);
    dispatchWheel(160);
  });
  expect(saved.at(-1)).toBe(35);
  expect(host.querySelector(".volumePercentage")!.textContent).toBe("35%");
});

test("volume clamps at its limits and ignores zero vertical scroll", async () => {
  await mount(98);
  await act(async () => { dispatchWheel(-144); });
  expect(saved).toEqual([100]);
  await act(async () => {
    dispatchWheel(-150);
    expect(dispatchWheel(0).defaultPrevented).toBe(false);
  });
  expect(saved).toEqual([100]);
  await act(async () => { for (let index = 0; index < 25; index++) dispatchWheel(144); });
  expect(saved.at(-1)).toBe(0);
});

test("scrolling the output-device list does not change volume or block scrolling", async () => {
  await mount();
  const list = document.createElement("div");
  list.className = "audioDeviceList";
  host.querySelector(".volumeControlContainer")!.append(list);
  await act(async () => { expect(dispatchWheel(144, 0, list).defaultPrevented).toBe(false); });
  expect(saved).toEqual([]);
});

test("a pending volume write leaves the output row enabled and mounted", async () => {
  const write = Promise.withResolvers<void>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "isTauri");
  Object.defineProperty(globalThis, "isTauri", { value: true, configurable: true });
  try {
    await mount(50, write.promise);
    await act(async () => host.querySelector<HTMLButtonElement>("#volumeBtn")!.click());
    const row = () => document.querySelector<HTMLButtonElement>(".audioDeviceList button[role=radio]");
    const original = row();
    await act(async () => { dispatchWheel(144); });
    expect(saved).toEqual([]);
    expect(row()).toBe(original);
    expect(row()?.disabled).toBe(false);
    expect(host.querySelector(".volumePercentage")!.textContent).toBe("45%");
  } finally {
    await act(async () => write.resolve());
    if (previous) Object.defineProperty(globalThis, "isTauri", previous);
    else Reflect.deleteProperty(globalThis, "isTauri");
  }
  expect(saved).toEqual([45]);
});

test("remote outputs survive opening, reopening and a brief absence, then expire", async () => {
  const server = spyOn(connection, "getServerConnection").mockReturnValue({
    clientId: "desktop", server: { id: "server" },
  } as connection.ServerConnection);
  const clock = spyOn(performance, "now").mockReturnValue(100);
  const phone = { id: "phone", devices: [{ id: "speaker", name: "iPhone" }] };
  const delayed = Promise.withResolvers<Response>();
  const oldFetch = globalThis.fetch;
  let response = Promise.resolve(Response.json([phone]));
  globalThis.fetch = (async () => response) as typeof fetch;
  function List({ live }: { live: boolean }) {
    const endpoints = useEndpoints(true, true, live);
    return <>{endpoints.map(endpoint => <span key={endpoint.id}>{endpoint.devices[0]?.name}</span>)}</>;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = (live: boolean) => act(async () => root!.render(<List live={live} />));
  try {
    await render(false);
    expect(host.textContent).toBe("iPhone");
    const row = host.firstChild;
    response = delayed.promise;
    await render(true);
    expect(host.firstChild).toBe(row);
    await act(async () => delayed.resolve(Response.json([])));
    expect(host.firstChild).toBe(row);
    response = Promise.resolve(Response.json([phone]));
    await render(false);
    expect(host.firstChild).toBe(row);
    clock.mockReturnValue(4000);
    response = Promise.resolve(Response.json([]));
    await render(true);
    expect(host.firstChild).toBe(row);
    clock.mockReturnValue(7100);
    response = Promise.resolve(Response.json([]));
    await render(false);
    expect(host.textContent).toBe("");
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    globalThis.fetch = oldFetch;
    clock.mockRestore();
    server.mockRestore();
  }
});

test("the volume menu restores the chosen tab after closing and after the player remounts", async () => {
  const volumeMenuTabKey = "ambra.volume-menu-tab.v1";
  const nativeEnvironment = { isTauri: true, localStorage: dom.localStorage };
  const previous = Object.fromEntries(Object.keys(nativeEnvironment).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(nativeEnvironment)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const clickVolume = () => act(async () => host.querySelector<HTMLButtonElement>("#volumeBtn")!.click());
  const selected = () => document.querySelector('[aria-label="Audio device setup"] [aria-checked="true"]')?.textContent;
  try {
    dom.localStorage.setItem(volumeMenuTabKey, "unknown");
    await mount();
    await clickVolume();
    expect(selected()).toBe("Ambra Devices");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-value="connect"]')!.click());
    await clickVolume();
    await clickVolume();
    expect(selected()).toBe("Spotify Connect");
    expect(document.activeElement?.textContent).toBe("Spotify Connect");

    await act(async () => root!.unmount());
    host.remove();
    await mount();
    await clickVolume();
    expect(selected()).toBe("Spotify Connect");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-value="ambra"]')!.click());
    expect(dom.localStorage.getItem(volumeMenuTabKey)).toBe("ambra");
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    dom.localStorage.removeItem(volumeMenuTabKey);
    for (const key of Object.keys(nativeEnvironment)) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("Spotify Connect lists remote devices and returns playback to Ambra", async () => {
  const oldFetch = globalThis.fetch;
  const commands: unknown[] = [];
  const statusRequests: AbortSignal[] = [];
  let activeDeviceId = "speaker";
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const command = JSON.parse(String(init.body));
      commands.push(command);
      if (command.type === "transfer") activeDeviceId = command.deviceId;
      if (command.type === "disconnect") activeDeviceId = "";
      return new Response(null, { status: 204 });
    }
    statusRequests.push(init!.signal!);
    return Response.json({
      state: "ready",
      devices: [
        { id: "ambra", name: "Ambra", local: true, canTransfer: true },
        { id: "soloist", name: "Ambra Soloist Pairing", canTransfer: true },
        { id: "phone", name: "Phone", canTransfer: true },
        { id: "speaker", name: "Speaker", local: false, canTransfer: true },
        { id: "restricted", name: "Restricted", local: false, canTransfer: false },
        { id: "lan:echo:1", name: "Echo Dot", local: false, canTransfer: false, requiresActivation: true },
      ],
      activeDeviceId,
      playback: { title: "Track", positionMs: 6000, durationMs: 90000, playing: true, buffering: false },
      error: null,
    });
  }) as typeof fetch;
  try {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<ConnectDevices provider="spotify" connected active={false} />));
    expect(statusRequests).toHaveLength(0);
    await act(async () => root!.render(<ConnectDevices provider="spotify" connected />));
    const button = (text: string) => [...host.querySelectorAll("button")].find(row => row.textContent === text)!;
    expect(button("Speaker").getAttribute("aria-current")).toBe("true");
    expect(button("Ambra")).toBeUndefined();
    expect(button("Phone").disabled).toBe(false);
    expect(button("Restricted").disabled).toBe(true);
    expect(button("Echo Dot").disabled).toBe(true);
    expect(host.textContent).toContain("Start Spotify on an unavailable device to enable transfers.");

    // Ambra's own player: already playing here, so there is nothing to transfer.
    expect(button("Ambra Soloist Pairing")).toBeUndefined();
    await act(async () => button("This app").click());
    expect(commands).toEqual([]);

    await act(async () => button("Phone").click());
    expect(commands).toEqual([{ type: "transfer", deviceId: "phone" }]);
    expect(button("Phone").getAttribute("aria-current")).toBe("true");

    await act(async () => root!.render(<ConnectDevices provider="spotify" connected linked />));
    expect(host.querySelector('[aria-label="Pause Spotify"]')).toBeNull();
    expect(host.querySelector('input[placeholder*="URI"]')).toBeNull();
    await act(async () => button("This app").click());
    expect(commands.at(-1)).toEqual({ type: "disconnect" });
    await act(async () => button("Return to Ambra playback").click());
    expect(commands.at(-1)).toEqual({ type: "disconnect" });
    expect(commands).toHaveLength(3);

    const lastStatus = statusRequests.at(-1)!;
    await act(async () => root!.render(<ConnectDevices provider="spotify" connected active={false} />));
    expect(lastStatus.aborted).toBe(true);
    expect(button("Phone").getAttribute("aria-current")).toBeNull();
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    globalThis.fetch = oldFetch;
  }
});

test("Spotify Connect streams remote volume and keeps the device list stable", async () => {
  const oldFetch = globalThis.fetch;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let streamSignal: AbortSignal | null = null;
  let volumePercent = 37;
  let state = "ready";
  const phone = { id: "cellular-phone", name: "Cellular phone", canTransfer: true };
  const computer = { id: "computer", name: "Computer", canTransfer: true };
  let devices = [phone];
  const encoder = new TextEncoder();
  const publish = () => stream.enqueue(encoder.encode(JSON.stringify({
    state,
    devices,
    activeDeviceId: "cellular-phone",
    playback: { title: "Remote track", positionMs: 6000, durationMs: 90000, playing: false, buffering: false },
    controls: { volumePercent, supportsVolume: true, shuffle: false, repeat: "off", disallowed: ["skipping_prev"] },
    error: null,
  }) + "\n"));
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toEndWith("/api/connect/spotify/events");
    streamSignal = init?.signal ?? null;
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        publish();
      },
    }), { headers: { "Content-Type": "application/x-ndjson" } });
  }) as typeof fetch;
  try {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<ConnectDevices provider="spotify" connected linked />));
    const volume = () => host.querySelector<HTMLInputElement>('[aria-label="Spotify volume"]')!;
    expect(volume().value).toBe("37");
    expect(host.querySelector('[aria-label="Previous Spotify track"]')).toBeNull();
    await act(async () => {
      volumePercent = 42;
      publish();
    });
    expect(volume().value).toBe("42");
    expect(host.textContent).not.toContain("Shuffle");
    expect(host.querySelector('[aria-label="Spotify repeat mode"]')).toBeNull();
    const row = (name: string) => [...host.querySelectorAll(".connectDevice")].find(device => device.textContent === name);
    const phoneRow = row("Cellular phone");
    await act(async () => {
      state = "connecting";
      devices = [];
      publish();
      publish();
    });
    expect(row("Cellular phone")).toBe(phoneRow);
    await act(async () => {
      state = "ready";
      devices = [computer, phone];
      publish();
    });
    expect(row("Computer")).toBeDefined();
    expect(row("Cellular phone")).toBe(phoneRow);
    const computerRow = row("Computer");
    await act(async () => {
      devices = [computer];
      publish();
    });
    expect(row("Cellular phone")).toBeUndefined();
    expect(row("Computer")).toBe(computerRow);
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    expect(streamSignal?.aborted).toBe(true);
    globalThis.fetch = oldFetch;
  }
});

test("both playback bars follow Spotify shuffle and repeat and skip unsupported repeat modes", async () => {
  const oldFetch = globalThis.fetch;
  const commands: ConnectCommand[] = [];
  const deviceId = "computer";
  let shuffle = false;
  let repeat: RepeatMode = "off";
  let disallowed: string[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const snapshot = () => ({
    state: "ready",
    devices: [],
    activeDeviceId: deviceId,
    playback: null,
    controls: { volumePercent: null, supportsVolume: false, shuffle, repeat, disallowed },
    error: null,
  });
  const publish = () => stream.enqueue(encoder.encode(JSON.stringify(snapshot()) + "\n"));
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "POST") {
      const command: ConnectCommand = JSON.parse(String(init.body));
      commands.push(command);
      if (command.type === "shuffle") shuffle = command.enabled;
      if (command.type === "repeat") repeat = command.mode;
      publish();
      return new Response(null, { status: 204 });
    }
    if (String(url).endsWith("/api/connect/spotify")) return Response.json(snapshot());
    expect(String(url)).toEndWith("/api/connect/spotify/events");
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        publish();
      },
    }), { headers: { "Content-Type": "application/x-ndjson" } });
  }) as typeof fetch;

  const track = {
    globalId: "local:track", provider: "local", name: "Track", artist: "Artist", album: "Album",
    artists: [], audio: "", cover: "", nativeCover: null, albumId: null,
  } as Track;
  const clock = createPlaybackClock();
  const noop = () => {};
  const render = (variant: "compact" | "expanded", selected = deviceId, compactStyle: "simple" | "familiar" = "familiar") =>
    act(async () => root!.render(<NowPlayingBar
      variant={variant} compactStyle={compactStyle} track={track} clock={clock} duration={60}
      connectDeviceId={selected} audioDecks={{} as AudioDeckController} isPlaying
      previousActivation={0} nextActivation={0} canGoBack canSkip onPrevious={noop} onNext={noop}
      onTogglePlayback={noop} onOpenEntity={noop} onSeek={noop}
    />));

  try {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await render("compact");
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("#controls button")];
    expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual(["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
    const shuffleButton = buttons[0];
    const repeatButton = buttons[4];
    expect(shuffleButton.querySelector("img")?.getAttribute("src")).toBe("/shuffle.svg");
    expect(repeatButton.querySelector("img")?.getAttribute("src")).toBe("/resync.svg");
    await act(async () => shuffleButton.click());
    expect(shuffleButton.getAttribute("aria-pressed")).toBe("true");
    await render("expanded");
    expect(host.querySelectorAll("#controls button")).toHaveLength(5);
    expect(host.querySelector(".playbackShuffle")).toBe(shuffleButton);
    expect(shuffleButton.getAttribute("aria-pressed")).toBe("true");
    await act(async () => shuffleButton.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, metaKey: true })));
    expect(shuffleButton.getAttribute("aria-pressed")).toBe("true");
    await act(async () => shuffleButton.click());
    expect(shuffleButton.getAttribute("aria-pressed")).toBe("false");
    for (const mode of ["context", "track", "off"]) {
      await act(async () => repeatButton.click());
      expect(repeatButton.dataset.mode).toBe(mode);
      expect(repeatButton.getAttribute("aria-pressed")).toBe(String(mode !== "off"));
    }
    await act(async () => {
      disallowed = ["toggling_repeat_context", "toggling_shuffle"];
      publish();
    });
    expect(shuffleButton.disabled).toBe(true);
    await act(async () => repeatButton.click());
    expect(repeatButton.dataset.mode).toBe("track");
    expect(commands).toEqual([
      { type: "shuffle", enabled: true },
      { type: "shuffle", enabled: false },
      { type: "shuffle", enabled: true },
      { type: "shuffle", enabled: false },
      { type: "repeat", mode: "context" },
      { type: "repeat", mode: "track" },
      { type: "repeat", mode: "off" },
      { type: "repeat", mode: "track" },
    ]);
    await render("expanded", "another-device");
    expect(repeatButton.disabled).toBe(true);
    for (const variant of ["compact", "expanded"] as const) {
      await render(variant, deviceId, "simple");
      expect([...host.querySelectorAll("#controls button")].map(button => button.getAttribute("aria-label")))
        .toEqual(["Previous", "Pause", "Next"]);
    }
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    globalThis.fetch = oldFetch;
  }
});
