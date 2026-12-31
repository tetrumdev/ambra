import { ANIMATION_FPS_OPTIONS } from "./frameRate";
import type { SearchProvider, StreamingProvider } from "../api/server";
import { getPersistentItem, removePersistentItem, setPersistentItem } from "./persistentStorage";
import { hideableTrackColumns, orderedOptionalColumns, type HideableColumnKey, type OptionalColumnKey } from "./trackColumnWidths";
import type { BrowseEntity } from "./browse";
import type { LibrarySection } from "../components/LibraryView";
import type { SettingsTab } from "../components/SettingsSidebar";
import type { PlaybackSidebarView } from "../components/PlaybackSidebar";
import { isProviderId } from "./providers";
import { readShortcutOverrides, type ShortcutOverrides } from "./shortcuts";

export type AppScreen = "bigscreen" | "lyrics" | "home" | "library" | "search" | "settings";
export type LyricMotion = "system" | "full" | "reduced";
export type PlayerView = Extract<AppScreen, "bigscreen" | "lyrics">;
export type PlaybackBarStyle = "simple" | "familiar";
/** A light, or every detail as text under the progress bar. */
export type QualityIndicator = "simplified" | "full";
/** The players that show the quality indicator. */
export type QualityPlacement = "nowhere" | "compact" | "bigscreen" | "both";
export const qualityPlacements: { value: QualityPlacement; label: string }[] = [
  { value: "nowhere", label: "Nowhere" }, { value: "compact", label: "Normal View" }, { value: "bigscreen", label: "Big Screen" }, { value: "both", label: "Both" },
];
export const showsQuality = (placement: QualityPlacement, player: "compact" | "bigscreen") => placement === "both" || placement === player;
export const qualityIndicators: { value: QualityIndicator; label: string }[] = [{ value: "simplified", label: "Simplified" }, { value: "full", label: "Full" }];
/** "spotify" names a look, covers in one list, and not a service: it is saved and shared with older apps under that name. */
export type LibrarySidebarStyle = "default" | "spotify";
export type Theme = "dark" | "light";

export function isPlayerScreen(screen: AppScreen): screen is PlayerView {
  return screen === "bigscreen" || screen === "lyrics";
}

/** "ambra", or the service whose playlists it holds. */
export type PlaylistGroup = string;
/** A sidebar dropdown: My Library or a playlist group. */
export type SidebarGroup = PlaylistGroup;

type NavigationPreferences = {
  playerReturnScreen: Exclude<AppScreen, "bigscreen" | "lyrics">;
  entity: BrowseEntity | null;
  playlistId: string | null;
  section: LibrarySection;
  settingsTab: SettingsTab;
  /** The playback sidebar, open or not, separately beside the library and over the player. */
  sidebar: { library: PlaybackSidebarView | null; player: PlaybackSidebarView | null; width: number | null };
  /** The library sidebar's width, once the listener has dragged it. */
  librarySidebarWidth: number | null;
};

function isSidebarView(value: unknown): value is PlaybackSidebarView {
  return value === "queue" || value === "lyrics";
}

export type AppPreferences = {
  version: 4;
  ui: {
    screen: AppScreen;
    theme: Theme;
    showAudioQuality: QualityPlacement;
    qualityIndicator: QualityIndicator;
    bigscreenQualityIndicator: QualityIndicator;
    /** Big Screen's transport leaves with its other controls, and the progress bar takes its place. */
    hideBigscreenControls: boolean;
    playbackBarStyle: PlaybackBarStyle;
    librarySidebarStyle: LibrarySidebarStyle;
    /** Instant transitions across the app; independent of the system's animation setting. */
    reduceMotion: boolean;
    /** Shorter or fewer transitions in the desktop interface. */
    simplifiedAnimations: boolean;
    animateSwirl: boolean;
    lyricMotion: LyricMotion;
    /** Cap on how often lyrics and the swirl repaint; 0 draws every display frame. */
    maxAnimationFps: number;
    /** Detect and correct a constant lyric timing offset from the recording. */
    autoSyncLyrics: boolean;
    /** Shown this much earlier (positive) or later on every song, for a delay in the output itself. */
    lyricsOffsetMs: number;
    /** The player view to reopen: whichever of album art or lyrics was shown last. */
    playerView: PlayerView;
    /** The page behind the player, restored with the last open screen. */
    navigation?: NavigationPreferences;
    /** Services without an entry in the maps below have the default: open, shown, and left out of the stats. */
    playlistGroups: Partial<Record<SidebarGroup, boolean>>;
    /** Which groups the Add to Playlist picker shows expanded. */
    playlistPickerGroups: Partial<Record<PlaylistGroup, boolean>>;
    /** Playlist IDs in the order the user dragged them to; unlisted ones follow. */
    playlistOrder: Partial<Record<PlaylistGroup, string[]>>;
    servicePlaylistVisibility: Partial<Record<StreamingProvider, boolean>>;
    libraryStatsPlaylists: Partial<Record<StreamingProvider, boolean>>;
    /** Optional columns shown in every song list. */
    trackColumns: OptionalColumnKey[];
    /** Standard columns left out of every song list. */
    hiddenTrackColumns: HideableColumnKey[];
    /** Keyboard shortcuts changed from their defaults. */
    shortcuts: ShortcutOverrides;
  };
  search: {
    query: string;
    provider: SearchProvider;
  };
  playback: {
    trackId: string | null;
    positionSeconds: number;
  };
};

