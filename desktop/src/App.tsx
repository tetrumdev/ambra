import { coverDataUrl } from "./utils/coverImage";
import {
  removeLocalDownloads,
  removeServerDownloads,
  useDownloadedTracks,
  useDownloadPlace,
  useShownDownloads,
} from "./utils/offlineDownloads";
import { isDeviceTrack } from "./utils/nativeAudioSource";
import { DownloadDialog } from "./components/DownloadDialog";
import { FieldMenu } from "./components/FieldMenu";
import "./App.css";
import "./components/EntityView.css";
import type { EntityPage } from "./components/EntityView";
// Split views keep their styles in the main stylesheet, in the order they always cascaded in.
import "./components/AlbumArtwork.css";
import "./components/AppChrome.css";
import "./components/LibraryView.css";
import "./components/ProviderIcon.css";
import "./components/TrackMenus.css";
import "./components/TrackColumnHeader.css";
import "./components/ListeningStats.css";
import "./components/Credits.css";
import "./components/ArtistView.css";
import { entityKey, type BrowseEntity, type TrackReveal } from "./utils/browse";

//Components
import { LibraryView } from "./components/LibraryView";
import { HomeView, type RecommendationSource } from "./components/HomeView";
import { Sidebar } from "./components/Sidebar";
import { SidebarResize } from "./components/SidebarResize";
import "./components/PageFilterBar.css";
import "./components/PlaybackSidebar.css";
import "./components/Queue.css";
import { AppScrollbar } from "./components/AppScrollbar";
import { ScrollbarOverlay } from "./components/ScrollbarOverlay";
import { NavigationSwipe } from "./components/NavigationSwipe";
// Keep the stage's artwork rules in their original order relative to the playback bar.
import "./components/BigscreenArtwork.css";
import { NowPlayingBar } from "./components/NowPlayingBar";
import type { PlaybackOptions } from "./components/PlayerControls";
import { LyricsView } from "./components/LyricsView";
import { SearchBar } from "./components/SearchBar";
import { PlayerStage } from "./components/PlayerStage";
import "./components/SearchView.css";
import { AlbumArtwork } from "./components/AlbumArtwork";
import "./components/SettingsView.css";

import { useAudioPlayer } from "./hooks/useAudioPlayer";
import { useMusicLibrary } from "./hooks/useMusicLibrary";
import { useListeningHistory } from "./hooks/useListeningHistory";
import { useStartupSplashDone } from "./components/StartupSplash";
import { useAudioSettings } from "./hooks/AudioSettingsContext";
import { useStaleTrackRefresh } from "./hooks/useStaleTrackRefresh";
import { useTrackSearch } from "./hooks/useTrackSearch";
import { useQueue } from "./hooks/useQueue";
import { useQueueStep } from "./hooks/useQueueStep";
import { NowPlayingProvider } from "./hooks/useNowPlaying";
import { soloistPlaybackQualityLabel } from "./utils/audioQuality";
import { useClientConnection } from "./hooks/ClientConnectionContext";
import { isTauri } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  lazy,
  Suspense,
  type ComponentType,
} from "react";
import {
  getServerConnection,
  isFriend,
  subscribeServerConnection,
} from "./api/serverConnection";
import {
  getServerItem,
  serverStateStatus,
  setServerItem,
  subscribeServerState,
} from "./utils/serverState";
import { usePlaybackNotice } from "./hooks/useSustained";
import { useStableCallback } from "./hooks/useStableCallback";
import { useAppNavigation } from "./hooks/useAppNavigation";
import { usePageLayout } from "./hooks/usePageLayout";
import { usePlaybackActions } from "./hooks/usePlaybackActions";
import { useWindowFullscreen } from "./hooks/useWindowFullscreen";
import { useTitleBar } from "./hooks/useTitleBar";
import {
  loadPreferences,
  savePlayback,
  savePreferences,
  showsQuality,
  isPlayerScreen,
  type AppPreferences,
  type PlaylistGroup,
} from "./utils/preferences";
import {
  orderPlaylists,
  PLAYLIST_ORDER_KEY,
  sharedPlaylistOrder,
} from "./utils/playlistOrder";
import { providerCan } from "./utils/providers";
import type { QueueItem, GlobalTrackId, Playlist, Track } from "./types/music";
import {
  configuredSearchProviders,
  lastRecommendationMix,
  loadRecommendationMix,
  resolveTrackPlayback,
  thumbnailArtwork,
  type SearchProvider,
  type StreamingProvider,
} from "./api/server";
import { useRecommendationRequest } from "./hooks/useRecommendationRequest";
import {
  collectionQueueContext,
  libraryQueueContext,
} from "./utils/queueModel";
import { announceShortcut, setShortcutOverrides, type Undo } from "./utils/shortcuts";
import { ShortcutToast } from "./components/ShortcutToast";
import { HandoffToast, InviteToast } from "./components/HandoffToast";
import { FriendHome } from "./components/FriendHome";
import { outputOnThisComputer } from "./utils/playbackTarget";
import { MusicDropZone } from "./components/MusicDropZone";
import { PageFilterBar } from "./components/PageFilterBar";
import { PageElementFilter } from "./components/PageElementFilter";
import { UpdateNotice } from "./components/UpdateNotice";
import { useAutomaticUpdateChecks } from "./hooks/useAppUpdate";
import { PageFilterProvider } from "./hooks/usePageFilter";
import {
  TrackColumnsContext,
  type TrackColumnsStore,
} from "./hooks/useTrackColumns";
import {
  hideableTrackColumns,
  optionalColumnsTemplate,
  orderedOptionalColumns,
} from "./utils/trackColumnWidths";
import { cachePlaylistArtwork } from "./utils/playlistArtworkCache";
import { setReducedMotion } from "./utils/reducedMotion";
import { setExpressiveMotion } from "./utils/motion";
import { installSmoothCaret } from "./utils/smoothCaret";
import { setMaxAnimationFps } from "./utils/frameRate";
import { preloadArtwork, preloadUpcomingBigscreenArtwork } from "./utils/artworkImages";
import { preloadLyrics } from "./utils/lyricsCache";
import { prepareLyricSync } from "./utils/lyricsOffset";

import { playlistTracks } from "./utils/playlists";
import { groupPackagedTracks } from "./utils/playlistPackages";
import {
  sortCollectionTracks,
  type TrackSort,
} from "./utils/trackCollectionOrder";

import { usePlaylists } from "./hooks/usePlaylists";
import { LIKED_PLAYLIST_ID } from "./utils/playlistStorage";
import { PlaylistSuggestions } from "./components/PlaylistSuggestions";
import { usePlaylistImprovement } from "./hooks/usePlaylistImprovement";
import {
  isTrackAvailable,
  useServiceAvailability,
} from "./hooks/useServiceAvailability";
import "./components/UnavailableTracks.css";
import { coreCommand, coreView, subscribeCore, type LocalPlayback } from "./api/core";
import { useCorePlayer } from "./hooks/useCorePlayer";
import { useSettingsProfile } from "./hooks/useSettingsProfile";
import { useCoreQueue } from "./hooks/useCoreQueue";
import { useServicePlaylists } from "./hooks/useServicePlaylists";
import { TrackCreditsDialog } from "./components/TrackCreditsDialog";
import { TrackVersionsDialog } from "./components/TrackVersionsDialog";
import { CardMenuProvider } from "./components/CardMenu";

function announceRemoved(count: number, from: string, undo: Undo) {
  announceShortcut(`Removed ${count === 1 ? "1 song" : `${count} songs`} from ${from}`, undo);
}

function announcePlaylistAdd(saved: boolean, playlist: string, undo?: Undo) {
  if (saved) announceShortcut(`Added to “${playlist}”`, undo);
  return saved;
}

/** Longest the startup waits for the restored track's cover (typically ~150 ms from disk). */
const STARTUP_COVER_WAIT_MS = 400;
const preloads: (() => Promise<unknown>)[] = [];
/**
 * Views the home screen never shows load apart from it, so startup parses less. Once the app
 * is ready they load in the background; a loaded view then renders without suspending.
 */
function deferred<P extends object>(load: () => Promise<ComponentType<P>>) {
  let view: { default: ComponentType<P> } | undefined;
  const loading = () => load().then(component => (view = { default: component }));
  preloads.push(loading);
  // A settled thenable lets React's lazy resolve synchronously instead of showing a fallback.
  return lazy(() => (view ? { then: (resolve: (loaded: typeof view) => void) => resolve(view) } : loading()) as Promise<{ default: ComponentType<P> }>);
}
const EntityView = deferred(() => import("./components/EntityView").then(m => m.EntityView));
const SearchView = deferred(() => import("./components/SearchView").then(m => m.SearchView));
const PlaylistView = deferred(() => import("./components/PlaylistView").then(m => m.PlaylistView));
const SettingsView = deferred(() => import("./components/SettingsView").then(m => m.SettingsView));
const SettingsSidebar = deferred(() => import("./components/SettingsSidebar").then(m => m.SettingsSidebar));
const BigscreenQueue = deferred(() => import("./components/Queue").then(m => m.BigscreenQueue));
const PlaybackSidebar = deferred(() => import("./components/PlaybackSidebar").then(m => m.PlaybackSidebar));

