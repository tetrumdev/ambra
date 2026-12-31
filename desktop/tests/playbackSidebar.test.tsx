import type { PlaylistMenuOptions } from "../src/components/TrackCollectionMenu";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { TrackLyrics } from "../src/types/lyrics";
import type { QueueHistoryEntry, QueueItem, Track } from "../src/types/music";
import { parsePlaylistSnapshot, PLAYLIST_STORAGE_KEY } from "../src/utils/playlistStorage";
import { queueSnapshot } from "../src/utils/queueStorage";

const dom = new Window({ url: "http://localhost/" });
let scannedSongs: Track[] = [];
let fullscreen = false;
let resized: (() => Promise<void>) | undefined;
const tauri = await import("@tauri-apps/api/core");
mock.module("@tauri-apps/api/core", () => ({
  ...tauri,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost${path}`,
  invoke: async (name: string) => {
    if (name === "load_cached_music" || name === "scan_music") return scannedSongs;
    if (name === "native_audio_status") {
      return { currentSource: null, currentTime: 0, duration: 0, isPlaying: false, buffering: false, ended: false, error: null, audioQuality: null };
    }
    return null;
  },
}));
const tauriEvents = await import("@tauri-apps/api/event");
mock.module("@tauri-apps/api/event", () => ({ ...tauriEvents, listen: async () => () => {} }));
const tauriWindow = await import("@tauri-apps/api/window");
mock.module("@tauri-apps/api/window", () => ({
  ...tauriWindow,
  getCurrentWindow: () => ({
    isFullscreen: async () => fullscreen,
    isFocused: async () => false,
    isVisible: async () => true,
    onResized: async (handler: typeof resized) => { resized = handler; return () => { resized = undefined; }; },
    onFocusChanged: async () => () => {},
  }),
}));
const tauriWebview = await import("@tauri-apps/api/webview");
mock.module("@tauri-apps/api/webview", () => ({
  ...tauriWebview, getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
const lyrics: TrackLyrics = {
  status: "lyrics", instrumental: false, sync: "line", hasWordSync: false,
  plainLyrics: "An actual line", language: "en", source: "lrclib", originalFormat: "lrc",
  lines: [{
    text: "An actual line", startMs: 1000, endMs: null, singer: null,
    segments: [{ text: "An actual line", startMs: 1000, endMs: null, granularity: "line", singer: null }],
    words: [], translations: [], romanization: [], backgroundVocals: [], key: null,
  }],
  offsetMs: 0, singers: [], failedProviders: [],
};
const lyricsCache = await import("../src/utils/lyricsCache");
mock.module("../src/utils/lyricsCache", () => ({
  ...lyricsCache, cachedLyrics: () => lyrics, loadLyrics: async () => lyrics, preloadLyrics: async () => {},
}));

beforeAll(() => {
  Object.defineProperty(dom.document, "fonts", { value: { ready: Promise.resolve() } });
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, Image: dom.Image,
    ResizeObserver: dom.ResizeObserver, MutationObserver: dom.MutationObserver, CustomEvent: dom.CustomEvent,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    SVGElement: dom.SVGElement, HTMLImageElement: dom.HTMLImageElement, matchMedia: dom.matchMedia.bind(dom),
    CSS: dom.CSS, getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  });
});
afterAll(() => { dom.happyDOM.abort(); });

function song(name: string): Track {
  return {
    globalId: `local:/Music/${name}.flac`, provider: "local", providerTrackId: name, playbackKind: "direct",
    name, artist: "Artist", album: "Album", artists: [], albumArtists: [], durationSeconds: 180,
    audio: `/Music/${name}.flac`, cover: "/ambraIcon.svg", nativeCover: null,
  };
}

function queueSong(track: Track, entryId: number): QueueItem {
  return { track, source: { kind: "library", id: "library", entryId }, shufflePackageId: null };
}

test("the shuffle button toggles the queue order and Command-click reshuffles", async () => {
  const current = song("Current");
  const first = song("First");
  const second = song("Second");
  localStorage.setItem("ambra.playback.v1", JSON.stringify({ trackId: current.globalId, positionSeconds: 0 }));
  localStorage.setItem("ambra.queue.v1", JSON.stringify(queueSnapshot([], queueSong(current, 0), [first, second].map(queueSong))));
  // The simplified bar, the default, has no shuffle button.
  localStorage.setItem("ambra.ui-preferences.v1", JSON.stringify({ version: 4, ui: { playbackBarStyle: "familiar" } }));

  const { default: App } = await import("../src/App");
  const host = document.createElement("div");
  document.body.append(host);
  let root = createRoot(host);
  const saved = () => JSON.parse(localStorage.getItem("ambra.queue.v1")!);
  const upcoming = () => saved().upcoming.map((entry: { globalTrackId: string }) => entry.globalTrackId);
  const shuffle = () => host.querySelector<HTMLButtonElement>(".playbackShuffle")!;

  try {
    await act(async () => root.render(<App localOnly />));
    expect(shuffle().disabled).toBe(false);
    await act(async () => shuffle().click());
    expect(shuffle().getAttribute("aria-pressed")).toBe("true");
    expect(upcoming()).toEqual([second.globalId, first.globalId]);

    for (const order of [[first, second], [second, first]]) {
      await act(async () => shuffle().dispatchEvent(new dom.MouseEvent("click", { bubbles: true, metaKey: true })));
      expect(shuffle().getAttribute("aria-pressed")).toBe("true");
      expect(upcoming()).toEqual(order.map(track => track.globalId));
    }

    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App localOnly />));
    expect(shuffle().getAttribute("aria-pressed")).toBe("true");
    await act(async () => shuffle().click());
    expect(shuffle().getAttribute("aria-pressed")).toBe("false");
    expect(upcoming()).toEqual([first.globalId, second.globalId]);
    expect(saved().current.globalTrackId).toBe(current.globalId);
    expect(saved().history).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem("ambra.playback.v1");
    localStorage.removeItem("ambra.queue.v1");
    localStorage.removeItem("ambra.ui-preferences.v1");
  }
});

test("the Quality column uses the active Spotify renderer for the current song", async () => {
  const { TrackExtraCells } = await import("../src/components/TrackExtraCells");
  const { NowPlayingProvider } = await import("../src/hooks/useNowPlaying");
  const { TrackColumnsContext } = await import("../src/hooks/useTrackColumns");
  const current: Track = { ...song("Current"), globalId: "spotify:current", provider: "spotify", quality: "Ogg Vorbis 160 kbps" };
  const upcoming: Track = { ...current, globalId: "spotify:upcoming" };
  const host = document.createElement("div");
  const root = createRoot(host);
  const noop = () => {};
  const render = (qualityLabel?: string) => act(async () => root.render(
    <NowPlayingProvider trackId={current.globalId} qualityLabel={qualityLabel} isPlaying togglePlayback={noop}>
      <TrackColumnsContext.Provider value={{ extra: ["quality"], setExtra: noop, hidden: [], setHidden: noop, stats: new Map() }}>
        <TrackExtraCells track={current} />
        <TrackExtraCells track={upcoming} />
      </TrackColumnsContext.Provider>
    </NowPlayingProvider>,
  ));
  const qualityCells = () => Array.from(host.querySelectorAll(".qualityColumnCell"), cell => cell.textContent);

  try {
    await render("Lossless requested");
    expect(qualityCells()).toEqual(["Lossless requested", "Ogg Vorbis 160"]);
    await render();
    expect(qualityCells()).toEqual(["Ogg Vorbis 160", "Ogg Vorbis 160"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the sidebar edits the live queue, displays lyrics and history, and restores the queue after the player", async () => {
  const current = song("Current");
  const next = [song("First"), song("Second"), song("Third"), song("Fourth")];
  const recent = [song("Older"), song("Latest")];
  localStorage.setItem("ambra.playback.v1", JSON.stringify({ trackId: current.globalId, positionSeconds: 0 }));
  localStorage.setItem("ambra.queue.v1", JSON.stringify(queueSnapshot([], queueSong(current, 0), next.map(queueSong))));
  localStorage.setItem("ambra.listening-history.v1", JSON.stringify({ version: 1, entries: recent.map((track, index) => ({ track, lastPlayedAt: index + 1 })) }));
  localStorage.setItem(PLAYLIST_STORAGE_KEY, JSON.stringify({
    version: 1, tracks: [], playlists: [
      { id: "sidebar-song", name: "Sidebar song", trackIds: [] },
      { id: "sidebar-history", name: "Sidebar history", trackIds: [] },
    ],
  }));

  const { default: App } = await import("../src/App");
  const viewport = document.createElement("div");
  viewport.className = "appViewport";
  document.body.append(viewport);
  const root = createRoot(viewport);
  const pane = () => viewport.querySelector("#playbackSidebar");
  const click = async (selector: string) => {
    const button = viewport.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    await act(async () => button!.click());
  };
  const press = (key: string, code = key) => act(async () => {
    window.dispatchEvent(new dom.KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
  });
  const upcoming = () => [...viewport.querySelectorAll('.playbackSidebarRows .playbackSidebarRow:not([data-played]):not([aria-current]) .trackPlayButton')]
    .map(button => button.getAttribute("aria-label"));
  const played = () => [...viewport.querySelectorAll(".playbackSidebarRows .playbackSidebarRow[data-played] .trackPlayButton")]
    .map(button => button.getAttribute("aria-label"));
  const menu = () => viewport.querySelector("#trackMenuBackdrop");
  const menuAction = async (label: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("#trackMenuBackdrop button, .menuFlyout button")].find(button => button.textContent?.trim() === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  const savedPlaylist = (id: string) => parsePlaylistSnapshot(localStorage.getItem(PLAYLIST_STORAGE_KEY))
    .playlists.find(playlist => playlist.id === id)?.trackIds;
  const savedQueue = () => JSON.parse(localStorage.getItem("ambra.queue.v1")!);

  try {
    await act(async () => root.render(<App localOnly />));
    const main = viewport.querySelector("main.appScreen");
    expect(pane()).toBeNull();
    await click("#queueBtn");
    expect(viewport.querySelector("main.appScreen")).toBe(main);
    expect(pane()?.querySelector('[aria-current="true"]')?.textContent).toContain("Current");
    expect(upcoming()).toEqual(["Play First", "Play Second", "Play Third", "Play Fourth"]);
    expect(pane()?.querySelector('[aria-current="true"] .trackPlayButton')).not.toBeNull();

    await click('[aria-label="Actions for First"].trackCollectionMenuTrigger');
    await menuAction("Go to Album");
    expect(viewport.querySelector(".albumView h1")?.textContent).toBe("Album");
    expect(menu()).toBeNull();
    await click('.pageHistoryControls [aria-label="Back"]');

    await click('[aria-label="Actions for Second"].trackCollectionMenuTrigger');
    expect(menu()?.textContent).toContain("Credits");
    expect(menu()?.textContent).toContain("Move to Front");
    await menuAction("Add to Playlist");
    await menuAction("Sidebar song");
    expect(savedPlaylist("sidebar-song")).toEqual([next[1].globalId]);

    await click('.playbackSidebarRow:has([aria-label="Play Second"]) .trackName');
    expect(menu()).toBeNull();
    expect(pane()?.querySelectorAll('.playbackSidebarRows > [data-selected="true"]')).toHaveLength(1);
    await click('[aria-label="Actions for Second"].trackCollectionMenuTrigger');
    await menuAction("Move to Front");
    expect(upcoming()).toEqual(["Play Second", "Play First", "Play Third", "Play Fourth"]);

    const row = (name: string) => pane()!.querySelector(`[aria-label="Play ${name}"]`)!.closest(".libraryItem")!;
    const dragFrom = row("Third");
    const dragTo = row("First");
    const scroll = pane()!.querySelector(".playbackSidebarScroll")!;
    const hit = document.elementFromPoint;
    document.elementFromPoint = () => dragTo;
    scroll.getBoundingClientRect = () => new dom.DOMRect(20, 0, 280, 450);
    dragFrom.parentElement!.getBoundingClientRect = () => new dom.DOMRect(20, 130, 280, 150);
    dragFrom.getBoundingClientRect = () => new dom.DOMRect(20, 230, 280, 50);
    dragTo.getBoundingClientRect = () => new dom.DOMRect(20, 180, 280, 50);
    const pointer = (type: string, y: number) => new dom.PointerEvent(type, {
      bubbles: true, cancelable: true, isPrimary: true, pointerType: "mouse", pointerId: 1, clientX: 250, clientY: y,
    }) as unknown as PointerEvent;
    try {
      await act(async () => {
        dragFrom.querySelector(".coverImgContainer")!.dispatchEvent(pointer("pointerdown", 250));
        window.dispatchEvent(pointer("pointermove", 190));
        window.dispatchEvent(pointer("pointerup", 190));
      });
    } finally {
      document.elementFromPoint = hit;
    }
    expect(upcoming()).toEqual(["Play Second", "Play Third", "Play First", "Play Fourth"]);

    await act(async () => {
      row("Third").dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as MouseEvent);
    });
    // One selected song is only highlighted; the bar and checkboxes wait for a second.
    expect(pane()?.querySelector(".playbackSidebarSelection")).toBeNull();
    await act(async () => {
      row("First").dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }) as unknown as MouseEvent);
    });
    expect(pane()?.querySelectorAll('.playbackSidebarRows > [data-selected="true"]')).toHaveLength(2);
    expect(pane()?.querySelector('[aria-label="Deselect Third"]')?.getAttribute("aria-pressed")).toBe("true");
    await click(".playbackSidebarSelection .selectionRemoveAction");
    expect(upcoming()).toEqual(["Play Second", "Play Fourth"]);
    await click('[aria-label="Play Second"]');
    expect(savedQueue().current.globalTrackId).toBe(next[1].globalId);
    expect(upcoming()).toEqual(["Play Fourth"]);

    await click('[role="tab"][aria-label="Lyrics"]');
    expect(pane()?.querySelector("button.lyricLine")?.textContent).toBe("An actual line");
    await click('[role="tab"][aria-label="Queue"]');
    // What the queue played sits above the current song, older listening history above that.
    expect(played()).toEqual(["Play Older", "Play Latest", "Play again Current"]);
    const latestRow = '.playbackSidebarRow:has([aria-label="Play Latest"])';
    const rowMouse = (type: string, init = {}) => act(async () => {
      pane()!.querySelector(latestRow)!
        .dispatchEvent(new dom.MouseEvent(type, { bubbles: true, cancelable: true, ...init }) as unknown as MouseEvent);
    });
    await rowMouse("contextmenu");
    expect(menu()?.textContent).toContain("Add to Queue");
    await menuAction("Play Next");
    expect(upcoming()).toEqual(["Play Latest", "Play Fourth"]);
    expect(played()).toEqual(["Play Older", "Play again Current"]);
    // A song the queue played moves back to what's next rather than being copied there.
    await click('[aria-label="Actions for Current"].trackCollectionMenuTrigger');
    await menuAction("Add to Queue");
    expect(upcoming()).toEqual(["Play Latest", "Play Fourth", "Play Current"]);
    expect(played()).toEqual(["Play Older"]);
    await rowMouse("click");
    await act(async () => {
      pane()!.querySelector('.playbackSidebarRow:has([aria-label="Play Older"])')!
        .dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }) as unknown as MouseEvent);
    });
    expect(pane()?.querySelectorAll('.playbackSidebarRows > [data-selected="true"]')).toHaveLength(2);
    await click(".playbackSidebarSelection button:nth-child(2)");
    await menuAction("Sidebar history");
    expect(savedPlaylist("sidebar-history")?.toSorted()).toEqual(recent.map(track => track.globalId).toSorted());
    await press("Escape");
    expect(pane()?.querySelector(".playbackSidebarSelection")).toBeNull();

    await press("f", "KeyF");
    expect(viewport.querySelector('#bottomInfoBar[data-variant="expanded"]')).not.toBeNull();
    expect(viewport.querySelector(".pageHistoryControls")).toBeNull();
    await click('[aria-label="Lyrics"]');
    expect(viewport.querySelector(".pageHistoryControls")).toBeNull();
    await click('[aria-label="Close player"]');
    expect(viewport.querySelector(".pageHistoryControls")).not.toBeNull();
    expect(viewport.querySelector("main.appScreen")).toBe(main);
    expect(pane()?.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("aria-label")).toBe("Queue");
    await click('[aria-label="Close playback sidebar"]');
    expect(pane()).toBeNull();
    await press("q", "KeyQ");
    expect(pane()?.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("aria-label")).toBe("Queue");
    await click(`${latestRow} .trackPlayButton`);
    expect(savedQueue().current.globalTrackId).toBe(recent[1].globalId);

    await click("#albumName button");
    expect(viewport.querySelector(".albumView h1")?.textContent).toBe("Album");
    expect(savedQueue().current.globalTrackId).toBe(recent[1].globalId);
    await click('.pageHistoryControls [aria-label="Back"]');
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
    localStorage.removeItem(PLAYLIST_STORAGE_KEY);
  }
});

test("the big-screen queue shows played songs above the current one, and what's next below it", async () => {
  const { BigscreenQueue } = await import("../src/components/Queue");
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let root = createRoot(viewport);
  const upcoming = [{ ...queueSong(song("Next song"), 2), queueId: 2 }];
  let history: QueueHistoryEntry[] = ["Older song", "Latest song"].map((name, index) => ({
    ...queueSong(song(name), index), historyId: String(index), playedAt: new Date(index * 1000).toISOString(),
  }));
  const replayed: string[] = [];
  const render = () => root.render(<BigscreenQueue open current={queueSong(song("Current song"), 5)} isPlaying onTogglePlayback={() => {}}
    upcomingEntries={upcoming} historyEntries={history}
    jumpTo={() => {}} replayHistory={id => replayed.push(id)} reorderEntries={() => {}} deleteEntries={() => {}}
    deleteHistoryEntries={() => {}} onOpenEntity={() => {}} />);
  const rows = () => [...viewport.querySelectorAll('[aria-label="Queue"] > .queueRow .trackPlayButton')].map(button => button.getAttribute("aria-label"));

  try {
    await act(async () => render());
    expect(rows()).toEqual(["Play again Older song", "Play again Latest song", "Pause Current song", "Play Next song"]);
    await act(async () => viewport.querySelector<HTMLButtonElement>('[aria-label="Play again Latest song"]')!.click());
    expect(replayed).toEqual(["1"]);
    // A long history doesn't fill the list: the latest songs, then more on request.
    history = Array.from({ length: 100 }, (_, index) => ({
      ...queueSong(song(`Played ${index}`), index), historyId: `h${index}`, playedAt: new Date(index * 1000).toISOString(),
    }));
    await act(async () => root.unmount());
    root = createRoot(viewport);
    await act(async () => render());
    expect(rows()).toHaveLength(25 + 2);
    expect(rows()[0]).toBe("Play again Played 75");
    await act(async () => viewport.querySelector<HTMLButtonElement>(".queueEarlier")!.click());
    expect(viewport.querySelector(".queueEarlier")).toBeNull();
    expect(rows()[0]).toBe("Play again Played 0");
    history = [];
    await act(async () => render());
    expect(rows()).toEqual(["Pause Current song", "Play Next song"]);
    expect(viewport.querySelector(".queueHeading")?.textContent).not.toContain("Played");
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("the sidebar divider clamps drag and keyboard resizing and restores the chosen width", async () => {
  const { default: App } = await import("../src/App");
  const viewport = document.createElement("div");
  viewport.className = "appViewport";
  document.body.append(viewport);
  const root = createRoot(viewport);
  const previousWindowWidth = dom.innerWidth;
  const setWindowWidth = (width: number) => act(async () => dom.happyDOM.setViewport({ width }));
  const toggle = () => act(async () => viewport.querySelector<HTMLButtonElement>("#queueBtn")!.click());
  const divider = () => viewport.querySelector<HTMLElement>('[role="separator"][aria-controls="playbackSidebar"]')!;
  const width = () => viewport.style.getPropertyValue("--playback-sidebar-width");
  const press = (key: string, shiftKey = false) => act(async () => {
    divider().dispatchEvent(new dom.KeyboardEvent("keydown", { key, code: key, shiftKey, bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
  });
  const pointer = (type: string, clientX: number) => {
    divider().dispatchEvent(new dom.PointerEvent(type, {
      clientX, bubbles: true, cancelable: true, isPrimary: true, pointerType: "mouse", pointerId: 1,
    }) as unknown as PointerEvent);
  };

  try {
    // The sidebar's open state and width are remembered; start from neither.
    localStorage.removeItem("ambra.device-view.v1");
    await setWindowWidth(1200);
    await act(async () => root.render(<App localOnly />));
    await toggle();
    divider().focus();
    await press("Home");
    await press("ArrowRight");
    expect(width()).toBe("320px");
    await press("ArrowLeft", true);
    expect(width()).toBe("360px");
    expect(divider().getAttribute("aria-valuenow")).toBe("360");

    await act(async () => {
      pointer("pointerdown", 840);
      pointer("pointermove", 1200);
    });
    expect(width()).toBe("320px");
    await act(async () => pointer("pointermove", 550));
    expect(width()).toBe("520px");
    await act(async () => pointer("lostpointercapture", 550));
    await act(async () => pointer("pointermove", 840));
    expect(width()).toBe("520px");

    await setWindowWidth(850);
    expect(width()).toBe("350px");
    expect(divider().getAttribute("aria-valuemax")).toBe("350");
    await toggle();
    expect(width()).toBe("");
    await setWindowWidth(1200);
    await toggle();
    expect(width()).toBe("520px");
  } finally {
    await act(async () => root.unmount());
    await setWindowWidth(previousWindowWidth);
    viewport.remove();
  }
});

test("a song row's heart likes it without selecting it, and gives its place to the check while selecting", async () => {
  const { TrackList } = await import("../src/components/TrackList");
  const track = song("Liked from its row");
  const other = song("Selected with it");
  const toggle = mock(() => {});
  const viewport = document.createElement("div");
  document.body.append(viewport);
  const root = createRoot(viewport);
  const click = (selector: string, ctrlKey = false, row = 0) => act(async () => {
    viewport.querySelectorAll(selector)[row]!.dispatchEvent(new dom.MouseEvent("click", { ctrlKey, bubbles: true, cancelable: true }) as unknown as MouseEvent);
  });
  const render = (ids: string[]) => act(async () => root.render(
    <TrackList tracks={[track, other]} playlistOptions={{ playlists: [], createPlaylist: () => {}, addTrackToPlaylist: () => {}, likes: { ids: new Set(ids), toggle } } as unknown as PlaylistMenuOptions}
      playTrack={() => {}} playTracks={() => {}} playStandalone={() => {}} addToQueue={() => {}} playNext={() => {}} />,
  ));
  try {
    await render([]);
    await click(".trackLikeButton");
    expect(toggle.mock.calls).toEqual([[[track]]] as never);
    expect(viewport.querySelector("[data-selected]")).toBeNull();
    await render([track.globalId]);
    expect(viewport.querySelector(".trackLikeButton")!.getAttribute("aria-pressed")).toBe("true");
    await click(".trackName");
    await click(".trackName", true, 1);
    expect(viewport.querySelectorAll(".trackLikeButton")).toHaveLength(0);
    expect(viewport.querySelector(".selectionIndicator")!.getAttribute("src")).toBe("/select.svg");
    await act(async () => { viewport.querySelector(".trackName")!.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as MouseEvent); });
    const like = [...document.querySelectorAll<HTMLElement>(".menuItem")].find(item => item.textContent === "Like 1 Song")!;
    await act(async () => like.click());
    expect(toggle.mock.calls.at(-1)).toEqual([[track, other]] as never);
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("a song row plays on a double-click, and on a single click only from its play button", async () => {
  const { TrackList } = await import("../src/components/TrackList");
  const { NowPlayingProvider } = await import("../src/hooks/useNowPlaying");
  const track = song("Combined play button");
  const playTrack = mock(() => {});
  const togglePlayback = mock(() => {});
  const viewport = document.createElement("div");
  document.body.append(viewport);
  const root = createRoot(viewport);
  const mouse = (target: Element, type: string, detail: number) => act(async () => {
    target.dispatchEvent(new dom.MouseEvent(type, { detail, bubbles: true, cancelable: true }) as unknown as MouseEvent);
  });

  const render = (playing?: boolean) => act(async () => root.render(
      <NowPlayingProvider trackId={playing === undefined ? undefined : track.globalId} isPlaying={playing ?? false} togglePlayback={togglePlayback}>
        <TrackList tracks={[track]} showRank playTrack={playTrack} playTracks={() => {}} playStandalone={() => {}} addToQueue={() => {}} playNext={() => {}} />
      </NowPlayingProvider>,
  ));

  try {
    await render();
    const button = viewport.querySelector(".trackPlayButton")!;
    const title = viewport.querySelector(".trackName")!;
    await mouse(title, "click", 1);
    expect(playTrack).not.toHaveBeenCalled();
    await mouse(button, "click", 1);
    await mouse(button.querySelector("img")!, "click", 1);
    expect(playTrack.mock.calls).toEqual([[track.globalId], [track.globalId]]);
    await mouse(button, "dblclick", 2);
    expect(playTrack).toHaveBeenCalledTimes(2);
    await mouse(title, "dblclick", 2);
    expect(playTrack).toHaveBeenCalledTimes(3);

    await render(true);
    expect(button.getAttribute("aria-label")).toBe(`Pause ${track.name}`);
    expect(button.querySelector("img")?.getAttribute("src")).toBe("/pause.svg");
    await mouse(button, "click", 1);
    expect(togglePlayback).toHaveBeenCalledTimes(1);

    await render(false);
    expect(button.getAttribute("aria-label")).toBe(`Play ${track.name}`);
    expect(button.querySelector("img")?.getAttribute("src")).toBe("/play.svg");
    await mouse(button, "click", 1);
    expect(togglePlayback).toHaveBeenCalledTimes(2);
    expect(playTrack).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("songs select like files, and one menu acts on whatever is selected", async () => {
  const { TrackList } = await import("../src/components/TrackList");
  const tracks = ["One", "Two", "Three", "Four"].map(song);
  const played: string[] = [];
  const queued: string[] = [];
  const next: string[] = [];
  const viewport = document.createElement("div");
  viewport.className = "libraryView";
  document.body.append(viewport);
  const root = createRoot(viewport);
  const row = (index: number) => viewport.querySelector<HTMLElement>(`[data-track-id="${tracks[index].globalId}"]`)!;
  const mouse = (target: Element, type: string, init = {}) => act(async () => {
    target.dispatchEvent(new dom.MouseEvent(type, { detail: 1, bubbles: true, cancelable: true, ...init }) as unknown as MouseEvent);
  });
  const selected = () => tracks.filter((_, index) => row(index).dataset.selected === "true").map(track => track.name);
  const labels = () => [...viewport.querySelectorAll("#trackCollectionMenu button")].map(button => button.textContent?.trim());
  const choose = (label: string) => act(async () => {
    [...viewport.querySelectorAll<HTMLButtonElement>("#trackCollectionMenu button")].find(button => button.textContent?.trim() === label)!.click();
  });
  const escape = () => act(async () => {
    window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
  });
  const opened: unknown[] = [];
  const playedTogether: string[][] = [];
  try {
    await act(async () => root.render(<TrackList tracks={tracks} playTrack={id => played.push(id)} playTracks={songs => playedTogether.push(songs.map(song => song.name))} playStandalone={() => {}}
      addToQueue={ids => queued.push(...ids)} playNext={ids => next.push(...ids)} onOpenEntity={entity => opened.push(entity)} removeTracks={() => {}} />));

    // The title is part of the row: it selects and plays rather than opening the album.
    const title = row(1).querySelector(".trackTitleText")!;
    await mouse(title, "click");
    expect(selected()).toEqual(["Two"]);
    expect(row(1).dataset.selecting).toBeUndefined();
    await mouse(title, "dblclick", { detail: 2 });
    expect(played).toEqual([tracks[1].globalId]);
    expect(opened).toEqual([]);
    await mouse(row(3), "click");
    expect(selected()).toEqual(["Four"]);

    // The range grows and shrinks from where it started.
    await mouse(row(0), "click", { shiftKey: true });
    expect(selected()).toEqual(["One", "Two", "Three", "Four"]);
    await mouse(row(2), "click", { shiftKey: true });
    expect(selected()).toEqual(["Three", "Four"]);
    await mouse(row(0), "click", { ctrlKey: true });
    expect(selected()).toEqual(["One", "Three", "Four"]);
    await mouse(row(0).querySelector(".trackCollectionMenuTrigger")!, "click");
    expect(selected()).toEqual(["Three", "Four"]);

    // On the selection the menu is the selection's; Escape closes it and keeps the songs selected.
    await mouse(row(2), "contextmenu", { button: 2 });
    expect(labels()).toContain("Deselect All");
    await escape();
    expect(labels()).toEqual([]);
    expect(selected()).toEqual(["Three", "Four"]);
    await mouse(row(2), "contextmenu", { button: 2 });
    await choose("Play Next");
    expect(next).toEqual([tracks[2].globalId, tracks[3].globalId]);
    expect(selected()).toEqual([]);
    await mouse(row(3), "click");
    await mouse(row(1), "click", { ctrlKey: true });
    await mouse(row(1), "contextmenu", { button: 2 });
    await choose("Play");
    expect(playedTogether).toEqual([["Two", "Four"]]);
    expect(selected()).toEqual([]);

    // Anywhere else, a right-click selects that song alone and opens the menu its dots open.
    await mouse(row(2), "click");
    await mouse(row(3), "click", { ctrlKey: true });
    await mouse(row(0), "contextmenu", { button: 2 });
    expect(selected()).toEqual(["One"]);
    const fromRightClick = labels();
    expect(fromRightClick).toEqual(expect.arrayContaining(["Play Alone", "Play From Here", "Play Next", "Add to Queue", "Go to Album", "Credits"]));
    await escape();
    await mouse(row(0).querySelector(".trackCollectionMenuTrigger")!, "click");
    expect(labels()).toEqual(fromRightClick);
    await choose("Add to Queue");
    expect(queued).toEqual([tracks[0].globalId]);

    // Empty space and Escape both clear it.
    expect(selected()).toEqual(["One"]);
    await mouse(viewport, "click");
    expect(selected()).toEqual([]);
    await mouse(row(1), "click");
    await escape();
    expect(selected()).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("a queued song's menu replaces an open playlist menu, and both start songs in place", async () => {
  const { default: App } = await import("../src/App");
  const { AudioSettingsProvider } = await import("../src/hooks/AudioSettingsContext");
  const { defaultAudioSettings } = await import("../src/utils/audioSettings");
  const { loadPreferences, preferencesKey } = await import("../src/utils/preferences");
  const audio = { native: false, load: async () => defaultAudioSettings(), devices: async () => [], save: async () => {} };
  const tracks = [song("Playlist first"), song("Playlist second")];
  const [first, second] = tracks;
  const fixture = {
    // The setting this gesture model replaced is ignored where it was saved.
    [preferencesKey]: { version: 4, ui: { songContextMenu: true } },
    "ambra.device-view.v1": { version: 4, ui: { screen: "home" } },
    "ambra.playback.v1": { trackId: first.globalId, positionSeconds: 0 },
    "ambra.queue.v1": queueSnapshot([], queueSong(first, 0), [queueSong(second, 1)]),
    [PLAYLIST_STORAGE_KEY]: { version: 1, tracks, playlists: [
      { id: "menus", name: "Menu test playlist", trackIds: tracks.map(track => track.globalId) },
    ] },
  };
  const previous = Object.keys(fixture).map(key => [key, localStorage.getItem(key)] as const);
  for (const [key, value] of Object.entries(fixture)) localStorage.setItem(key, JSON.stringify(value));
  const viewport = document.createElement("div");
  viewport.className = "appViewport";
  document.body.append(viewport);
  const root = createRoot(viewport);
  const find = (selector: string, parent: ParentNode = viewport) => {
    const target = parent.querySelector<HTMLElement>(selector);
    expect(target, selector).not.toBeNull();
    return target!;
  };
  const click = (selector: string) => act(async () => find(selector).click());
  const mouse = (target: Element, type: string, detail: number, button = 0, clientX = 0, clientY = 0) => act(async () => {
    target.dispatchEvent(new dom.MouseEvent(type, { button, detail, clientX, clientY, bubbles: true, cancelable: true }) as unknown as MouseEvent);
  });
  const row = (track: Track) => find(`main .libraryItem[data-track-id="${track.globalId}"]`);
  const labels = () => [...document.querySelectorAll("#trackCollectionMenu button")].map(button => button.textContent?.trim());
  const selectAction = (label: string) => act(async () => {
    const action = [...viewport.querySelectorAll<HTMLButtonElement>("#trackCollectionMenu button")].find(button => button.textContent?.trim() === label);
    expect(action, label).toBeDefined();
    action!.click();
  });
  const playing = () => loadPreferences().playback.trackId;

  try {
    await act(async () => root.render(<AudioSettingsProvider api={audio}><App localOnly /></AudioSettingsProvider>));
    await click(".sidebarSettingsButton");
    const playlistStats = (provider: string) => `[aria-label="Include ${provider} playlists"]`;
    expect(loadPreferences().ui.libraryStatsPlaylists).toEqual({});
    await click(playlistStats("Qobuz"));
    await click(playlistStats("Spotify"));
    expect(loadPreferences().ui.libraryStatsPlaylists).toEqual({ qobuz: true, spotify: true });
    await click(playlistStats("Qobuz"));
    await click(playlistStats("TIDAL"));
    expect(loadPreferences().ui.libraryStatsPlaylists).toEqual({ qobuz: false, tidal: true, spotify: true });
    await click('.settingsSidebar [aria-label="Close settings"]');
    await click('[data-tooltip="Menu test playlist"].sidebarPlaylistName');

    // Right-clicking the sidebar playlist opens the menu its dots open, at the pointer.
    await mouse(find(".sidebarPlaylistRow:has([data-tooltip='Menu test playlist'])"), "contextmenu", 0, 2, 30, 50);
    expect(labels()).toContain("Edit Playlist");
    await act(async () => document.querySelector<HTMLElement>("#trackMenuBackdrop")!.click());

    await mouse(row(second), "contextmenu", 0, 2, 35, 40);
    expect([find("#trackCollectionMenu").style.left, find("#trackCollectionMenu").style.top]).toEqual(["35px", "40px"]);
    expect(playing()).toBe(first.globalId);
    await selectAction("Add to Playlist");
    expect(document.querySelector(".menuFlyout .playlistMenuList")).not.toBeNull();
    // Elsewhere, a right-click only closes the menu; the next opens it there.
    await mouse(row(first), "contextmenu", 0, 2, 310, 155);
    expect(labels()).toEqual([]);
    expect(document.querySelector(".menuFlyout")).toBeNull();
    await mouse(row(first), "contextmenu", 0, 2, 310, 155);
    expect(labels()).toContain("Play Alone");
    expect(row(first).dataset.menuOpen).toBe("true");
    await mouse(find(".sidebarSettingsButton"), "click", 1);
    expect(labels()).toEqual([]);
    expect(viewport.querySelector(".settingsView")).toBeNull();

    // Opened from the keyboard, the menu starts on its first action and returns to its button.
    const dots = find(".trackCollectionMenuTrigger", row(second));
    await act(async () => { dots.focus(); dots.click(); });
    expect(document.activeElement?.textContent).toBe("Play Alone");
    await act(async () => {
      document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }) as unknown as KeyboardEvent);
    });
    expect(labels()).toEqual([]);
    expect(document.activeElement === dots).toBe(true);

    await click("#queueBtn");
    const queued = () => find('#playbackSidebar .playbackSidebarRows .libraryItem:not([data-played]):not([aria-current])');
    await mouse(row(second), "contextmenu", 0, 2, 35, 40);
    const wheel = new dom.Event("wheel", { bubbles: true, cancelable: true });
    row(second).dispatchEvent(wheel as unknown as Event);
    expect(wheel.defaultPrevented).toBe(true);
    await mouse(queued(), "contextmenu", 0, 2);
    await mouse(queued(), "contextmenu", 0, 2);
    expect(viewport.querySelectorAll("#trackMenuBackdrop")).toHaveLength(1);
    expect(labels()).toEqual(expect.arrayContaining(["Play", "Move to Front", "Remove from Queue", "Add to Playlist", "Go to Album", "Credits"]));
    await click("#trackMenuBackdrop");
    await mouse(queued(), "dblclick", 2);
    expect(playing()).toBe(second.globalId);
    await mouse(row(first), "dblclick", 2);
    expect(playing()).toBe(first.globalId);
    const removed = queued();
    await mouse(removed, "contextmenu", 0, 2);
    await selectAction("Remove from Queue");
    // Out of the list, though it may still be fading away.
    expect(removed.closest(".playbackSidebarRows")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
    for (const [key, value] of previous) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
  }
});

test("empty collections offer a route into the library and local music settings", async () => {
  const { default: App } = await import("../src/App");
  const { AudioSettingsProvider } = await import("../src/hooks/AudioSettingsContext");
  const { defaultAudioSettings } = await import("../src/utils/audioSettings");
  const audio = { native: false, load: async () => defaultAudioSettings(), devices: async () => [], save: async () => {} };
  const viewport = document.createElement("div");
  document.body.append(viewport);
  const root = createRoot(viewport);
  const click = (button: HTMLButtonElement) => act(async () => button.click());
  const emptyAction = () => viewport.querySelector<HTMLButtonElement>(".collectionEmpty button")!;
  try {
    await act(async () => root.render(<AudioSettingsProvider api={audio}><App localOnly /></AudioSettingsProvider>));
    const downloaded = Array.from(viewport.querySelectorAll<HTMLButtonElement>(".sidebarLibrarySections button"))
      .find(button => button.textContent === "Downloads")!;
    await click(downloaded);
    expect(viewport.querySelector(".libraryPlayActions")).toBeNull();
    expect(emptyAction().textContent).toBe("Browse tracks");
    await click(emptyAction());
    expect(viewport.querySelector(".libraryTitle")?.textContent).toBe("Tracks");
    expect(emptyAction().textContent).toBe("Local music settings");
    await click(emptyAction());
    expect(viewport.querySelector("#settings-panel-local")?.hasAttribute("hidden")).toBe(false);
    expect(viewport.querySelector('[aria-label="Music sources"] #settings-tab-local')?.getAttribute("aria-current")).toBe("page");
    await click(viewport.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!);
    expect(viewport.querySelector(".libraryTitle")?.textContent).toBe("Tracks");
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("page history restores scroll positions and clears the page filter across visits", async () => {
  const { default: App } = await import("../src/App");
  const { AudioSettingsProvider } = await import("../src/hooks/AudioSettingsContext");
  const { defaultAudioSettings } = await import("../src/utils/audioSettings");
  const { loadPreferences } = await import("../src/utils/preferences");
  const audio = { native: false, load: async () => defaultAudioSettings(), devices: async () => [], save: async () => {} };
  const viewport = document.createElement("div");
  document.body.append(viewport);
  const root = createRoot(viewport);
  const click = (selector: string) => act(async () => {
    viewport.querySelector<HTMLButtonElement>(selector)!.click();
  });
  const moveHistory = (button: number) => act(async () => {
    window.dispatchEvent(new dom.MouseEvent("mouseup", { button, cancelable: true }) as unknown as MouseEvent);
  });
  const nextFrame = () => act(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  const filter = () => viewport.querySelector(".pageFilter");
  const libraryPage = () => viewport.querySelector<HTMLDivElement>(".libraryView")!;
  // As a browser does, a scroll position change is followed by a scroll event.
  const scrollPage = (top: number) => {
    libraryPage().scrollTop = top;
    libraryPage().dispatchEvent(new dom.Event("scroll") as unknown as Event);
  };
  scannedSongs = [song("Filter target")];
  try {
    await act(async () => root.render(<AudioSettingsProvider api={audio}><App localOnly /></AudioSettingsProvider>));
    await click(".sidebarHomeButton");
    await nextFrame();
    scrollPage(150);

    const openSection = (label: string) => act(async () => {
      Array.from(viewport.querySelectorAll<HTMLButtonElement>(".sidebarLibrarySections button"))
        .find(button => button.textContent === label)!.click();
    });
    await openSection("Albums");
    await openSection("Tracks");
    await nextFrame();
    expect(libraryPage().querySelector("h1")?.textContent).toContain("Tracks");
    scrollPage(60);
    await act(async () => {
      window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "/", code: "Slash", cancelable: true }) as unknown as KeyboardEvent);
    });
    expect(filter()).not.toBeNull();

    await moveHistory(3);
    expect(libraryPage().querySelector("h1")?.textContent).toBe("Albums");
    expect(filter()).toBeNull();
    await moveHistory(3);
    expect(libraryPage().classList.contains("homeView")).toBe(true);
    expect(libraryPage().scrollTop).toBe(150);
    await moveHistory(4);
    await moveHistory(4);
    expect(libraryPage().querySelector("h1")?.textContent).toContain("Tracks");
    expect(libraryPage().scrollTop).toBe(60);
    expect(filter()).toBeNull();

    await click(".sidebarSettingsButton");
    const place = (label: string) => act(async () => {
      [...viewport.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Quality indicator"] [role="radio"]')]
        .find(option => option.textContent === label)!.click();
    });
    const styles = () => ["Normal View", "Big Screen"].filter(player => viewport.querySelector(`[aria-label="Indicator in ${player}"]`));
    expect(styles()).toEqual([]);
    await place("Big Screen");
    expect(loadPreferences().ui.showAudioQuality).toBe("bigscreen");
    expect(styles()).toEqual(["Big Screen"]);
    await place("Both");
    expect(styles()).toEqual(["Normal View", "Big Screen"]);
    await place("Nowhere");
    await click('.pageHistoryControls [aria-label="Back"]');
    expect(libraryPage().querySelector("h1")?.textContent).toContain("Tracks");
    expect(libraryPage().scrollTop).toBe(60);
  } finally {
    scannedSongs = [];
    await act(async () => root.unmount());
    viewport.remove();
  }
});

test("shared playback follows the server's listening history as plays arrive", async () => {
  const { useListeningHistory } = await import("../src/hooks/useListeningHistory");
  const { setServerForTesting } = await import("../src/api/serverConnection");
  const { hydrateServerState, resetServerState } = await import("../src/utils/serverState");
  const key = "ambra.listening-history.v1";
  const saved = localStorage.getItem(key);
  const fromServer = { track: song("Shared play"), lastPlayedAt: 1 };
  let sendPatch!: (data: unknown) => void;
  const originalFetch = globalThis.fetch;
  setServerForTesting("http://shared:38147", null);
  globalThis.fetch = (async (url: URL | RequestInfo) => {
    if (String(url).includes("wait=")) return new Promise<Response>(resolve => {
      sendPatch = data => resolve(Response.json(data));
    });
    return Response.json({ revision: 1, values: { [key]: JSON.stringify({ version: 1, entries: [fromServer] }) } });
  }) as typeof fetch;

  function History() {
    const { entries } = useListeningHistory(true);
    return <div>{entries.map(entry => entry.track.name).join(", ")}</div>;
  }
  const viewport = document.createElement("div");
  const root = createRoot(viewport);
  try {
    await act(async () => root.render(<History />));
    await act(async () => hydrateServerState());
    expect(viewport.textContent).toBe("Shared play");
    await act(async () => {
      sendPatch({ revision: 2, changes: {}, patches: { [key]: { play: { track: song("New shared play"), lastPlayedAt: 2 } } } });
    });
    expect(viewport.textContent).toBe("New shared play, Shared play");
    expect(localStorage.getItem(key)).toBe(saved);
  } finally {
    await act(async () => root.unmount());
    resetServerState();
    globalThis.fetch = originalFetch;
  }
});
