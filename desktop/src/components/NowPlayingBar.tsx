import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import type { BrowseEntity } from "../utils/browse";
import type { AudioDeckController } from "../hooks/useAudioPlayer";
import type { AudioQuality, Track } from "../types/music";
import type { PlaybackClock } from "../utils/playbackClock";
import type { PlaybackBarStyle, QualityIndicator } from "../utils/preferences";
import "./NowPlayingBar.css";
import { AudioDecks } from "./AudioDecks";
import { PlaybackProgress } from "./PlaybackProgress";
import type { QueueStep } from "../hooks/useQueueStep";
import { PlayerControls, type PlaybackOptions } from "./PlayerControls";
import { SongInfo } from "./SongInfo";
import { ExtraCtrls } from "./ExtraCtrls.tsx";
import { QualityLight } from "./QualityLight";
import { TrackArtwork } from "./TrackArtwork";
import { cancelMotion, expressiveMotion, motion } from "../utils/motion";
import { lowGraphics } from "../utils/graphicsTier";
import { reducedMotion } from "../utils/reducedMotion";
import { useConnectPlaybackOptions } from "../hooks/useConnectPlaybackOptions";
import { preloadIcons } from "../utils/iconPreload";

preloadIcons();

type PlayerBarVariant = "expanded" | "compact";

/** An output dropping off the network is news rather than a fault (server: "… is offline"). */
const OFFLINE = /\bis offline$/;

function PlaybackErrorPill({ error }: { error: string }) {
  const [dismissed, setDismissed] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");

  const copyError = async () => {
    try {
      await navigator.clipboard.writeText(error);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

  if (dismissed) return null;
  const notice = OFFLINE.test(error);

  return (
    <div className={notice ? "playbackError playbackNotice uiFeedbackPill" : "playbackError"} role={notice ? "status" : "alert"}>
      {notice ? <span className="playbackNoticeText" title={error}>{error}</span> : <button
        type="button"
        className="playbackErrorCopy"
        onClick={copyError}
        aria-label={`Copy playback error: ${error}`}
        title={`${error}\nClick to copy full error details`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 3.5v-1a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1" />
        </svg>
        <span>{copyStatus === "copied" ? "Error copied" : copyStatus === "failed" ? "Copy failed · Retry" : error}</span>
      </button>}
      <button
        type="button"
        className="playbackErrorDismiss"
        onClick={() => setDismissed(true)}
        aria-label={notice ? "Dismiss" : "Dismiss playback error"}
        title="Dismiss"
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="m3 3 6 6m0-6-6 6" />
        </svg>
      </button>
    </div>
  );
}

type NowPlayingBarProps = {
  variant: PlayerBarVariant;
  compactStyle: PlaybackBarStyle;
  onOpenEntity: (entity: BrowseEntity) => void;
  songMenu?: ComponentProps<typeof SongInfo>["menu"];
  track: Track | undefined;
  audioQuality?: AudioQuality | null;
  showAudioQuality?: boolean;
  qualityIndicator: QualityIndicator;
  onQualityIndicatorChange: (type: QualityIndicator) => void;
  /** In Big Screen, the transport leaves with the other controls. */
  hideControls?: boolean;
  clock: PlaybackClock;
  duration: number;
  isPlaying: boolean;
  previousActivation: number;
  nextActivation: number;
  playbackError?: string | null;
  /** Other notices, stacked above the playback error in its place over the bar. */
  toasts?: ReactNode;
  audioDecks: AudioDeckController;
  onPrevious: () => void;
  onTogglePlayback: () => void | Promise<void>;
  onNext: () => void;
  playbackOptions?: PlaybackOptions;
  /** Null while a service's own devices are linked without an active device. */
  connectDeviceId?: string | null;
  canGoBack: boolean;
  /** How the queue got to the song, for the progress bar. */
  queueStep?: QueueStep | null;
  canSkip: boolean;
  canSeek?: boolean;
  canTogglePlayback?: boolean;
  onSeek: (time: number) => void;
  onOpenBigscreen?: () => void;
  onToggleQueue?: () => void;
  queueSidebarOpen?: boolean;
  /** 1 when the player moved forward, -1 when it went back; the next song slides in from that side. */
  direction?: () => number;
};

/** Playing was asked for but no sound has come yet, for long enough to be worth saying. */
function useBuffering(clock: PlaybackClock, playing: boolean) {
  const waiting = !useSyncExternalStore(clock.subscribe, clock.running) && playing;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!waiting) { setShown(false); return; }
    const timer = setTimeout(() => setShown(true), 400);
    return () => clearTimeout(timer);
  }, [waiting]);
  return waiting && shown;
}

