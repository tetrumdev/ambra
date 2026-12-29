import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAppNavigation } from "../src/hooks/useAppNavigation";
import { usePageNavigation, type AppPage } from "../src/hooks/usePageNavigation";
import { SettingsSidebar } from "../src/components/SettingsSidebar";
import { AppChrome } from "../src/components/AppChrome";
import { useLyricsAvailability } from "../src/hooks/useLyricsAvailability";
import type { Track } from "../src/types/music";
import { defaultPreferences, loadPreferences, savePreferences, type AppPreferences } from "../src/utils/preferences";

const dom = new Window({ url: "http://localhost/" });
beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    Element: dom.Element, HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: dom.ResizeObserver,
  });
});
afterAll(() => { dom.happyDOM.abort(); });

test("Lyrics stays dimmed after selecting Album art for a song without lyrics", async () => {
  const track = {
    globalId: "qobuz:no-lyrics", provider: "qobuz", providerTrackId: "no-lyrics",
    playbackKind: "direct", audio: "", cover: "", nativeCover: null, name: "Instrumental", version: null,
    album: "Album", albumVersion: null, albumId: null, albumArtists: [], artist: "Artist", artists: [],
    trackNumber: null, discNumber: null, durationSeconds: 200, releaseDate: null, explicit: false,
    isrc: null, copyright: null, label: null, genres: [], upc: null, quality: null,
    maximumSamplingRateKHz: null, maximumBitDepth: null,
  } satisfies Track;
  function Harness() {
    const [screen, setScreen] = useState<"lyrics" | "bigscreen">("lyrics");
    const availability = useLyricsAvailability(track, screen === "lyrics");
    return <AppChrome currentScreen={screen} playerView="bigscreen" lyricsAvailability={availability} isFullscreen
      canGoBack={false} canGoForward={false} onNavigate={() => {}} onSelectPlayerView={setScreen} />;
  }

  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    status: "unavailable", instrumental: null, sync: "none", hasWordSync: false, plainLyrics: null,
    source: null, originalFormat: null, offsetMs: 0, language: null, singers: [], lines: [], failedProviders: [],
  })) as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(<Harness />));
    expect(button("Lyrics").dataset.unavailable).toBe("true");
    await act(async () => button("Album art").click());
    expect(button("Lyrics").dataset.unavailable).toBe("true");
    expect(button("Lyrics").dataset.tooltip).toBe("No lyrics for this song");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = fetchOriginal;
  }
});

test("Settings reopens to the last page after closing, navigating back, and relaunching", async () => {
  let navigation!: ReturnType<typeof useAppNavigation>;
  function Harness() {
    const [preferences, setPreferences] = useState(loadPreferences);
    const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
    navigation = useAppNavigation({
      preferences, setPreferences, selectedPlaylistId, setSelectedPlaylistId,
      currentTrackId: undefined, localOnly: true,
    });
    const { sessionPreferences } = navigation;
    useEffect(() => { savePreferences(sessionPreferences); }, [sessionPreferences]);
    return null;
  }

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => navigation.openLibrarySection("albums"));
    await act(async () => navigation.openSettings());
    expect(navigation.settingsTab).toBe("general");
    await act(async () => navigation.setSettingsTab("appearance"));

    await act(async () => navigation.closeCurrentScreen());
    expect(navigation.screen).toBe("library");
    await act(async () => navigation.openSettings());
    expect(navigation.settingsTab).toBe("appearance");

    await act(async () => navigation.closeCurrentScreen());
    await act(async () => { navigation.navigate("back"); });
    expect(navigation.screen).toBe("home");
    expect(loadPreferences().ui.navigation?.settingsTab).toBe("appearance");

    await act(async () => root.render(null));
    await act(async () => root.render(<Harness />));
    await act(async () => navigation.openSettings());
    expect(navigation.settingsTab).toBe("appearance");
  } finally {
    await act(async () => root.unmount());
  }
});