export const preferencesKey = "ambra.ui-preferences.v1";
export const MAX_LYRICS_OFFSET_MS = 5_000;
const playbackKey = "ambra.playback.v1";
/** Never sent to the server (see `withDeviceView`). */
const deviceViewKey = "ambra.device-view.v1";
const legacyScreenKey = "ambra.current-screen";

export const defaultPreferences: AppPreferences = {
  version: 4,
  ui: {
    screen: "home",
    theme: "dark",
    showAudioQuality: "nowhere",
    qualityIndicator: "simplified",
    bigscreenQualityIndicator: "simplified",
    hideBigscreenControls: false,
    playbackBarStyle: "simple",
    librarySidebarStyle: "default",
    reduceMotion: false,
    simplifiedAnimations: false,
    animateSwirl: true,
    lyricMotion: "system",
    maxAnimationFps: 0,
    autoSyncLyrics: false,
    lyricsOffsetMs: 0,
    playerView: "bigscreen",
    playlistGroups: {},
    playlistPickerGroups: {},
    playlistOrder: {},
    servicePlaylistVisibility: {},
    libraryStatsPlaylists: {},
    trackColumns: [],
    hiddenTrackColumns: [],
    shortcuts: {},
  },
  search: {
    query: "",
    provider: "all",
  },
  playback: {
    trackId: null,
    positionSeconds: 0,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAppScreen(value: unknown): value is AppScreen {
  return (
    value === "bigscreen" ||
    value === "lyrics" ||
    value === "home" ||
    value === "library" ||
    value === "search" ||
    value === "settings"
  );
}

function isSearchProvider(value: unknown): value is SearchProvider {
  return isProviderId(value) && value !== "local";
}

/** The entries of a saved per-service map that are still what they should be. */
function readGroups<T>(value: unknown, read: (entry: unknown) => T | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(isRecord(value) ? value : {}).flatMap(([group, entry]) => {
    const kept = isProviderId(group) ? read(entry) : undefined;
    return kept === undefined ? [] : [[group, kept]];
  }));
}
const readFlag = (value: unknown) => typeof value === "boolean" ? value : undefined;

function readNavigation(value: unknown): NavigationPreferences | undefined {
  if (!isRecord(value)) return undefined;
  const playerReturnScreen = isAppScreen(value.playerReturnScreen)
    && value.playerReturnScreen !== "bigscreen" && value.playerReturnScreen !== "lyrics"
    ? value.playerReturnScreen : "library";
  let entity: BrowseEntity | null = null;
  if (isRecord(value.entity)) {
    const candidate = value.entity.kind === "album" ? value.entity.album
      : value.entity.kind === "artist" ? value.entity.artist
      : value.entity.kind === "mix" ? value.entity.mix : null;
    if (isRecord(candidate) && typeof candidate.id === "string"
      && isProviderId(candidate.provider)
      && (candidate.imageUrl === null || typeof candidate.imageUrl === "string")
      && (value.entity.kind === "album" ? typeof candidate.title === "string" && typeof candidate.artist === "string"
        : value.entity.kind === "mix" ? typeof candidate.title === "string"
        : typeof candidate.name === "string")) {
      entity = value.entity as BrowseEntity;
    }
  }
  return {
    playerReturnScreen,
    entity,
    playlistId: typeof value.playlistId === "string" ? value.playlistId : null,
    section: ["artists", "albums", "tracks", "downloaded", "stats"].includes(value.section as string) ? value.section as LibrarySection : "tracks",
    settingsTab: ["appearance", "lyrics", "outputs", "dsp", "local", "services", "server", "devices", "configuration", "keyboard", "about"].includes(value.settingsTab as string)
      ? value.settingsTab as SettingsTab : "general",
    sidebar: {
      library: isRecord(value.sidebar) && isSidebarView(value.sidebar.library) ? value.sidebar.library : null,
      player: isRecord(value.sidebar) && isSidebarView(value.sidebar.player) ? value.sidebar.player : null,
      width: isRecord(value.sidebar) && typeof value.sidebar.width === "number" && Number.isFinite(value.sidebar.width)
        ? value.sidebar.width : null,
    },
    librarySidebarWidth: typeof value.librarySidebarWidth === "number" && Number.isFinite(value.librarySidebarWidth)
      ? value.librarySidebarWidth : null,
  };
}

function migratePreferences(value: unknown): AppPreferences {
  if (!isRecord(value)) return defaultPreferences;

  const ui = isRecord(value.ui) ? value.ui : {};
  // The queue used to be a screen of its own; a session saved on it reopens the page it covered.
  const queueReturnScreen = isRecord(ui.navigation) ? ui.navigation.queueReturnScreen : undefined;
  const screen = isAppScreen(ui.screen)
    ? ui.screen
    : ui.screen === "queue"
      ? queueReturnScreen === "home" || queueReturnScreen === "search" ? queueReturnScreen : "library"
      : defaultPreferences.ui.screen;
  // It used to be a switch for both players.
  const showAudioQuality = ui.showAudioQuality === true ? "both"
    : qualityPlacements.find(({ value }) => value === ui.showAudioQuality)?.value ?? defaultPreferences.ui.showAudioQuality;
  const qualityIndicator: QualityIndicator = ui.qualityIndicator === "full" ? "full" : "simplified";
  const bigscreenQualityIndicator: QualityIndicator = ui.bigscreenQualityIndicator === "full" ? "full" : "simplified";
  const hideBigscreenControls = ui.hideBigscreenControls === true;
  // "default" was the old name for the familiar layout.
  const playbackBarStyle = ui.playbackBarStyle === "familiar" || ui.playbackBarStyle === "default" ? "familiar" : defaultPreferences.ui.playbackBarStyle;
  const theme = ui.theme === "light" ? "light" : defaultPreferences.ui.theme;
  const librarySidebarStyle = ui.librarySidebarStyle === "spotify" ? "spotify" : defaultPreferences.ui.librarySidebarStyle;
  const reduceMotion = typeof ui.reduceMotion === "boolean"
    ? ui.reduceMotion
    : defaultPreferences.ui.reduceMotion;
  const simplifiedAnimations = typeof ui.simplifiedAnimations === "boolean" ? ui.simplifiedAnimations : defaultPreferences.ui.simplifiedAnimations;
  const animateSwirl = typeof ui.animateSwirl === "boolean"
    ? ui.animateSwirl
    : defaultPreferences.ui.animateSwirl;
  const lyricMotion = ui.lyricMotion === "full" || ui.lyricMotion === "reduced"
    ? ui.lyricMotion
    : "system";
  const maxAnimationFps = (ANIMATION_FPS_OPTIONS as readonly unknown[]).includes(ui.maxAnimationFps)
    ? ui.maxAnimationFps as number
    : defaultPreferences.ui.maxAnimationFps;
  const autoSyncLyrics = typeof ui.autoSyncLyrics === "boolean"
    ? ui.autoSyncLyrics
    : defaultPreferences.ui.autoSyncLyrics;
  const lyricsOffsetMs = typeof ui.lyricsOffsetMs === "number" && Number.isFinite(ui.lyricsOffsetMs)
    ? Math.round(Math.max(-MAX_LYRICS_OFFSET_MS, Math.min(MAX_LYRICS_OFFSET_MS, ui.lyricsOffsetMs)))
    : 0;
  const playerView: PlayerView = ui.playerView === "lyrics" ? "lyrics" : "bigscreen";
  const navigation = readNavigation(ui.navigation);
  const playlistGroups = readGroups(ui.playlistGroups, readFlag);
  const playlistPickerGroups = readGroups(ui.playlistPickerGroups, readFlag);
  const playlistOrder = readGroups(ui.playlistOrder, ids => Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === "string").slice(0, 10_000) : undefined);
  const servicePlaylistVisibility = readGroups(ui.servicePlaylistVisibility, readFlag);
  const libraryStatsPlaylists = readGroups(ui.libraryStatsPlaylists, readFlag);

  const trackColumns = Array.isArray(ui.trackColumns)
    ? orderedOptionalColumns(ui.trackColumns.filter((key): key is string => typeof key === "string")).map(column => column.key)
    : [];

  const hiddenTrackColumns = Array.isArray(ui.hiddenTrackColumns)
    ? hideableTrackColumns.filter(key => (ui.hiddenTrackColumns as unknown[]).includes(key))
    : [];

  const shortcuts = readShortcutOverrides(ui.shortcuts);

  switch (value.version) {
    case 1:
      return {
        version: 4,
        ui: { screen: screen === "search" ? "library" : screen, theme, showAudioQuality, qualityIndicator, bigscreenQualityIndicator, hideBigscreenControls, playbackBarStyle, librarySidebarStyle, reduceMotion, simplifiedAnimations, animateSwirl, lyricMotion, maxAnimationFps, autoSyncLyrics, lyricsOffsetMs, playerView, navigation, playlistGroups, playlistPickerGroups, playlistOrder, servicePlaylistVisibility, libraryStatsPlaylists, trackColumns, hiddenTrackColumns, shortcuts },
        search: { ...defaultPreferences.search },
        playback: { ...defaultPreferences.playback },
      };
    case 2: {
      const playback = isRecord(value.playback) ? value.playback : {};
      const trackId =
        typeof playback.trackId === "string" && playback.trackId.length > 0
          ? playback.trackId
          : null;
      const positionSeconds =
        typeof playback.positionSeconds === "number" &&
        Number.isFinite(playback.positionSeconds) &&
        playback.positionSeconds >= 0
          ? playback.positionSeconds
          : 0;

      return {
        version: 4,
        ui: { screen: screen === "search" ? "library" : screen, theme, showAudioQuality, qualityIndicator, bigscreenQualityIndicator, hideBigscreenControls, playbackBarStyle, librarySidebarStyle, reduceMotion, simplifiedAnimations, animateSwirl, lyricMotion, maxAnimationFps, autoSyncLyrics, lyricsOffsetMs, playerView, navigation, playlistGroups, playlistPickerGroups, playlistOrder, servicePlaylistVisibility, libraryStatsPlaylists, trackColumns, hiddenTrackColumns, shortcuts },
        search: { ...defaultPreferences.search },
        playback: { trackId, positionSeconds },
      };
    }
    case 3: {
      const search = isRecord(value.search) ? value.search : {};
      const query = typeof search.query === "string" ? search.query : "";
      const playback = isRecord(value.playback) ? value.playback : {};
      const trackId =
        typeof playback.trackId === "string" && playback.trackId.length > 0
          ? playback.trackId
          : null;
      const positionSeconds =
        typeof playback.positionSeconds === "number" &&
        Number.isFinite(playback.positionSeconds) &&
        playback.positionSeconds >= 0
          ? playback.positionSeconds
          : 0;

      return {
        version: 4,
        ui: {
          screen: screen === "search" && !query.trim() ? "library" : screen,
          showAudioQuality,
          qualityIndicator,
          bigscreenQualityIndicator,
          hideBigscreenControls,
          theme,
          playbackBarStyle,
          librarySidebarStyle,
          reduceMotion,
          simplifiedAnimations,
          animateSwirl,
          lyricMotion,
          maxAnimationFps,
          autoSyncLyrics,
          lyricsOffsetMs,
          playerView,
          navigation,
          playlistGroups,
          playlistPickerGroups,
          playlistOrder,
          servicePlaylistVisibility,
          libraryStatsPlaylists,
          trackColumns,
          hiddenTrackColumns,
          shortcuts,
        },
        search: { query, provider: "all" },
        playback: { trackId, positionSeconds },
      };
    }
    case 4: {
      const search = isRecord(value.search) ? value.search : {};
      const query = typeof search.query === "string" ? search.query : "";
      const provider = isSearchProvider(search.provider)
        ? search.provider
        : defaultPreferences.search.provider;
      const playback = isRecord(value.playback) ? value.playback : {};
      const trackId =
        typeof playback.trackId === "string" && playback.trackId.length > 0
          ? playback.trackId
          : null;
      const positionSeconds =
        typeof playback.positionSeconds === "number" &&
        Number.isFinite(playback.positionSeconds) &&
        playback.positionSeconds >= 0
          ? playback.positionSeconds
          : 0;

      return {
        version: 4,
        ui: {
          screen: screen === "search" && !query.trim() ? "library" : screen,
          showAudioQuality,
          qualityIndicator,
          bigscreenQualityIndicator,
          hideBigscreenControls,
          theme,
          playbackBarStyle,
          librarySidebarStyle,
          reduceMotion,
          simplifiedAnimations,
          animateSwirl,
          lyricMotion,
          maxAnimationFps,
          autoSyncLyrics,
          lyricsOffsetMs,
          playerView,
          navigation,
          playlistGroups,
          playlistPickerGroups,
          playlistOrder,
          servicePlaylistVisibility,
          libraryStatsPlaylists,
          trackColumns,
          hiddenTrackColumns,
          shortcuts,
        },
        search: { query, provider },
        playback: { trackId, positionSeconds },
      };
    }
    default:
      return defaultPreferences;
  }
}

