import { memo, useEffect, useInsertionEffect, useRef, useState, type RefObject } from "react";
import { useLyricsAvailability } from "../hooks/useLyricsAvailability";
import { useLyricsRest } from "../hooks/useLyricsRest";
import type { Track } from "../types/music";
import { hidePointer, onShortcutUsed } from "../utils/keyboardNav";
import { isPlayerMenuOpen } from "../utils/playerMenus";
import { pointerMoved } from "../utils/pointerMoved";
import type { PlaybackClock } from "../utils/playbackClock";
import { isPlayerScreen, type AppScreen, type LyricMotion, type PlayerView } from "../utils/preferences";
import { isSongEnding } from "../utils/songEnding";
import { AppChrome } from "./AppChrome";
import { AlbumArtwork, BackgroundArtwork } from "./BigscreenArtwork";
import { LyricsView } from "./LyricsView";

/** Dispatched on window to show a resting player's controls, as a pointer move would. */
export const WAKE_PLAYER_EVENT = "ambra:wake-player";

type PlayerStageProps = {
  screen: AppScreen;
  preferredView: PlayerView;
  isFullscreen: boolean | null;
  track: Track | undefined;
  clock: PlaybackClock;
  duration: number;
  playing: boolean;
  onSeek: (seconds: number) => void;
  motion: LyricMotion;
  autoSync: boolean;
  globalOffsetMs: number;
  animateSwirl: boolean;
  queueOpen: boolean;
  skipDirection: () => number;
  openedByKey: RefObject<boolean>;
  lyricsOpenedFor: string | null;
  onExit: () => void;
  onSelectView: (view: PlayerView) => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onNavigate: (direction: "back" | "forward") => void;
};