test("L toggles full-screen lyrics in the player and sidebar lyrics outside it", async () => {
  const trackId = "qobuz:track";
  let navigation!: ReturnType<typeof useAppNavigation>;
  function Harness() {
    const [preferences, setPreferences] = useState(defaultPreferences);
    const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
    navigation = useAppNavigation({
      preferences, setPreferences, selectedPlaylistId, setSelectedPlaylistId,
      currentTrackId: trackId, localOnly: false,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  const press = (code: string) => act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent("keydown", { code, cancelable: true }));
  });
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => navigation.openPlayer());
    expect(navigation.screen).toBe("bigscreen");

    await press("KeyL");
    expect(navigation.screen).toBe("lyrics");
    expect(navigation.lyricsOpenedFor).toBe(trackId);
    expect(navigation.sidebarView).toBeNull();

    await press("KeyQ");
    expect(navigation.sidebarView).toBe("queue");
    await press("KeyL");
    expect(navigation.screen).toBe("lyrics");
    expect(navigation.sidebarView).toBeNull();

    await press("KeyL");
    expect(navigation.screen).toBe("bigscreen");
    await act(async () => navigation.closeCurrentScreen());
    expect(navigation.screen).toBe("home");
    expect(navigation.sidebarView).toBeNull();

    await press("KeyL");
    expect(navigation.screen).toBe("home");
    expect(navigation.sidebarView).toBe("lyrics");
    await press("KeyL");
    expect(navigation.sidebarView).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

test("minimal Big Screen keeps the queue and lyrics shortcuts available", async () => {
  let navigation!: ReturnType<typeof useAppNavigation>;
  function Harness() {
    const [preferences, setPreferences] = useState(defaultPreferences);
    const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
    navigation = useAppNavigation({
      preferences, setPreferences, selectedPlaylistId, setSelectedPlaylistId,
      currentTrackId: "qobuz:track", localOnly: false,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  const press = (code: string, repeat = false) => act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent("keydown", { code, repeat, cancelable: true }));
  });
  try {
    await act(async () => root.render(<Harness />));
    await press("KeyH");
    expect(navigation.minimalPlayer).toBe(false);
    await act(async () => navigation.openPlayer());
    await press("KeyH");
    expect(navigation.minimalPlayer).toBe(true);
    await press("KeyH", true);
    expect(navigation.minimalPlayer).toBe(true);

    await press("KeyL");
    expect(navigation.screen).toBe("lyrics");
    dom.document.documentElement.dataset.bigscreenIdle = "true";
    await press("KeyQ");
    expect(navigation.sidebarView).toBe("queue");
    await press("KeyQ");
    expect(navigation.sidebarView).toBeNull();
    expect(navigation.screen).toBe("lyrics");
    expect(navigation.minimalPlayer).toBe(true);

    await press("KeyH");
    expect(navigation.minimalPlayer).toBe(false);
    // An open queue closes on the first press, also while the controls rest.
    dom.document.documentElement.removeAttribute("data-bigscreen-idle");
    await press("KeyQ");
    expect(navigation.sidebarView).toBe("queue");
    dom.document.documentElement.dataset.bigscreenIdle = "true";
    await press("KeyQ");
    expect(navigation.sidebarView).toBeNull();
    await press("KeyH");
    await act(async () => navigation.closeCurrentScreen());
    await act(async () => navigation.openPlayer());
    expect(navigation.minimalPlayer).toBe(false);
  } finally {
    dom.document.documentElement.removeAttribute("data-bigscreen-idle");
    await act(async () => root.unmount());
  }
});

for (const playerView of ["bigscreen", "lyrics"] as const) {
  test(`Escape exits the ${playerView} player view with the queue open`, async () => {
    let navigation!: ReturnType<typeof useAppNavigation>;
    function Harness() {
      const [preferences, setPreferences] = useState<AppPreferences>(() => ({
        ...defaultPreferences,
        ui: { ...defaultPreferences.ui, screen: "library", playerView },
      }));
      const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
      navigation = useAppNavigation({
        preferences, setPreferences, selectedPlaylistId, setSelectedPlaylistId,
        currentTrackId: "qobuz:track", localOnly: false,
      });
      return null;
    }

    const root = createRoot(document.createElement("div"));
    const escape = () => act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", code: "Escape", cancelable: true }));
    });
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => navigation.toggleQueue());
      await act(async () => navigation.openPlayer());
      await act(async () => navigation.toggleQueue());
      expect(navigation.screen).toBe(playerView);
      expect(navigation.sidebarView).toBe("queue");

      await escape();
      expect(navigation.screen).toBe("library");
      expect(navigation.sidebarView).toBe("queue");

      await escape();
      expect(navigation.screen).toBe("library");
      expect(navigation.sidebarView).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
}