/** How long after opening the startup logo waits for the server (since the page loaded). */
const LAUNCH_CONNECT_MS = 2_500;

function App({
  localOnly,
  sharedPlayback = false,
  awaitingSharedPlayback = false,
  onPlaybackRelease,
  onPlaybackHandOver,
}: {
  localOnly: boolean;
  sharedPlayback?: boolean;
  /** Still connecting to the server this app plays through; local playback isn't in use yet. */
  awaitingSharedPlayback?: boolean;
  onPlaybackRelease?: (release: () => Promise<void>) => void;
  /** Root asks, as the server comes back, what this computer is playing by itself (null if nothing), for the server to take on. */
  onPlaybackHandOver?: (take: () => LocalPlayback | null) => void;
}) {
  // Listening along with someone else's server: its library, playlists and settings stay theirs.
  const [friend] = useState(() => sharedPlayback && isFriend());
  const noLibrary = localOnly || friend;
  // Rerenders when a service connects or drops, so what the pages offer stays current.
  const services = useServiceAvailability();
  const [preferences, setPreferences] = useState(loadPreferences);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = preferences.ui.theme;
  }, [preferences.ui.theme]);
  const [recommendationSource, setRecommendationSource] =
    useState<RecommendationSource>(() => {
      const entity = preferences.ui.navigation?.entity;
      if (
        entity?.kind === "album" &&
        entity.fromRecommendations &&
        entity.album.provider !== "local"
      )
        return entity.album.provider;
      return entity?.kind === "mix" ? entity.mix.provider : "ambra";
    });
  useSettingsProfile(setPreferences);
  // Applied while rendering, before any child's effects read it.
  setReducedMotion(preferences.ui.reduceMotion);
  const expressive =
    !preferences.ui.simplifiedAnimations && !preferences.ui.reduceMotion;
  setExpressiveMotion(expressive);
  useEffect(() => {
    if (expressive) return installSmoothCaret();
  }, [expressive]);
  setMaxAnimationFps(preferences.ui.maxAnimationFps);
  const playlistStore = usePlaylists();
  useEffect(() => { if (playlistStore.error) announceShortcut(playlistStore.error); }, [playlistStore.error]);
  const listeningHistory = useListeningHistory(sharedPlayback);
  useAutomaticUpdateChecks();
  const browseCache = useRef(new Map<string, EntityPage>());
  const [browseTracks, setBrowseTracks] = useState<Track[]>([]);
  const rememberTracks = useCallback(
    (tracks: Track[]) =>
      setBrowseTracks((current) => {
        const known = new Map(current.map((track) => [track.globalId, track]));
        // Keep the same array when nothing changed so App and its memos don't rerun.
        if (tracks.every((track) => known.get(track.globalId) === track))
          return current;
        for (const track of tracks) known.set(track.globalId, track);
        return [...known.values()];
      }),
    [],
  );
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(
    () =>
      preferences.ui.navigation?.playlistId?.replace(
        /^ambra-server-playlist:[^:]+:/,
        "",
      ) ?? null,
  );
  const playlistImprovement = usePlaylistImprovement(
    playlistStore.playlists,
    playlistStore.tracks,
    playlistStore.replaceTracks,
    !noLibrary,
  );
  // Finding playlists by the songs in them needs every playlist's songs, from the first search on.
  const [sidebarSearched, setSidebarSearched] = useState(false);
  const servicePlaylistStore = useServicePlaylists(
    selectedPlaylistId,
    !noLibrary,
    preferences.ui.screen === "home" || sidebarSearched,
    preferences.ui.libraryStatsPlaylists,
    preferences.ui.librarySidebarStyle === "spotify"
      ? preferences.ui.servicePlaylistVisibility
      : undefined,
  );
  const savedPlaylistOrder = useSyncExternalStore(subscribeServerState, () =>
    getServerItem(PLAYLIST_ORDER_KEY),
  );
  const playlistOrder = useMemo(
    () => sharedPlaylistOrder(savedPlaylistOrder, preferences.ui.playlistOrder),
    [savedPlaylistOrder, preferences.ui.playlistOrder],
  );
  const playlistOrderReady = useSyncExternalStore(
    subscribeServerState,
    () => serverStateStatus().ready,
  );
  // A server without an order yet takes the first device's, so the others match it from then on.
  useEffect(() => {
    if (
      !playlistOrderReady ||
      savedPlaylistOrder !== null ||
      !Object.values(preferences.ui.playlistOrder).some((ids) => ids?.length)
    )
      return;
    try {
      setServerItem(
        PLAYLIST_ORDER_KEY,
        JSON.stringify(preferences.ui.playlistOrder),
      );
    } catch (error) {
      console.warn("Could not share playlist order:", error);
    }
  }, [playlistOrderReady, savedPlaylistOrder, preferences.ui.playlistOrder]);
  // Every list of playlists follows the order dragged in the sidebar.
  const ambraPlaylists = useMemo(
    () => orderPlaylists(playlistStore.playlists, playlistOrder.ambra ?? []),
    [playlistStore.playlists, playlistOrder.ambra],
  );
  const serviceGroups = useMemo(
    () =>
      servicePlaylistStore.groups.map((group) => ({
        ...group,
        playlists: orderPlaylists(
          group.playlists,
          playlistOrder[group.provider] ?? [],
        ),
      })),
    [servicePlaylistStore.groups, playlistOrder],
  );
  const playlists = useMemo(
    () => [
      ...ambraPlaylists,
      ...orderPlaylists(servicePlaylistStore.playlists, [
        ...new Set(
          servicePlaylistStore.groups.flatMap(
            ({ provider }) => playlistOrder[provider] ?? [],
          ),
        ),
      ]),
    ],
    [
      ambraPlaylists,
      servicePlaylistStore.groups,
      servicePlaylistStore.playlists,
      playlistOrder,
    ],
  );
  const visiblePlaylists = useMemo(
    () =>
      playlists.filter(
        (playlist) =>
          !playlist.provider ||
          preferences.ui.servicePlaylistVisibility[playlist.provider] !==
            false,
      ),
    [playlists, preferences.ui.servicePlaylistVisibility],
  );
  const [collectionSorts, setCollectionSorts] = useState<
    Record<string, TrackSort>
  >({});
  const searchQuery = preferences.search.query;
  const [searchProviders, setSearchProviders] = useState<StreamingProvider[]>(
    [],
  );
  const searchProvidersRequest = useRef(0);
  const searchProvider: SearchProvider =
    preferences.search.provider !== "all" &&
    searchProviders.includes(preferences.search.provider)
      ? preferences.search.provider
      : "all";
  const refreshSearchProviders = useCallback(() => {
    if (localOnly) return;
    const request = ++searchProvidersRequest.current;
    void configuredSearchProviders(undefined, true)
      .then((providers) => {
        if (request !== searchProvidersRequest.current) return;
        setSearchProviders(providers);
        setPreferences((current) =>
          current.search.provider !== "all" &&
          !providers.includes(current.search.provider)
            ? { ...current, search: { ...current.search, provider: "all" } }
            : current,
        );
      })
      .catch(() => {
        if (request === searchProvidersRequest.current) setSearchProviders([]);
      });
  }, [localOnly]);
  useEffect(() => {
    if (localOnly) return;
    refreshSearchProviders();
    return () => {
      searchProvidersRequest.current++;
    };
  }, [refreshSearchProviders, localOnly, services]);
  const library = useMusicLibrary(noLibrary, sharedPlayback);
  const search = useTrackSearch(localOnly ? "" : searchQuery, searchProvider);
  const downloadedTracks = useDownloadedTracks();
  const shownDownloads = useShownDownloads().tracks;
  const downloadPlace = useDownloadPlace();
  const availableTracks = useMemo(() => {
    const tracksById = new Map<string, Track>();
    for (const tracks of [
      downloadedTracks,
      listeningHistory.tracks,
      browseTracks,
      playlistStore.tracks,
      servicePlaylistStore.tracks,
      library.catalogTracks,
      search.knownTracks,
    ]) {
      for (const track of tracks) tracksById.set(track.globalId, track);
    }
    const tracks = [...tracksById.values()];
    return sharedPlayback
      ? tracks.filter((track) => !isDeviceTrack(track))
      : tracks;
  }, [
    sharedPlayback,
    downloadedTracks,
    listeningHistory.tracks,
    browseTracks,
    playlistStore.tracks,
    servicePlaylistStore.tracks,
    library.catalogTracks,
    search.knownTracks,
  ]);
  // Root restores the playback mode and remounts when its queue authority changes.
  const [usingCore] = useState(sharedPlayback);
  // Opened, the logo waits up to this long for the server. Not there by then, this computer opens
  // on its own last song, which plays here (downloads and local music) until the server answers.
  const [launchWaited, setLaunchWaited] = useState(() => performance.now() >= LAUNCH_CONNECT_MS);
  useEffect(() => {
    if (launchWaited) return;
    const timer = setTimeout(() => setLaunchWaited(true), LAUNCH_CONNECT_MS - performance.now());
    return () => clearTimeout(timer);
  }, [launchWaited]);
  /* eslint-disable react-hooks/rules-of-hooks -- `usingCore` never changes while mounted. */
  const queue = usingCore
    ? useCoreQueue(availableTracks)
    : useQueue(
        availableTracks,
        preferences.playback.trackId,
        // This computer's own queue was last saved when it last played locally, so it stays put
        // while the server it plays through is connecting: it would show a song long since played.
        !library.isRestoring && (!awaitingSharedPlayback || launchWaited),
      );
  const playbackTracks = useMemo(() => {
    if (usingCore) return availableTracks;
    let tracks = availableTracks;
    if (queue.historyEntries.length || queue.entries.length) {
      const tracksById = new Map<string, Track>();
      for (const track of availableTracks)
        tracksById.set(track.globalId, track);
      for (const entries of [queue.historyEntries, queue.entries]) {
        for (const { track } of entries) tracksById.set(track.globalId, track);
      }
      tracks = [...tracksById.values()];
    }
    return localOnly ? tracks.filter(isDeviceTrack) : tracks;
  }, [
    availableTracks,
    queue.entries,
    queue.historyEntries,
    localOnly,
    usingCore,
  ]);
  const spotify = useSyncExternalStore(subscribeCore, () => usingCore ? coreView()?.spotifyConnect : undefined);
  const sharedRepeat = useSyncExternalStore(subscribeCore, () => usingCore ? coreView()?.repeatTrack : undefined);
  const [localRepeat, setLocalRepeat] = useState(false);
  const [repeatError, setRepeatError] = useState<string>();
  const queueStep = useQueueStep(queue);
  // Which way the queue last moved, so the player cover slides in from that side.
  const skipDirectionRef = useRef({ direction: 1, at: 0 });
  const markSkipDirection = useCallback((direction: "next" | "previous") => {
    skipDirectionRef.current = {
      direction: direction === "next" ? 1 : -1,
      at: performance.now(),
    };
  }, []);
  const skipDirection = useCallback(
    () =>
      performance.now() - skipDirectionRef.current.at < 3000
        ? skipDirectionRef.current.direction
        : 1,
    [],
  );
  const player = usingCore
    ? useCorePlayer(queue, markSkipDirection)
    : useAudioPlayer(
        playbackTracks,
        preferences.playback,
        {
          next: () => {
            markSkipDirection("next");
            return queue.next()?.track;
          },
          completeCurrent: () => {
            markSkipDirection("next");
            return queue.completeCurrent()?.track;
          },
          repeatTrack: localRepeat,
          previous: () => {
            markSkipDirection("previous");
            return queue.previous()?.track;
          },
          peekNext: () => queue.peekNext()?.track,
          nextTrack: queue.upcomingEntries[0]?.track,
        },
        listeningHistory.recordPlay,
        !awaitingSharedPlayback,
      );
  /* eslint-enable react-hooks/rules-of-hooks */
  // Errors raised while the app is just opening (the server or output device not ready yet)
  // are never shown; one raised again once playback has recovered is.
  const { starting } = useClientConnection();
  const [startupError, setStartupError] = useState<string | null>(null);
  useEffect(() => {
    if (starting || !player.playbackError) setStartupError(player.playbackError);
  }, [starting, player.playbackError]);
  const playbackError = usePlaybackNotice(starting || player.playbackError === startupError ? null : player.playbackError, player.isPlaying, player.clock);
  const repeatTrack = usingCore ? sharedRepeat : localRepeat;
  const toggleRepeatTrack = () => {
    if (!usingCore) {
      setLocalRepeat(current => !current);
      return;
    }
    setRepeatError(undefined);
    void coreCommand("repeatTrack", { enabled: !repeatTrack }).catch(error => {
      if (!(error instanceof DOMException && error.name === "AbortError")) setRepeatError(String(error));
    });
  };
  const playbackOptions: PlaybackOptions = {
    shuffle: {
      pressed: queue.shuffleActive,
      onPress: queue.shuffleActive || queue.upcomingEntries.length > 1 ? queue.toggleShuffle : undefined,
    },
    repeat: {
      mode: repeatTrack ? "track" : "off",
      onPress: friend || repeatTrack === undefined ? undefined : toggleRepeatTrack,
    },
  };
  useStaleTrackRefresh(
    playlistStore.tracks,
    library.isServerReachable,
    playlistStore.updateTrack,
  );

  useEffect(() => {
    const controller = new AbortController();
    void cachePlaylistArtwork(playlistStore.tracks, controller.signal);
    return () => controller.abort();
  }, [playlistStore.tracks]);

  useEffect(() => {
    void preloadUpcomingBigscreenArtwork(queue.upcomingEntries);
  }, [queue.upcomingEntries]);

  useEffect(() => {
    if (localOnly) return;
    const tracks = queue.upcomingEntries
      .slice(0, 2)
      .map((entry) => entry.track);
    if (player.currentTrack) tracks.unshift(player.currentTrack);
    const controller = new AbortController();
    void preloadLyrics(tracks, controller.signal);
    if (preferences.ui.autoSyncLyrics && isTauri() && !friend)
      void prepareLyricSync(tracks, controller.signal);
    return () => controller.abort();
  }, [
    player.currentTrack,
    queue.upcomingEntries,
    localOnly,
    preferences.ui.autoSyncLyrics,
  ]);

  useEffect(() => {
    if (noLibrary || library.isServerReachable || library.isLoading) return;

    const retryStreamingMusic = () => {
      void library.refreshStreamingMusic().catch(() => {});
    };
    window.addEventListener("online", retryStreamingMusic);
    const handleVisibility = () => {
      if (!document.hidden) retryStreamingMusic();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("online", retryStreamingMusic);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [
    noLibrary,
    library.isLoading,
    library.isServerReachable,
    library.refreshStreamingMusic,
  ]);
  // Every shortcut handler reads the listener's own bindings from here.
  setShortcutOverrides(preferences.ui.shortcuts ?? {});
  const isFullscreen = useWindowFullscreen(
    isPlayerScreen(preferences.ui.screen),
    player.isPlaying,
  );
  useTitleBar(!isPlayerScreen(preferences.ui.screen), preferences.ui.theme === "light");
  const audioSettings = useAudioSettings();
  // The app opens on the restored player with its cover drawn, not on "Nothing Playing" or a placeholder.
  const playerRestored = queue.isRestored || awaitingSharedPlayback;
  const restoredCover = playerRestored && player.currentTrack ? thumbnailArtwork(player.currentTrack) : null;
  const [coverSettled, setCoverSettled] = useState(false);
  useEffect(() => {
    if (coverSettled || !playerRestored) return;
    let waiting = true;
    const settle = () => {
      if (waiting) setCoverSettled(true);
      waiting = false;
    };
    if (!restoredCover) return settle();
    // A slow or missing cover only waits this long; the bar's own artwork then takes over.
    const timer = setTimeout(settle, STARTUP_COVER_WAIT_MS);
    void preloadArtwork(restoredCover, false, { fetchPriority: "high" }).catch(() => {}).finally(settle);
    return () => {
      waiting = false;
      clearTimeout(timer);
    };
  }, [coverSettled, playerRestored, restoredCover]);
  const startupReady = !library.isRestoring && !audioSettings?.loading && isFullscreen !== null && (!awaitingSharedPlayback || launchWaited) && coverSettled;
  useStartupSplashDone(startupReady);
  useEffect(() => {
    if (!startupReady) return;
    // WebKit has no requestIdleCallback; a task after the ready render serves the same purpose.
    const timer = setTimeout(() => { for (const preload of preloads.splice(0)) void preload().catch(() => {}); });
    return () => clearTimeout(timer);
  }, [startupReady]);
  const {
    screen,
    isPlayerView,
    isSettingsView,
    isHomeView: homeOpen,
    isSearchView,
    browseEntity,
    librarySection,
    settingsTab,
    setSettingsTab,
    sidebarView,
    setPlaybackSidebarView,
    closePlaybackSidebar,
    sidebarWidth,
    setSidebarWidth,
    librarySidebarWidth,
    setLibrarySidebarWidth,
    sessionPreferences,
    canNavigate,
    navigate,
    canGoBack,
    canGoForward,
    closeCurrentScreen,
    selectPlayerView,
    lyricsOpenedFor,
    openEntity: openBrowseEntity,
    openHome,
    openLibrarySection,
    selectPlaylist,
    openSettings,
    toggleQueue,
    openQueue,
    openPlayer,
    playerOpenedByKeyRef,
    hasSearchPage,
    searchSummon,
    searchFocus,
    changeSearchQuery,
    confirmSearch,
    dismissSearch,
  } = useAppNavigation({
    preferences,
    setPreferences,
    selectedPlaylistId,
    setSelectedPlaylistId,
    currentTrackId: player.currentTrack?.globalId,
    localOnly,
  });
  // A friend has no library pages here, so home stands in for them.
  const isHomeView = homeOpen || (friend && !isSettingsView && !isSearchView && !browseEntity && !selectedPlaylistId);
  const latestSessionRef = useRef({
    preferences: sessionPreferences,
    player,
    usingCore,
    queue,
    audioSettings,
  });
  latestSessionRef.current = {
    preferences: sessionPreferences,
    player,
    usingCore,
    queue,
    audioSettings,
  };
  useEffect(() => {
    onPlaybackRelease?.(() => latestSessionRef.current.player.release());
  }, [onPlaybackRelease]);
  useEffect(() => {
    onPlaybackHandOver?.(() => {
      const { player, usingCore, queue, audioSettings } = latestSessionRef.current;
      const output = outputOnThisComputer(audioSettings?.settings);
      if (usingCore || !player.isPlaying || !queue.currentEntry || !output) return null;
      return {
        queue: { history: queue.historyEntries, current: queue.currentEntry, upcoming: queue.upcomingEntries, shuffleActive: queue.shuffleActive },
        output,
        positionSeconds: player.clock.get(),
      };
    });
  }, [onPlaybackHandOver]);
  function createPlaylist(name: string) {
    return playlistStore.create(name);
  }

  // The queue can restore songs that aren't in the library, history, or loaded search results.
  const findPlaylistTrack = (trackId: string) =>
    availableTracks.find((track) => track.globalId === trackId) ??
    queue.entries.find(({ track }) => track.globalId === trackId)?.track;
  const addTrackToPlaylist = useStableCallback(
    async (playlistId: string, trackId: string) => {
      const track = findPlaylistTrack(trackId);
      if (!track || !isTrackAvailable(track)) return false;
      if (playlists.find((playlist) => playlist.id === playlistId)?.provider)
        return servicePlaylistStore.addTrack(playlistId, track);
      return playlistStore.addTrack(
        playlistId,
        await resolveTrackPlayback(track, AbortSignal.timeout(8000)),
      );
    },
  );
  const createPlaylistWithTrack = useStableCallback(
    async (name: string, trackId: string) => {
      const track = findPlaylistTrack(trackId);
      if (!track || !isTrackAvailable(track)) return false;
      return playlistStore.create(
        name,
        await resolveTrackPlayback(track, AbortSignal.timeout(8000)),
      );
    },
  );
  // A whole album or other collection, in order; songs already in the playlist are skipped.
  const addTracksToPlaylist = useStableCallback(
    async (playlistId: string, tracks: Track[]) => {
      const playlist = playlists.find((playlist) => playlist.id === playlistId);
      const existing = new Set(playlist?.trackIds);
      const pending = tracks.filter(
        (track) => isTrackAvailable(track) && !existing.has(track.globalId),
      );
      if (!playlist || !pending.length) return false;
      if (playlist.provider) {
        return servicePlaylistStore.addTracks(playlistId, pending);
      }
      const resolved = await Promise.all(
        pending.map((track) =>
          resolveTrackPlayback(track, AbortSignal.timeout(8000)),
        ),
      );
      return resolved.every((track) =>
        playlistStore.addTrack(playlistId, track),
      );
    },
  );
  const createPlaylistWithTracks = useStableCallback(
    async (name: string, tracks: Track[]) => {
      const pending = tracks.filter((track) => isTrackAvailable(track));
      if (!pending.length) return false;
      const resolved = await Promise.all(
        pending.map((track) =>
          resolveTrackPlayback(track, AbortSignal.timeout(8000)),
        ),
      );
      return playlistStore.duplicate(name, resolved);
    },
  );
  // Asked before adding, as only the songs that weren't there yet are taken back out. A service's
  // playlist that hasn't loaded can't tell which those are, so adding to it has no undo.
  const playlistAddUndo = useStableCallback(
    (id: string, trackIds: string[]): Undo | undefined => {
      const playlist = playlists.find((playlist) => playlist.id === id);
      if (!playlist || (playlist.provider && !servicePlaylistStore.contents[id]))
        return undefined;
      const added = trackIds.filter((trackId) => !playlist.trackIds.includes(trackId));
      if (!added.length) return undefined;
      return () =>
        playlist.provider
          ? servicePlaylistStore.undoAdd(id, added)
          : playlistStore.removeTracks(id, added);
    },
  );
  const undoPlaylistCreate = useStableCallback((id: string) => deletePlaylist(id));
  const togglePickerGroup = useCallback(
    (group: PlaylistGroup, expanded: boolean) =>
      setPreferences((current) =>
        current.ui.playlistPickerGroups[group] === expanded
          ? current
          : {
              ...current,
              ui: {
                ...current.ui,
                playlistPickerGroups: {
                  ...current.ui.playlistPickerGroups,
                  [group]: expanded,
                },
              },
            },
      ),
    [],
  );
  const likedIds = useMemo(
    () => new Set(playlistStore.playlists.find((playlist) => playlist.id === LIKED_PLAYLIST_ID)?.trackIds),
    [playlistStore.playlists],
  );
  const toggleLiked = useStableCallback((tracks: Track[]) => {
    const unliked = tracks.filter((track) => !likedIds.has(track.globalId));
    const like = unliked.length > 0;
    const changed = like ? unliked : tracks;
    const songs = changed.length > 1 ? ` ${changed.length} songs` : "";
    if (playlistStore.setLiked(changed, like))
      announceShortcut(`${like ? "Added" : "Removed"}${songs} ${like ? "to" : "from"} Liked Songs`, () => playlistStore.setLiked(changed, !like));
  });
  // Stable so playback-clock renders don't invalidate memoized track views.
  const playlistName = useStableCallback((id: string) =>
    playlists.find((playlist) => playlist.id === id)?.name ?? "playlist",
  );
  const playlistOptions = useMemo(
    () => ({
      // Services whose playlists are hidden in Settings stay out of the picker too.
      playlists: visiblePlaylists.filter(
        (playlist) => playlist.editable !== false,
      ),
      onAdd: async (id: string, trackId: string) => {
        const undo = playlistAddUndo(id, [trackId]);
        return announcePlaylistAdd(await addTrackToPlaylist(id, trackId), playlistName(id), undo);
      },
      onCreate: async (name: string, trackId: string) => {
        const id = await createPlaylistWithTrack(name, trackId);
        return announcePlaylistAdd(Boolean(id), name, () => id && undoPlaylistCreate(id));
      },
      onAddTracks: async (id: string, tracks: Track[]) => {
        const undo = playlistAddUndo(id, tracks.map((track) => track.globalId));
        return announcePlaylistAdd(await addTracksToPlaylist(id, tracks), playlistName(id), undo);
      },
      onCreateWithTracks: async (name: string, tracks: Track[]) => {
        const id = await createPlaylistWithTracks(name, tracks);
        return announcePlaylistAdd(Boolean(id), name, () => id && undoPlaylistCreate(id));
      },
      groups: preferences.ui.playlistPickerGroups,
      onToggleGroup: togglePickerGroup,
      likes: { ids: likedIds, toggle: toggleLiked },
    }),
    [
      visiblePlaylists,
      addTrackToPlaylist,
      createPlaylistWithTrack,
      addTracksToPlaylist,
      createPlaylistWithTracks,
      playlistAddUndo,
      undoPlaylistCreate,
      playlistName,
      preferences.ui.playlistPickerGroups,
      togglePickerGroup,
      likedIds,
      toggleLiked,
    ],
  );

  const mix = browseEntity?.kind === "mix" ? browseEntity.mix : null;
  const mixConnected =
    mix && (mix.provider === "ambra" || services?.[mix.provider]);
  const loadMix = useMemo(() => {
    if (!mix || mixConnected !== true) return null;
    return (signal: AbortSignal) =>
      loadRecommendationMix(mix.provider, mix.id, signal);
  }, [mix, mixConnected]);
  const {
    value: mixTracks,
    error: mixError,
    retry: retryMix,
  } = useRecommendationRequest(loadMix, undefined, () => mix ? lastRecommendationMix(mix.provider, mix.id) : undefined);
  useEffect(() => {
    if (mixTracks?.length) rememberTracks(mixTracks);
  }, [mixTracks, rememberTracks]);
  const mixPlaylist = useMemo<Playlist | null>(
    () =>
      mix && {
        id: `recommendation:${mix.provider}:${mix.id}`,
        name: mix.title,
        provider: mix.provider === "ambra" ? undefined : mix.provider,
        editable: false,
        trackIds: mixTracks?.map((track) => track.globalId) ?? [],
      },
    [mix, mixTracks],
  );
  const selectedPlaylist =
    mixPlaylist ??
    playlists.find((playlist) => {
      return playlist.id === selectedPlaylistId;
    });
  // The app often opens before the server answers, so a saved playlist can't be found yet. Its
  // page waits for it instead of dropping back to the library, until its source has answered.
  const serverConnectionInfo = useSyncExternalStore(
    subscribeServerConnection,
    getServerConnection,
  );
  const serverState = useSyncExternalStore(
    subscribeServerState,
    serverStateStatus,
  );
  const selectedPlaylistProvider =
    selectedPlaylistId?.match(/^service:([^:]+):/)?.[1];
  const selectedPlaylistGone = selectedPlaylistProvider
    ? servicePlaylistStore.groups.some(
        (group) => group.provider === selectedPlaylistProvider,
      )
    : !serverConnectionInfo?.server || friend || (!localOnly && serverState.ready);
  const playlistPending =
    selectedPlaylistId !== null && !selectedPlaylist && !selectedPlaylistGone;
  const servicePlaylistError =
    servicePlaylistStore.error ??
    (selectedPlaylist
      ? servicePlaylistStore.errors[selectedPlaylist.id]
      : null);
  const [playlistErrorDismissed, setPlaylistErrorDismissed] = useState(false);
  useEffect(() => setPlaylistErrorDismissed(false), [servicePlaylistError]);
  const browseContextKey = browseEntity ? entityKey(browseEntity) : null;
  const viewKey = isSettingsView
    ? "settings"
    : browseContextKey
      ? `entity:${browseContextKey}`
      : isSearchView
        ? "search"
        : isHomeView
          ? "home"
          : selectedPlaylist || playlistPending
            ? `playlist:${selectedPlaylistId}`
            : `library:${librarySection}`;
  const { mainRef, activeScrollElement, registerScrollElement, openPageFilter, pageFilter, queueFilter } =
    usePageLayout(viewKey, isPlayerView, openQueue, sidebarView === "queue", isSettingsView ? `settings:${settingsTab}` : viewKey);
  // A song the sidebar's search found in a playlist or library page, shown in its place there until the page is left.
  const [foundSong, setFoundSong] = useState<{ view: string; reveal: TrackReveal } | null>(null);
  useEffect(() => setFoundSong((current) => (current?.view === viewKey ? current : null)), [viewKey]);
  const showSongIn = (view: string, songId?: GlobalTrackId) => {
    if (songId) pageFilter?.onClose();
    setFoundSong(songId ? { view, reveal: { trackId: songId } } : null);
  };
  const openEntity = useStableCallback((entity: BrowseEntity) => {
    if (entity.kind === "album" && entity.revealTrack) pageFilter?.onClose();
    openBrowseEntity(entity);
  });

  const collectionSortKey = selectedPlaylist
    ? `playlist:${selectedPlaylist.id}`
    : "library:tracks";
  const collectionSort = collectionSorts[collectionSortKey] ?? null;
  const libraryTracks = useMemo(
    () =>
      librarySection === "downloaded"
        ? shownDownloads.map((track, index) => ({
            ...track,
            libraryId: index + 1,
          }))
        : library.tracks,
    [librarySection, shownDownloads, library.tracks],
  );
  // Kept between renders: every list under it compares this array to skip its own work.
  const baseCollectionTracks = useMemo(
    () =>
      mixPlaylist
        ? (mixTracks ?? [])
        : selectedPlaylist
          ? playlistTracks(selectedPlaylist, availableTracks)
          : libraryTracks,
    [mixPlaylist, mixTracks, selectedPlaylist, availableTracks, libraryTracks],
  );
  const collectionPackages = selectedPlaylist?.packages;
  const collectionStats =
    collectionSort?.key === "plays" || collectionSort?.key === "lastPlayed"
      ? listeningHistory.stats
      : undefined;
  const collection = useMemo(() => {
    if (!selectedPlaylist) {
      return {
        playlist: null,
        tracks: sortCollectionTracks(
          libraryTracks,
          collectionSort,
          collectionStats,
        ),
      };
    }
    // Packaged songs stay together, in their own order, however the playlist is sorted.
    const sorted = sortCollectionTracks(
      baseCollectionTracks,
      collectionSort,
      collectionStats,
    );
    return {
      playlist: selectedPlaylist,
      tracks: groupPackagedTracks(sorted, collectionPackages ?? []),
    };
  }, [
    selectedPlaylist,
    libraryTracks,
    baseCollectionTracks,
    collectionSort,
    collectionPackages,
    collectionStats,
  ]);
  const collectionTracks = collection.tracks;
  // Built when a song is played or queued from the page, not on every render.
  const activeCollectionContext = () =>
    collection.playlist
      ? collectionQueueContext(
          collection.tracks,
          {
            kind: "playlist",
            id: collection.playlist.id,
          },
          collectionPackages,
        )
      : libraryQueueContext(collection.tracks);

  const duplicatePlaylist = () => {
    if (!selectedPlaylist) return;
    const id = playlistStore.duplicate(
      selectedPlaylist.name,
      baseCollectionTracks,
    );
    if (id) selectPlaylist(id);
  };
  const isServicePlaylist = (id: string) =>
    servicePlaylistStore.playlists.some((playlist) => playlist.id === id);
  // An image that can't be read leaves the cover as it was.
  const changeAmbraCover = async (id: string, image: Blob | null) => {
    const cover = image ? await coverDataUrl(image).catch(() => null) : null;
    if (image && !cover) return false;
    return playlistStore.setCover(id, cover);
  };
  const renamePlaylist = (id: string, name: string) =>
    isServicePlaylist(id)
      ? servicePlaylistStore.rename(id, name)
      : playlistStore.rename(id, name);
  const deletePlaylist = async (id: string) => {
    if (
      !(await (isServicePlaylist(id)
        ? servicePlaylistStore.deletePlaylist(id)
        : playlistStore.deletePlaylist(id)))
    )
      return false;
    setSelectedPlaylistId((current) => (current === id ? null : current));
    return true;
  };

  const restoreToPlaylist = useStableCallback((before: Playlist, removed: Track[]) =>
    before.provider
      ? servicePlaylistStore.restoreTracks(before.id, before.trackIds, removed)
      : playlistStore.restoreTracks(before.id, before, removed),
  );
  const removeFromCollection = useStableCallback(
    (trackIds: GlobalTrackId[]) => {
      if (selectedPlaylist) {
        const before = selectedPlaylist;
        const removed = baseCollectionTracks.filter((track) => trackIds.includes(track.globalId));
        const announce = () => announceRemoved(removed.length, `“${before.name}”`, () => restoreToPlaylist(before, removed));
        if (before.provider)
          void servicePlaylistStore
            .removeTracks(before.id, trackIds)
            .then((done) => { if (done) announce(); })
            .catch(() => {});
        else if (playlistStore.removeTracks(before.id, trackIds)) announce();
      } else if (librarySection === "downloaded") {
        const remove = downloadPlace === "here" ? removeLocalDownloads : removeServerDownloads;
        void remove(trackIds).catch(() => announceShortcut("Couldn’t remove the download"));
      } else {
        announceRemoved(trackIds.length, "your library", library.removeTracks(trackIds));
      }
    },
  );

  const changeCollectionSort = useStableCallback((sort: TrackSort) => {
    setCollectionSorts((current) => ({
      ...current,
      [collectionSortKey]: sort,
    }));
  });

  const reorderCollectionTracks = useStableCallback(
    (orderedTrackIds: GlobalTrackId[]) => {
      // Dragging leaves a sorted view for the list's own order, so undoing returns to it.
      const announce = (place: string, undo: Undo) => announceShortcut(`Moved in ${place}`, async () => {
        if ((await undo()) === false) return false;
        setCollectionSorts((current) => ({ ...current, [collectionSortKey]: collectionSort }));
      });
      if (selectedPlaylist) {
        const { id, name, provider, trackIds } = selectedPlaylist;
        if (provider)
          void servicePlaylistStore
            .reorderTracks(id, orderedTrackIds)
            .then((done) => { if (done) announce(`“${name}”`, () => servicePlaylistStore.reorderTracks(id, trackIds)); })
            .catch(() => {});
        else if (playlistStore.reorderTracks(id, orderedTrackIds)) announce(`“${name}”`, () => playlistStore.reorderTracks(id, trackIds));
        else return;
      } else {
        announce("your library", library.reorderTracks(orderedTrackIds));
      }
      changeCollectionSort(null);
    },
  );

  useEffect(() => {
    savePreferences(sessionPreferences);
  }, [sessionPreferences]);
  // Saved straight from the clock, so playing never rerenders the app: every 5 s while playing, exactly while paused.
  useEffect(() => {
    if (!player.isSessionRestored || usingCore) return;
    const track = player.currentTrack;
    let saved: string | undefined;
    const save = () => {
      const time = player.clock.get();
      const playback = track
        ? {
            trackId: track.globalId,
            positionSeconds: player.isPlaying ? Math.floor(time / 5) * 5 : time,
          }
        : { trackId: null, positionSeconds: 0 };
      const key = `${playback.trackId}:${playback.positionSeconds}`;
      if (key === saved) return;
      saved = key;
      savePlayback(playback);
    };
    save();
    return player.clock.subscribe(save);
  }, [
    player.clock,
    player.currentTrack,
    player.isPlaying,
    player.isSessionRestored,
    usingCore,
  ]);

  useEffect(() => {
    const saveLatestSession = () => {
      const latest = latestSessionRef.current;
      if (!latest.player.isSessionRestored) return;

      savePreferences(latest.preferences);
      if (latest.usingCore) return;
      savePlayback(
        latest.player.currentTrack
          ? {
              trackId: latest.player.currentTrack.globalId,
              positionSeconds: latest.player.clock.get(),
            }
          : { trackId: null, positionSeconds: 0 },
      );
    };

    window.addEventListener("beforeunload", saveLatestSession);
    window.addEventListener("ambra:save-session", saveLatestSession);
    return () => {
      window.removeEventListener("beforeunload", saveLatestSession);
      window.removeEventListener("ambra:save-session", saveLatestSession);
    };
  }, []);

  const libraryTrackIds = useMemo(
    () => new Set(library.tracks.map((track) => track.globalId)),
    [library.tracks],
  );
  const addEntityTrack = useStableCallback((track: Track) => {
    if (track.provider !== "local")
      void library.addTrack(track.provider, track.providerTrackId);
  });
  const homeSongMenu = useMemo(
    () => ({ playlistOptions, savedTrackIds: libraryTrackIds, addToLibrary: addEntityTrack }),
    [playlistOptions, libraryTrackIds, addEntityTrack],
  );
  // One at a time, so the songs land in the library in album order.
  const addEntityTracks = useStableCallback(async (tracks: Track[]) => {
    for (const track of tracks)
      if (track.provider !== "local")
        await library.addTrack(track.provider, track.providerTrackId);
  });
  // The now-playing title's library menu.
  const loadedTrack = player.currentTrack;
  const queueCurrent = queue.currentEntry;
  // The song the queue's lists rest on; the loaded one when the queue has none.
  const queuedNow = useMemo<QueueItem | undefined>(() => queueCurrent ?? (loadedTrack
    && { track: loadedTrack, source: { kind: "library", id: "playing", entryId: 0 }, shufflePackageId: null }), [queueCurrent, loadedTrack]);
  const currentTrackId = player.currentTrack?.globalId;
  const currentInLibrary =
    currentTrackId !== undefined && libraryTrackIds.has(currentTrackId);
  const currentSongMenu = useMemo(
    () => ({
      playlistOptions,
      inLibrary: currentInLibrary,
      showAlbumLink: !isPlayerView,
      onAddToLibrary: addEntityTrack,
    }),
    [playlistOptions, currentInLibrary, isPlayerView, addEntityTrack],
  );

  const {
    onEntityAction,
    playFromCollection,
    shuffleCollection,
    playStandaloneFromCollection,
    addToQueueFromCollection,
    playNextFromCollection,
    queueCollection,
    playFromSearch,
    playStandaloneFromSearch,
    addToQueueFromSearch,
    playNextFromSearch,
    selectedSearchTrack,
    jumpToQueueEntry,
    replayQueueHistoryEntry,
    deleteQueueEntries,
    reorderQueueEntries,
  } = usePlaybackActions({
    queue,
    player,
    activeCollectionContext,
    search,
    searchQuery,
    searchProvider,
    browseContextKey: browseContextKey ?? "browse",
    rememberTracks,
    friend,
  });
  const togglePlayback = useStableCallback(() => {
    void player.togglePlayback();
  });
  const updateUiPreferences = useCallback(
    (patch: Partial<AppPreferences["ui"]>) => {
      setPreferences((current) => ({
        ...current,
        ui: { ...current.ui, ...patch },
      }));
    },
    [],
  );

  const readOnly = Boolean(
    mix ||
    (selectedPlaylist?.provider &&
      (!selectedPlaylist.editable ||
        servicePlaylistStore.busy.has(selectedPlaylist.id))),
  );
  const collectionViewProps = {
    onOpenEntity: openEntity,
    tracks: collectionTracks,
    revealTrack: foundSong?.view === viewKey ? foundSong.reveal : undefined,
    playlistOptions,
    playTrack: playFromCollection,
    playTracks: (tracks: Track[]) => void onEntityAction("play", tracks),
    playStandalone: playStandaloneFromCollection,
    addToQueue: addToQueueFromCollection,
    playNext: playNextFromCollection,
    removeTracks: readOnly ? undefined : removeFromCollection,
    reorderTracks: readOnly ? undefined : reorderCollectionTracks,
    // Only AMBRA's own playlists can bind songs into packages; the library and service playlists can't hold them.
    ...(selectedPlaylist && !selectedPlaylist.provider && !mix
      ? {
          packages: collectionPackages,
          bindTracks: (trackIds: GlobalTrackId[]) =>
            playlistStore.bindTracks(selectedPlaylist.id, trackIds),
          unbindTracks: (trackIds: GlobalTrackId[]) =>
            playlistStore.unbindTracks(selectedPlaylist.id, trackIds),
        }
      : {}),
    sort: collectionSort,
    onSortChange: changeCollectionSort,
    shuffleCollection,
    registerScrollElement,
  };

  // Optional columns are one choice for every song list, spliced into their grids from the root.
  const chosenTrackColumns = preferences.ui.trackColumns;
  useLayoutEffect(() => {
    const template = optionalColumnsTemplate(chosenTrackColumns);
    if (template)
      document.documentElement.style.setProperty(
        "--library-extra-columns",
        template,
      );
    else
      document.documentElement.style.removeProperty("--library-extra-columns");
  }, [chosenTrackColumns]);
  // Standard columns left out are dropped from every grid by the root's stylesheet (LibraryView.css).
  const hiddenTrackColumns = preferences.ui.hiddenTrackColumns;
  useLayoutEffect(() => {
    if (hiddenTrackColumns.length)
      document.documentElement.dataset.hiddenColumns =
        hiddenTrackColumns.join(" ");
    else delete document.documentElement.dataset.hiddenColumns;
  }, [hiddenTrackColumns]);
  const trackColumns = useMemo<TrackColumnsStore>(
    () => ({
      extra: chosenTrackColumns,
      setExtra: (columns) =>
        setPreferences((current) => ({
          ...current,
          ui: {
            ...current.ui,
            trackColumns: orderedOptionalColumns(columns).map(
              (column) => column.key,
            ),
          },
        })),
      hidden: hiddenTrackColumns,
      setHidden: (columns) =>
        setPreferences((current) => ({
          ...current,
          ui: {
            ...current.ui,
            hiddenTrackColumns: hideableTrackColumns.filter((key) =>
              columns.includes(key),
            ),
          },
        })),
      stats: listeningHistory.stats,
    }),
    [chosenTrackColumns, hiddenTrackColumns, listeningHistory.stats],
  );

  return (
    <CardMenuProvider
      knownTracks={availableTracks}
      savedTrackIds={libraryTrackIds}
      playlistOptions={playlistOptions}
      onOpenEntity={openEntity}
      onAddTracks={addEntityTracks}
      onAction={(action, tracks) => {
        rememberTracks(tracks);
        void onEntityAction(action, tracks);
      }}
    >
      <NowPlayingProvider
        trackId={player.currentTrack?.globalId}
        qualityLabel={soloistPlaybackQualityLabel(player.audioQuality)}
        isPlaying={player.isPlaying}
        togglePlayback={togglePlayback}
      >
        <PlayerStage
          screen={screen}
          preferredView={preferences.ui.playerView}
          isFullscreen={isFullscreen}
          track={player.currentTrack}
          clock={player.clock}
          duration={player.duration}
          playing={player.isPlaying}
          onSeek={player.seek}
          motion={preferences.ui.lyricMotion}
          autoSync={preferences.ui.autoSyncLyrics}
          globalOffsetMs={preferences.ui.lyricsOffsetMs}
          animateSwirl={preferences.ui.animateSwirl}
          queueOpen={isPlayerView && sidebarView !== null}
          skipDirection={skipDirection}
          openedByKey={playerOpenedByKeyRef}
          lyricsOpenedFor={lyricsOpenedFor}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onNavigate={navigate}
          onExit={closeCurrentScreen}
          onSelectView={selectPlayerView}
        />

        <TrackColumnsContext.Provider value={trackColumns}>
          <PageFilterProvider query={pageFilter?.query ?? ""}>
            {/* Stays mounted, hidden, behind the player, so closing it is instant and every scroll position holds. */}
            <main
              ref={mainRef}
              className="appScreen"
              id={
                isSettingsView
                  ? "settings"
                  : isSearchView
                    ? "search"
                    : "library"
              }
              data-hidden={isPlayerView || undefined}
              inert={isPlayerView && searchSummon !== "on"}
            >
              {/* On every screen; where a screen has no search of its own it waits hidden until summoned. */}
              {!localOnly && (
                <SearchBar
                  query={searchQuery}
                  onQueryChange={changeSearchQuery}
                  provider={searchProvider}
                  providers={searchProviders}
                  onProviderChange={(provider) =>
                    setPreferences((current) => ({
                      ...current,
                      search: { ...current.search, provider },
                    }))
                  }
                  onConfirm={confirmSearch}
                  focusRequest={searchFocus}
                  away={
                    hasSearchPage || searchSummon === "on"
                      ? undefined
                      : searchSummon === "dismissed"
                        ? "dismissed"
                        : "page"
                  }
                  summoned={!hasSearchPage && searchSummon === "on"}
                  overPlayer={isPlayerView}
                  onLeave={dismissSearch}
                />
              )}
              {/* One handle for the library and settings sidebars, which share the column. */}
              <SidebarResize
                edge="right"
                property="--library-sidebar-width"
                label="Sidebar width"
                min={180}
                max={420}
                defaultWidth={() => 230}
                preferredWidth={librarySidebarWidth}
                onResize={setLibrarySidebarWidth}
              />
              <Suspense fallback={null}>
              {isSettingsView ? (
                <SettingsSidebar tab={settingsTab} onSelect={setSettingsTab} onClose={closeCurrentScreen} />
              ) : (
                <Sidebar
                  isHomeActive={isHomeView}
                  onOpenHome={openHome}
                  isSettingsActive={isSettingsView}
                  onOpenSettings={openSettings}
                  activeLibrarySection={
                    !isSettingsView &&
                    !isSearchView &&
                    !isHomeView &&
                    !browseEntity &&
                    !selectedPlaylist &&
                    !playlistPending
                      ? librarySection
                      : null
                  }
                  activePlaylistId={
                    !isSettingsView && !isSearchView && !isHomeView
                      ? (selectedPlaylist?.id ?? null)
                      : null
                  }
                  onOpenLibrarySection={(section, songId) => {
                    showSongIn(`library:${section}`, songId);
                    openLibrarySection(section);
                  }}
                  tracks={availableTracks}
                  sectionTracks={{ tracks: library.tracks, downloaded: shownDownloads }}
                  onSearch={() => setSidebarSearched(true)}
                  onCreatePlaylist={createPlaylist}
                  onRenamePlaylist={renamePlaylist}
                  onDuplicatePlaylist={duplicatePlaylist}
                  onDeletePlaylist={deletePlaylist}
                  playlists={ambraPlaylists}
                  serviceGroups={serviceGroups}
                  artworkLibrary={
                    preferences.ui.librarySidebarStyle === "spotify"
                      ? { playlists: visiblePlaylists, tracks: availableTracks }
                      : undefined
                  }
                  onReorderPlaylists={(group, ids) => {
                    if (serverStateStatus().ready) {
                      try {
                        setServerItem(
                          PLAYLIST_ORDER_KEY,
                          JSON.stringify({ ...playlistOrder, [group]: ids }),
                        );
                      } catch (error) {
                        console.warn("Could not share playlist order:", error);
                      }
                    }
                    // Kept on this device too, for when it's away from the server.
                    setPreferences((current) => ({
                      ...current,
                      ui: {
                        ...current.ui,
                        playlistOrder: {
                          ...current.ui.playlistOrder,
                          [group]: ids,
                        },
                      },
                    }));
                  }}
                  servicePlaylistVisibility={
                    preferences.ui.servicePlaylistVisibility
                  }
                  playlistGroups={preferences.ui.playlistGroups}
                  onTogglePlaylistGroup={(group, expanded) =>
                    setPreferences((current) =>
                      current.ui.playlistGroups[group] === expanded
                        ? current
                        : {
                            ...current,
                            ui: {
                              ...current.ui,
                              playlistGroups: {
                                ...current.ui.playlistGroups,
                                [group]: expanded,
                              },
                            },
                          },
                    )
                  }
                  onSelectPlaylist={(id, songId) => {
                    showSongIn(`playlist:${id}`, songId);
                    selectPlaylist(id);
                  }}
                />
              )}
              </Suspense>
              <Suspense fallback={null}>
              {isSettingsView ? (
                <SettingsView
                  tab={settingsTab}
                  onTabChange={setSettingsTab}
                  preferences={preferences.ui}
                  onPreferencesChange={updateUiPreferences}
                  registerScrollElement={registerScrollElement}
                  onRescanLocalMusic={library.rescanLocalMusic}
                  onServiceConnected={() => {
                    void servicePlaylistStore.refresh();
                    search.retry();
                    void library.refreshStreamingMusic().catch(() => {});
                  }}
                  onServicePlaylistVisibilityChange={(provider, visible) =>
                    setPreferences((current) => ({
                      ...current,
                      ui: {
                        ...current.ui,
                        servicePlaylistVisibility: {
                          ...current.ui.servicePlaylistVisibility,
                          [provider]: visible,
                        },
                      },
                    }))
                  }
                />
              ) : browseEntity && browseEntity.kind !== "mix" ? (
                <EntityView
                  key={browseContextKey}
                  entity={browseEntity}
                  cache={browseCache.current}
                  libraryTracks={library.tracks}
                  catalogTracks={
                    browseEntity.kind === "album" &&
                    browseEntity.revealTrack &&
                    browseEntity.album.provider === "local"
                      ? library.catalogTracks
                      : undefined
                  }
                  onOpenEntity={openEntity}
                  onAction={onEntityAction}
                  onAddTrack={addEntityTrack}
                  onAddTracks={addEntityTracks}
                  rememberTracks={rememberTracks}
                  playlistOptions={playlistOptions}
                  registerScrollElement={registerScrollElement}
                />
              ) : isSearchView ? (
                <SearchView
                  onOpenEntity={openEntity}
                  playlistOptions={playlistOptions}
                  query={search.query}
                  staleQuery={search.staleQuery}
                  provider={searchProvider}
                  tracks={search.results}
                  order={search.order}
                  isSearching={search.isSearching}
                  artists={search.artists}
                  albums={search.albums}
                  canRetry={search.canRetry}
                  retry={search.retry}
                  error={search.error}
                  playTrack={playFromSearch}
                  playStandalone={playStandaloneFromSearch}
                  addToQueue={addToQueueFromSearch}
                  playNext={playNextFromSearch}
                  addToLibrary={(trackId) => {
                    const track = selectedSearchTrack(trackId);
                    if (track && track.provider !== "local") {
                      void library.addTrack(
                        track.provider,
                        track.providerTrackId,
                      );
                    }
                  }}
                  onTracksAction={onEntityAction}
                  addTracksToLibrary={addEntityTracks}
                  savedTrackIds={libraryTrackIds}
                  registerScrollElement={registerScrollElement}
                />
              ) : isHomeView && friend ? (
                <FriendHome track={player.currentTrack} registerScrollElement={registerScrollElement} />
              ) : isHomeView ? (
                <HomeView
                  entries={listeningHistory.entries}
                  tracks={availableTracks}
                  libraryTracks={library.tracks}
                  playlists={visiblePlaylists}
                  error={listeningHistory.error}
                  onAction={onEntityAction}
                  onSelectPlaylist={selectPlaylist}
                  songMenu={homeSongMenu}
                  onOpenEntity={openEntity}
                  selectedSource={recommendationSource}
                  onSelectSource={setRecommendationSource}
                  registerScrollElement={registerScrollElement}
                />
              ) : selectedPlaylist ? (
                <PlaylistView
                  key={selectedPlaylist.id}
                  queueAll={queueCollection}
                  playlist={selectedPlaylist}
                  emptyMessage={
                    !mix && !selectedPlaylist.provider
                      ? "Open a song’s options and choose Add to Playlist to add it here."
                      : undefined
                  }
                  emptyAction={{ label: "Browse tracks", onClick: () => openLibrarySection("tracks") }}
                  artworkTracks={baseCollectionTracks}
                  headerArtwork={
                    mix?.imageUrl ? (
                      <AlbumArtwork src={mix.imageUrl} title={mix.title} />
                    ) : undefined
                  }
                  headerContent={
                    mix &&
                    (mixError ? (
                      <p className="entityStatus uiMessage" role="alert">
                        Could not load this mix.{" "}
                        <button
                          type="button"
                          className="entityLink"
                          onClick={retryMix}
                        >
                          Retry
                        </button>
                      </p>
                    ) : (
                      !mixTracks?.length && (
                        <p className="entityStatus uiMessage" role="status">
                          {mixConnected === false
                            ? "Reconnect this music service to load the mix."
                            : mixTracks
                              ? "No playable songs are available yet."
                              : "Loading songs…"}
                        </p>
                      )
                    ))
                  }
                  summary={mix && !mixTracks ? null : undefined}
                  onRename={
                    selectedPlaylist.editable === false
                      ? undefined
                      : renamePlaylist
                  }
                  onDuplicate={
                    !mix || baseCollectionTracks.length
                      ? duplicatePlaylist
                      : undefined
                  }
                  onDelete={
                    selectedPlaylist.editable === false
                      ? undefined
                      : deletePlaylist
                  }
                  savedTrackIds={libraryTrackIds}
                  addToLibrary={(id) => {
                    const track = baseCollectionTracks.find(
                      (track) => track.globalId === id,
                    );
                    if (track) addEntityTrack(track);
                  }}
                  onImprove={
                    mix || selectedPlaylist.provider
                      ? undefined
                      : () => playlistImprovement.improve(selectedPlaylist.id)
                  }
                  onChangeCover={
                    mix
                      ? undefined
                      : !selectedPlaylist.provider
                        ? (image) =>
                            void changeAmbraCover(selectedPlaylist.id, image)
                        : !providerCan(
                              selectedPlaylist.provider,
                              "playlistCover",
                            ) || selectedPlaylist.editable
                          ? (image) =>
                              void servicePlaylistStore.setCover(
                                selectedPlaylist.id,
                                image,
                              )
                          : undefined
                  }
                  improvementProgress={playlistImprovement.progress}
                  improvementReport={
                    playlistImprovement.reports[selectedPlaylist.id]
                  }
                  suggestions={
                    mix || selectedPlaylist.provider
                      ? undefined
                      : playlistImprovement.suggestions[selectedPlaylist.id]
                  }
                  onApproveSuggestions={() =>
                    playlistImprovement.approve(selectedPlaylist.id)
                  }
                  onDismissSuggestions={() =>
                    playlistImprovement.dismiss(selectedPlaylist.id)
                  }
                  onFindMissing={
                    mix || selectedPlaylist.provider
                      ? undefined
                      : () =>
                          playlistImprovement.findMissing(selectedPlaylist.id)
                  }
                  replaceTrack={
                    mix || selectedPlaylist.provider
                      ? undefined
                      : (trackId, copy) =>
                          void playlistStore.replaceTracks(
                            selectedPlaylist.id,
                            new Map([[trackId, copy]]),
                          )
                  }
                  onExit={playlistImprovement.clear}
                  footer={
                    mix ? undefined : (
                      <PlaylistSuggestions
                        playlistId={selectedPlaylist.id}
                        tracks={baseCollectionTracks}
                        onAdd={selectedPlaylist.editable === false ? undefined : (track) => playlistOptions.onAddTracks(selectedPlaylist.id, [track])}
                        onAction={onEntityAction}
                        onOpenEntity={openEntity}
                        songMenu={homeSongMenu}
                      />
                    )
                  }
                  {...collectionViewProps}
                />
              ) : playlistPending ? (
                <div
                  className="libraryView smoothScroll"
                  ref={registerScrollElement}
                >
                  <p className="playlistPending uiMessage" role="status">
                    {localOnly && serverConnectionInfo?.server
                      ? `This playlist opens once ${serverConnectionInfo.server.name} reconnects.`
                      : "Loading playlist…"}
                  </p>
                </div>
              ) : (
                <LibraryView
                  key={`library:${librarySection}`}
                  {...collectionViewProps}
                  emptyAction={librarySection === "downloaded"
                    ? { label: "Browse tracks", onClick: () => openLibrarySection("tracks") }
                    : isTauri() ? { label: "Local music settings", onClick: () => { openSettings(); setSettingsTab("local"); } }
                    : undefined}
                  loading={library.isRestoring}
                  playlistStatsTracks={servicePlaylistStore.statsTracks}
                  listeningEntries={listeningHistory.entries}
                  onSongAction={onEntityAction}
                  songMenu={homeSongMenu}
                  section={librarySection}
                  knownTracks={availableTracks}
                  onFilter={openPageFilter}
                />
              )}
              </Suspense>
            </main>
            <PageElementFilter page={activeScrollElement} />
            {pageFilter && <PageFilterBar {...pageFilter}
              unit={isSettingsView ? "setting" : isHomeView || isSearchView || viewKey === "library:stats" ? "item"
                : viewKey === "library:artists" ? "artist" : viewKey === "library:albums" ? "album" : "song"} />}
          </PageFilterProvider>
        </TrackColumnsContext.Provider>
        {!isPlayerView && <UpdateNotice />}
        <DownloadDialog />
        <FieldMenu />

        <TrackCreditsDialog
          onOpenArtist={(artist) => openEntity({ kind: "artist", artist })}
        />
        <TrackVersionsDialog onPlay={copy => onEntityAction("standalone", [copy], copy.globalId)} />
        <NowPlayingBar
          onOpenEntity={openEntity}
          songMenu={currentSongMenu}
          variant={isPlayerView ? "expanded" : "compact"}
          compactStyle={preferences.ui.playbackBarStyle}
          track={player.currentTrack}
          audioQuality={player.audioQuality}
          showAudioQuality={showsQuality(preferences.ui.showAudioQuality, isPlayerView ? "bigscreen" : "compact")}
          qualityIndicator={isPlayerView ? preferences.ui.bigscreenQualityIndicator : preferences.ui.qualityIndicator}
          onQualityIndicatorChange={type => updateUiPreferences(isPlayerView ? { bigscreenQualityIndicator: type } : { qualityIndicator: type })}
          hideControls={preferences.ui.hideBigscreenControls}
          clock={player.clock}
          duration={player.duration}
          isPlaying={player.isPlaying}
          previousActivation={player.previousActivation}
          nextActivation={player.nextActivation}
          playbackError={spotify ? playbackError : repeatError ?? playbackError}
          playbackOptions={playbackOptions}
          connectDeviceId={spotify?.deviceId}
          audioDecks={player.audioDecks}
          onPrevious={player.previous}
          onTogglePlayback={player.togglePlayback}
          onNext={player.next}
          canGoBack={friend ? player.isPlaying : spotify ? !spotify.disallowed.includes("skipping_prev") : queue.historyEntries.length > 0}
          queueStep={queueStep}
          canSkip={spotify ? !spotify.disallowed.includes("skipping_next") : queue.upcomingEntries.length > 0 && (!friend || player.isPlaying)}
          canSeek={!friend && !spotify?.disallowed.includes("seeking")}
          canTogglePlayback={!spotify?.disallowed.includes(player.isPlaying ? "pausing" : "resuming")}
          onSeek={player.seek}
          onOpenBigscreen={openPlayer}
          onToggleQueue={toggleQueue}
          queueSidebarOpen={sidebarView !== null}
          direction={skipDirection}
          toasts={
            <>
              <ShortcutToast />
              {usingCore && (friend ? <InviteToast /> : <HandoffToast />)}
            {!isPlayerView &&
              !isSettingsView &&
              servicePlaylistError &&
              !playlistErrorDismissed && (
                <div
                  className="playlistSyncError"
                  role="alert"
                >
                  <span
                    data-tooltip={servicePlaylistError}
                    data-tooltip-overflow=""
                  >
                    {servicePlaylistError}
                  </span>
                  <button
                    type="button"
                    aria-label="Dismiss playlist error"
                    data-tooltip="Dismiss"
                    onClick={() => setPlaylistErrorDismissed(true)}
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="m3 3 6 6m0-6-6 6" />
                    </svg>
                  </button>
                </div>
              )}
            </>
          }
        />

        {/* The player keeps its own queue open beside the cover. */}
        <Suspense fallback={null}>
        {isPlayerView && (
          <BigscreenQueue
            open={sidebarView !== null}
            current={queuedNow}
            isPlaying={player.isPlaying}
            onTogglePlayback={player.togglePlayback}
            upcomingEntries={queue.upcomingEntries}
            historyEntries={queue.historyEntries}
            jumpTo={jumpToQueueEntry}
            replayHistory={replayQueueHistoryEntry}
            reorderEntries={reorderQueueEntries}
            deleteEntries={deleteQueueEntries}
            deleteHistoryEntries={queue.removeHistoryEntries}
            playlistOptions={playlistOptions}
            savedTrackIds={libraryTrackIds}
            addToLibrary={addEntityTrack}
            onOpenEntity={openEntity}
            filter={queueFilter}
          />
        )}
        </Suspense>

        <Suspense fallback={null}>
        {sidebarView && !isPlayerView && (
          <PlaybackSidebar
            view={sidebarView}
            preferredWidth={sidebarWidth}
            onResize={setSidebarWidth}
            onChangeView={setPlaybackSidebarView}
            onClose={closePlaybackSidebar}
            current={queuedNow}
            isPlaying={player.isPlaying}
            onTogglePlayback={player.togglePlayback}
            upcoming={queue.upcomingEntries}
            history={queue.historyEntries}
            onJumpTo={jumpToQueueEntry}
            onReplayHistory={replayQueueHistoryEntry}
            onRemove={deleteQueueEntries}
            onRemoveHistory={queue.removeHistoryEntries}
            reorderEntries={reorderQueueEntries}
            onOpenEntity={openEntity}
            filter={queueFilter}
            lyrics={
              <LyricsView
                key={player.currentTrack?.globalId}
                compact
                track={player.currentTrack}
                clock={player.clock}
                playing={player.isPlaying}
                onSeek={player.seek}
                motion={preferences.ui.lyricMotion}
                autoSync={preferences.ui.autoSyncLyrics}
                globalOffsetMs={preferences.ui.lyricsOffsetMs}
              />
            }
            recent={listeningHistory.entries}
            recentError={listeningHistory.error}
            onRecentAction={(action, track) =>
              onEntityAction(action, [track], track.globalId)
            }
            playlistOptions={playlistOptions}
            savedTrackIds={libraryTrackIds}
            addToLibrary={addEntityTrack}
          />
        )}
        </Suspense>

        <AppScrollbar
          scrollElement={activeScrollElement}
          hidden={isPlayerView}
        />
        <ScrollbarOverlay exclude={activeScrollElement} />
        <MusicDropZone onImport={library.importFiles} />
        <NavigationSwipe
          canNavigate={canNavigate}
          navigate={navigate}
          screenRef={mainRef}
          contextKey={`${screen}:${viewKey}:${settingsTab}`}
        />
      </NowPlayingProvider>
    </CardMenuProvider>
  );
}

export default App;