export const PlayerStage = memo(function PlayerStage({
  screen, preferredView, isFullscreen, track, clock, duration, playing, onSeek,
  motion, autoSync, globalOffsetMs, animateSwirl, queueOpen, skipDirection, openedByKey, onExit, onSelectView,
  lyricsOpenedFor, canGoBack, canGoForward, onNavigate,
}: PlayerStageProps) {
  const isPlayerView = isPlayerScreen(screen);
  // Lyrics are the chosen view, but a song without synced ones shows its cover until one with them comes back.
  const prefersLyrics = (isPlayerView ? screen : preferredView) === "lyrics";
  const lyricsAvailability = useLyricsAvailability(track, prefersLyrics);
  // A song whose chosen lyrics source has none, or whose lyrics have no timings, shows its cover
  // when lyrics carry over from another song, but opening lyrics for it still shows them.
  // While a song's lyrics are still being looked up, the layout holds where it was.
  const showLyricsRef = useRef(false);
  if (!prefersLyrics) showLyricsRef.current = false;
  else if (lyricsAvailability !== "pending") showLyricsRef.current = lyricsAvailability === "lyrics"
    || ((lyricsAvailability === "chosenNone" || lyricsAvailability === "unsynced") && lyricsOpenedFor === track?.globalId);
  const showLyrics = showLyricsRef.current;
  // The lyrics on screen; when a song has none they stay to fade out rather than vanish.
  const lyricsTrackRef = useRef(track);
  if (showLyrics) lyricsTrackRef.current = track;
  const lyricsTrack = lyricsTrackRef.current;
  // When one song's lyrics replace another's, the old view stays a moment to drift out.
  const lyricsHandoff = useRef<{ track: typeof lyricsTrack; leaving: NonNullable<typeof lyricsTrack>[] }>({ track: lyricsTrack, leaving: [] });
  // During a long instrumental ending the lyrics step aside for the cover until the pointer moves.
  // Settling back after the next song starts drifts too, as gently as the lyrics left.
  const { resting: lyricsResting, gentle: lyricsDrift } = useLyricsRest(track, clock, screen === "lyrics" && showLyrics, autoSync);
  const lyricsOnStage = showLyrics && !lyricsResting && !queueOpen;
  const coverLayout = queueOpen ? "queue" : lyricsOnStage ? "lyrics" : "center";
  // Opening the player shows its lyrics at once; switching between them and the cover fades (LyricsView.css).
  const [lyricsShown, setLyricsShown] = useState(lyricsOnStage && isPlayerView);
  const playerWasOpen = useRef(isPlayerView);
  if (lyricsShown && !(lyricsOnStage && isPlayerView)) setLyricsShown(false);
  else if (!lyricsShown && lyricsOnStage && isPlayerView && !playerWasOpen.current) setLyricsShown(true);
  useEffect(() => {
    playerWasOpen.current = isPlayerView;
    if (lyricsShown || !lyricsOnStage || !isPlayerView) return;
    // Paint the hidden state once first, so lyrics switched to fade in from behind the cover.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setLyricsShown(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [isPlayerView, lyricsOnStage, lyricsShown]);
  if (lyricsTrack?.globalId !== lyricsHandoff.current.track?.globalId) {
    const previous = lyricsHandoff.current.track;
    const leaving = lyricsHandoff.current.leaving.filter((track) => track.globalId !== lyricsTrack?.globalId);
    lyricsHandoff.current = {
      track: lyricsTrack,
      leaving: previous && lyricsShown && isPlayerView ? [...leaving, previous].slice(-2) : leaving,
    };
  }
  const leavingLyrics = lyricsHandoff.current.leaving;
  const [, settleLyricsHandoff] = useState(0);
  useEffect(() => {
    if (!leavingLyrics.length) return;
    const timer = setTimeout(() => {
      lyricsHandoff.current = { ...lyricsHandoff.current, leaving: [] };
      settleLyricsHandoff((value) => value + 1);
      // Outlasts the arriving lyrics' rise, so ending the handoff never cuts it short.
    }, 900);
    return () => clearTimeout(timer);
  }, [leavingLyrics]);

  // Idle timers read the latest duration without restarting on track changes.
  const playerDurationRef = useRef(duration);
  playerDurationRef.current = duration;
  // Before paint, so a player opened from the keyboard is never seen with its controls showing, and before
  // any layout effect measures: these root attributes restyle the whole page, which would then happen twice.
  useInsertionEffect(() => {
    const root = document.documentElement;
    if (!isPlayerView) {
      root.removeAttribute("data-bigscreen-idle");
      return;
    }

    let idleTimer: ReturnType<typeof setTimeout>;
    // The controls fade out after a song's change, never into it.
    const becomeIdle = () => {
      if (isPlayerMenuOpen()) markActive();
      else if (isSongEnding(clock.get(), playerDurationRef.current)) idleTimer = setTimeout(becomeIdle, 500);
      else root.setAttribute("data-bigscreen-idle", "true");
    };
    const markActive = () => {
      root.removeAttribute("data-bigscreen-idle");
      clearTimeout(idleTimer);
      idleTimer = setTimeout(becomeIdle, 10_000);
    };

    // Only a real move wakes the controls, not the page shifting under a still pointer.
    const onPointerMove = (event: PointerEvent) => {
      if (pointerMoved(event)) markActive();
    };

    let snapFrame = 0;
    if (openedByKey.current) {
      // Already put away rather than fading out; the fades start once the pointer moves.
      root.setAttribute("data-bigscreen-snap", "");
      root.setAttribute("data-bigscreen-idle", "true");
      snapFrame = requestAnimationFrame(() => {
        snapFrame = requestAnimationFrame(() => root.removeAttribute("data-bigscreen-snap"));
      });
    } else {
      markActive();
    }
    openedByKey.current = false;
    // The player is for watching, so the pointer gets out of the way until it moves.
    hidePointer();
    window.addEventListener("pointermove", onPointerMove);
    // Captured, since a press that only closes a menu goes no further.
    window.addEventListener("pointerdown", markActive, true);
    // Also a focused control pressed from the keyboard, which may open a menu.
    window.addEventListener("click", markActive, true);
    window.addEventListener(WAKE_PLAYER_EVENT, markActive);
    const stopShortcuts = onShortcutUsed(markActive);

    return () => {
      clearTimeout(idleTimer);
      cancelAnimationFrame(snapFrame);
      root.removeAttribute("data-bigscreen-snap");
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", markActive, true);
      window.removeEventListener("click", markActive, true);
      stopShortcuts();
      window.removeEventListener(WAKE_PLAYER_EVENT, markActive);
      root.removeAttribute("data-bigscreen-idle");
    };
  }, [isPlayerView, clock, openedByKey]);

  return (
    <>
      <AppChrome
        currentScreen={screen}
        playerView={queueOpen ? null : showLyrics ? "lyrics" : "bigscreen"}
        lyricsAvailability={lyricsAvailability}
        isFullscreen={isFullscreen}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onNavigate={onNavigate}
        onExit={onExit}
        onSelectPlayerView={onSelectView}
      />

      {(track || isPlayerView) && (
        <div className="playerStage" data-open={isPlayerView} data-queue-open={queueOpen || undefined}
          data-lyrics-open={lyricsOnStage || undefined} data-lyrics-drift={lyricsDrift || undefined}>
          <BackgroundArtwork track={track} active={isPlayerView} animate={animateSwirl}
            playing={playing} />
          {isPlayerView && [
            ...leavingLyrics.map((track) => ({ track, leaving: true })),
            ...(lyricsTrack ? [{ track: lyricsTrack, leaving: false }] : []),
          ].map(({ track, leaving }) => <LyricsView key={track.globalId}
            track={track} clock={clock} playing={playing} onSeek={onSeek}
            motion={motion} autoSync={autoSync} globalOffsetMs={globalOffsetMs}
            shown={!leaving && lyricsShown} resting={!leaving && lyricsDrift} leaving={leaving} covered={leaving && lyricsShown} arriving={!leaving && leavingLyrics.length > 0} />)}
        </div>
      )}
      {(track || isPlayerView) && (
        <AlbumArtwork
          track={track}
          active={isPlayerView}
          layout={coverLayout}
          resting={lyricsDrift}
          direction={skipDirection}
          paused={!playing}
        />
      )}

    </>
  );
});