export function NowPlayingBar({
  variant,
  compactStyle,
  onOpenEntity,
  songMenu,
  track,
  audioQuality,
  showAudioQuality = false,
  qualityIndicator,
  onQualityIndicatorChange,
  hideControls = false,
  onOpenBigscreen,
  clock,
  duration,
  isPlaying,
  previousActivation,
  nextActivation,
  playbackError,
  toasts,
  audioDecks,
  onPrevious,
  onTogglePlayback,
  onNext,
  playbackOptions,
  connectDeviceId,
  canGoBack,
  queueStep,
  canSkip,
  canSeek = true,
  canTogglePlayback = true,
  onSeek,
  onToggleQueue,
  queueSidebarOpen,
  direction,
}: NowPlayingBarProps) {
  const isEmpty = track === undefined;
  const showPlaybackOptions = compactStyle === "familiar";
  const defaultBar = variant === "compact" && showPlaybackOptions;
  const onConnect = connectDeviceId !== undefined;
  const connectOptions = useConnectPlaybackOptions(showPlaybackOptions && onConnect, connectDeviceId ?? null);
  const options = onConnect ? connectOptions : playbackOptions;
  const error = connectOptions.error ?? playbackError;
  const qualityLight = track && showAudioQuality
    ? <QualityLight track={track} audioQuality={audioQuality} type={qualityIndicator} onTypeChange={onQualityIndicatorChange} /> : null;
  const lightBesideVolume = defaultBar && qualityIndicator === "simplified";

  const buffering = useBuffering(clock, isPlaying && !isEmpty && !error);

  // A new song's details ease in from the side the player moved towards, the way the big
  // cover does. Only what actually changed moves: the next song on the same album slides in
  // its title, while the album, artist and cover it shares stay put.
  const bar = useRef<HTMLDivElement>(null);
  const shownSong = useRef(track);
  useLayoutEffect(() => {
    const previous = shownSong.current;
    if (previous?.globalId === track?.globalId) return;
    shownSong.current = track;
    if (!bar.current || !track || reducedMotion() || lowGraphics()) return;
    const step = direction?.() ?? 1;
    const expressive = expressiveMotion();
    const arrive = [
      // Never from nothing: the old details are gone already, and a title at 0 leaves frames with none.
      { opacity: 0.6, transform: `translateX(${step * (expressive ? 14 : 6)}px)` },
      { opacity: 1, transform: "none" },
    ];
    const artists = (song: Track | undefined) => song?.artists.map((artist) => artist.name).join(", ") ?? song?.artist;
    const changed: [string, boolean][] = [
      [".songNameRow", previous?.name !== track?.name],
      ["#albumName", previous?.album !== track?.album],
      ["#artistName", artists(previous) !== artists(track)],
      // The whole thumbnail moves, not just its image, so its white backing never shows around a shrunken cover.
      ["#compactArtwork", previous?.cover !== track?.cover],
    ];
    const animations = changed.flatMap(([selector, differs]) => {
      const element = bar.current?.querySelector(selector);
      return element && differs ? [element.animate(arrive, expressive ? motion.smooth : motion.panel)] : [];
    });
    return () => animations.forEach(cancelMotion);
  }, [track?.globalId, direction]);

  return (
    <div id="bottomInfoBar" ref={bar} data-variant={variant} data-paused={!isPlaying || undefined} data-compact-style={variant === "compact" ? compactStyle : undefined}
      data-hides-controls={(hideControls && variant === "expanded") || undefined}>
      <div className="bottomInfoBarSurface" aria-hidden="true" />
      <AudioDecks controller={audioDecks} />
      <div className="playerToasts">
        {toasts}
        {error && (
          <PlaybackErrorPill key={JSON.stringify([track?.globalId, error])} error={error} />
        )}
      </div>
      {/* Kept while the player is open, so its image is already decoded when the bar returns to compact. */}
      <button
        id="compactArtwork"
        type="button"
        onClick={onOpenBigscreen}
        aria-label="Open bigscreen player"
        disabled={isEmpty}
        inert={variant !== "compact"}
      >
        {track ? (
          <TrackArtwork track={track} alt="" loading="eager" fetchPriority="high" holdPrevious />
        ) : (
          <img src="/ambraIcon.svg" alt="" />
        )}
      </button>
      <SongInfo track={track} onOpenEntity={onOpenEntity} menu={songMenu} />
      <div id="playbackCluster">
        <PlayerControls
          desktop
          isPlaying={isPlaying}
          buffering={buffering}
          previousActivation={expressiveMotion() ? previousActivation : undefined}
          nextActivation={expressiveMotion() ? nextActivation : undefined}
          onPrevious={onPrevious}
          onTogglePlayback={onTogglePlayback}
          onNext={onNext}
          options={showPlaybackOptions ? options : undefined}
          disabled={isEmpty}
          canGoBack={canGoBack}
          canSkip={canSkip}
          canTogglePlayback={canTogglePlayback}
        />
        <div className="playbackReadout">
          <PlaybackProgress
            clock={clock}
            duration={duration}
            isPlaying={isPlaying}
            onSeek={onSeek}
            disabled={isEmpty || !canSeek}
            songKey={track?.globalId}
            queueStep={queueStep}
          />
          {!lightBesideVolume && qualityLight}
        </div>
      </div>
      <div id="extraCtrlsCluster">
        {lightBesideVolume && qualityLight}
        <ExtraCtrls onToggleQueue={onToggleQueue} queueSidebarOpen={queueSidebarOpen}
          queuePanelId={variant === "expanded" ? "bigscreenQueue" : "playbackSidebar"} />
      </div>
    </div>
  );
}