const home: AppPage = {
  screen: "home", entity: null, playlistId: null, section: "tracks",
  settingsTab: "general", search: { query: "saved query", provider: "qobuz" },
};
const origins: AppPage[] = [
  home,
  { ...home, screen: "search" },
  { ...home, screen: "library", section: "albums" },
  { ...home, screen: "library", section: "artists" },
  { ...home, screen: "library", playlistId: "saved-playlist" },
  { ...home, screen: "library", entity: { kind: "album", album: {
    id: "qobuz:album", provider: "qobuz", title: "Saved album", artist: "Artist", imageUrl: null,
  } } },
  { ...home, screen: "library", entity: { kind: "artist", artist: {
    id: "qobuz:artist", provider: "qobuz", name: "Saved artist", imageUrl: null,
  } } },
];

for (const origin of origins) {
  const name = origin.entity?.kind ?? origin.playlistId ?? (origin.screen === "library" ? origin.section : origin.screen);
  test(`Settings Back restores ${name} and its context after changing tabs`, async () => {
    let current!: AppPage;
    let visit!: (page: AppPage) => void;
    let navigation!: ReturnType<typeof usePageNavigation>;
    function Harness() {
      const [page, setPage] = useState(origin);
      current = page;
      visit = setPage;
      navigation = usePageNavigation(page, setPage);
      return <>
        <AppChrome currentScreen={page.screen} playerView="bigscreen" lyricsAvailability="none" isFullscreen={false}
          canGoBack={navigation.backAvailable} canGoForward={navigation.forwardAvailable}
          onNavigate={direction => navigation[direction]()} onSelectPlayerView={() => {}} />
        {page.screen === "settings" ? <SettingsSidebar tab={page.settingsTab}
          onSelect={settingsTab => setPage(current => ({ ...current, settingsTab }))} /> : <div>{page.screen}</div>}
      </>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const arrow = (label: string) => container.querySelector<HTMLButtonElement>(`.pageHistoryControls button[aria-label="${label}"]`)!;
    const clickArrow = (label: string) => act(async () => { arrow(label).click(); });
    try {
      await act(async () => root.render(<Harness />));
      expect(arrow("Back").disabled).toBe(true);
      expect(arrow("Forward").disabled).toBe(true);
      await act(async () => visit({ ...origin, screen: "settings", entity: null, playlistId: null }));
      for (const tab of ["outputs", "services", "server"]) {
        await act(async () => container.querySelector<HTMLButtonElement>(`#settings-tab-${tab}`)!.click());
      }
      expect(current.screen).toBe("settings");
      expect(current.settingsTab).toBe("server");
      expect(arrow("Back").disabled).toBe(false);
      await clickArrow("Back");
      expect(current).toEqual(origin);
      expect(arrow("Back").disabled).toBe(true);
      expect(arrow("Forward").disabled).toBe(false);
      await clickArrow("Forward");
      expect(current.screen).toBe("settings");
      expect(current.settingsTab).toBe("server");
      expect(arrow("Forward").disabled).toBe(true);
      await clickArrow("Back");
      expect(current).toEqual(origin);
    } finally {
      await act(async () => root.unmount());
    }
  });
}
