import { ArrowIcon } from "../design-system/ArrowIcon";
import type { LyricsAvailability } from "../hooks/useLyricsAvailability";
import type { AppScreen } from "../utils/preferences";
import { useLens } from "../hooks/useLens";
import { canUseWindowDragRegion, desktopPlatform } from "../utils/windowChrome";
import "./AppChrome.css";
import "../App.css";

type AppChromeProps = {
  currentScreen: AppScreen;
  /** The selected cover or lyrics view. The queue has its own toggle. */
  playerView: "bigscreen" | "lyrics" | null;
  lyricsAvailability: LyricsAvailability;
  isFullscreen: boolean | null;
  canGoBack: boolean;
  canGoForward: boolean;
  onNavigate: (direction: "back" | "forward") => void;
  onExit?: () => void;
  onSelectPlayerView: (screen: "bigscreen" | "lyrics") => void;
};

const playerViews = [
  { screen: "bigscreen", label: "Album art", icon: "/album-fill.svg" },
  { screen: "lyrics", label: "Lyrics", icon: "/lyrics-fill.svg" },
] as const;
const directions = [
  { direction: "back", label: "Back" },
  { direction: "forward", label: "Forward" },
] as const;

export function AppChrome({
  currentScreen,
  playerView,
  lyricsAvailability,
  isFullscreen,
  canGoBack,
  canGoForward,
  onNavigate,
  onExit,
  onSelectPlayerView,
}: AppChromeProps) {
  const { group, lens } = useLens<HTMLDivElement>('[aria-pressed="true"]');
  const isPlayerScreen =
    currentScreen === "bigscreen" || currentScreen === "lyrics";
  const canDragWindow = canUseWindowDragRegion(desktopPlatform(), isFullscreen, isPlayerScreen);
  const lyricsUnavailable = lyricsAvailability === "none" ? "No lyrics for this song" : undefined;
  const lyricsTooltip = lyricsUnavailable
    ?? (lyricsAvailability === "unsynced" ? "No synced lyrics for this song"
      : lyricsAvailability === "chosenNone" ? "No lyrics from the chosen source" : undefined);
  return (
    <>
      {canDragWindow && (isPlayerScreen
        ? <div className="bigscreenTitlebar" data-window-drag-region />
        : <div className="libraryTitlebar" data-content-layout="library" data-window-drag-region />
      )}
      {!isPlayerScreen && (
        <nav className="pageHistoryControls" aria-label="Page history" data-in-titlebar={canDragWindow || undefined}>
          {directions.map(({ direction, label }) => (
            <button key={direction} type="button" aria-label={label} data-tooltip={label} data-direction={direction}
              disabled={direction === "back" ? !canGoBack : !canGoForward}
              onClick={() => onNavigate(direction)}>
              <ArrowIcon />
            </button>
          ))}
        </nav>
      )}

      {isPlayerScreen && (
        <>
          <div className="bigscreenCtrls">
            <button
              className="bigscreenClose xContainer"
              type="button"
              onClick={onExit}
              aria-label="Close player"
            >
              <img src="/x.svg" alt="" className="bigscreenBtn" id="closeBtn" />
            </button>
            <div
              className="bigscreenViewPicker uiLensGroup"
              role="group"
              aria-label="Player view"
              ref={group}
            >
              <span ref={lens} className="uiLens" aria-hidden="true" />
              {playerViews.map((view) => (
                <button
                  key={view.label}
                  className="bigscreenViewButton"
                  type="button"
                  aria-label={view.label}
                  aria-pressed={playerView === view.screen}
                  // Choosing lyrics for a song without synced ones still takes effect from the next song that has them.
                  data-unavailable={
                    view.screen === "lyrics" && !!lyricsUnavailable
                  }
                  data-tooltip={
                    view.screen === "lyrics" ? lyricsTooltip ?? view.label : view.label
                  }
                  onClick={() => onSelectPlayerView(view.screen)}
                >
                  <img src={view.icon} alt="" className="bigscreenBtn" />
                </button>
              ))}
            </div>
          </div>
        </>
      )}

    </>
  );
}