function loadLocalPreferences(restoreLegacyScreen = true): AppPreferences {
  try {
    const savedPreferences = getPersistentItem(preferencesKey) ?? getPersistentItem("ambra.preferences");
    if (savedPreferences !== null) {
      return migratePreferences(JSON.parse(savedPreferences));
    }

    const legacyScreen = restoreLegacyScreen ? getPersistentItem(legacyScreenKey) : null;
    if (isAppScreen(legacyScreen)) {
      removePersistentItem(legacyScreenKey);
      return {
        ...defaultPreferences,
        ui: { ...defaultPreferences.ui, screen: legacyScreen },
        search: { ...defaultPreferences.search },
        playback: { ...defaultPreferences.playback },
      };
    }
  } catch (error) {
    console.warn("Could not load saved preferences:", error);
  }

  return defaultPreferences;
}

/** Read the local palette while the rest of the app state is still loading. */
export function loadTheme(): Theme {
  return loadLocalPreferences(false).ui.theme;
}

export function loadReduceMotion(): boolean {
  return loadLocalPreferences(false).ui.reduceMotion;
}

/**
 * Where this device left off, kept on it alone: another device opening the same server starts
 * where it left off, not here. Settings and playback remain owned by this device.
 */
function withDeviceView(preferences: AppPreferences): AppPreferences {
  try {
    const saved = localStorage.getItem(deviceViewKey);
    if (saved === null) return preferences;
    const view = migratePreferences(JSON.parse(saved));
    const { screen, playerView, navigation, playlistGroups } = view.ui;
    return { ...preferences, ui: { ...preferences.ui, screen, playerView, navigation, playlistGroups }, search: view.search };
  } catch {
    return preferences;
  }
}

/** Settings another device just changed, under this device's own view of the app. */
export function withSyncedSettings(current: AppPreferences): AppPreferences {
  const { screen, playerView, navigation, playlistGroups } = current.ui;
  return { ...current, ui: { ...loadLocalPreferences().ui, screen, playerView, navigation, playlistGroups } };
}

export function loadPreferences(): AppPreferences {
  const preferences = withDeviceView(loadLocalPreferences());
  const playback = JSON.parse(getPersistentItem(playbackKey) ?? "null") as AppPreferences["playback"] | null;
  return { ...preferences, playback: playback ?? { ...defaultPreferences.playback } };
}

/** Saves everything but playback, which follows the clock through savePlayback instead. */
export function savePreferences(preferences: AppPreferences) {
  try {
    const { version, search } = preferences;
    const { screen, playerView, navigation, playlistGroups, ...settings } = preferences.ui;
    setPersistentItem(preferencesKey, JSON.stringify({ version, ui: settings }));
    setPersistentItem(deviceViewKey, JSON.stringify({ version, ui: { screen, playerView, navigation, playlistGroups }, search }));
  } catch (error) {
    console.warn("Could not save preferences:", error);
  }
}

export function savePlayback(playback: AppPreferences["playback"]) {
  try {
    setPersistentItem(playbackKey, JSON.stringify(playback));
  } catch (error) {
    console.warn("Could not save playback:", error);
  }
}
