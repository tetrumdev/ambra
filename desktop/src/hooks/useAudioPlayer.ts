import { expressiveMotion } from "../utils/motion";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent,
} from "react";
import type { MediaPlayerClass } from "dashjs";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { flushSync } from "react-dom";
import type { AudioQuality, Deck, Track } from "../types/music";
import { canAttemptPlayback } from "../utils/playbackReadiness";
import {
  nativeAudioSource,
  trackForNativeAudioAdvance,
  trackForNativeAudioStatus,
} from "../utils/nativeAudioSource";
import { trackPosition } from "../utils/trackOrder";
import { playbackRestore } from "../utils/playbackRestore";
import { acceptsPlaybackShortcut, acceptsPlayPauseShortcut } from "../utils/keyboard";
import { matchesShortcut } from "../utils/shortcuts";
import { NativePlaybackCommands } from "../utils/nativePlaybackCommands";
import { createPlaybackClock, type PlaybackClock } from "../utils/playbackClock";
import { onWindowResume } from "../utils/windowResume";

export type AudioDeckController = {
  firstAudioRef: RefObject<HTMLAudioElement | null>;
  secondAudioRef: RefObject<HTMLAudioElement | null>;
  onLoadedMetadata: (
    deck: Deck,
    event: SyntheticEvent<HTMLAudioElement>,
  ) => void;
  onDurationChange: (
    deck: Deck,
    event: SyntheticEvent<HTMLAudioElement>,
  ) => void;
  onTimeUpdate: (deck: Deck, event: SyntheticEvent<HTMLAudioElement>) => void;
  onCanPlay: (deck: Deck) => void;
  onPlaying: (deck: Deck) => void;
  onPause: (deck: Deck) => void;
  onWaiting: (deck: Deck) => void;
  onEnded: (deck: Deck) => void;
};

/** How far Left and Right seek. */
const SEEK_STEP_SECONDS = 5;

export type AudioPlayer = {
  currentTrack: Track | undefined;
  audioQuality: AudioQuality | null;
  clock: PlaybackClock;
  duration: number;
  isPlaying: boolean;
  previousActivation: number;
  nextActivation: number;
  playbackError: string | null;
  isSessionRestored: boolean;
  togglePlayback: () => Promise<void>;
  previous: () => void;
  next: () => void;
  seek: (time: number) => void;
  audioDecks: AudioDeckController;
  playTrack: (trackId: string, preparedTrack?: Track) => void;
  clear: () => void;
  /** Finish this controller’s pending commands before another owner uses the audio engine. */
  release: () => Promise<void>;
  /** Puts this player's own song back in the engine, paused where it was, after another device used it. */
  reclaim: () => void;
};

type InitialPlayback = {
  trackId: string | null;
  positionSeconds: number;
};

export type AudioQueueNavigation = {
  next: () => Track | undefined;
  completeCurrent: () => Track | undefined;
  repeatTrack?: boolean;
  previous: () => Track | undefined;
  peekNext: () => Track | undefined;
  nextTrack: Track | undefined;
};

type NativeAudioStatus = {
  currentSource: string | null;
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  buffering: boolean;
  ended: boolean;
  error: string | null;
  audioQuality: AudioQuality | null;
};

/** How often a paused native engine is read while nothing has been asked of it. */
const NATIVE_IDLE_READ_MS = 1000;
/** Only skip the status read while a recent sample rules out a gapless handoff. */
const NATIVE_SKIP_SAMPLE_MS = 350;
const NATIVE_HANDOFF_MARGIN_SECONDS = 1.5;

export function useAudioPlayer(
  tracks: Track[],
  initialPlayback: InitialPlayback,
  queueNavigation: AudioQueueNavigation,
  onTrackPlayed: (track: Track) => void,
  /** False holds back restoring the saved song, as `useQueue`'s `ready` does. */
  restoreReady = true,
): AudioPlayer {
  const firstAudioRef = useRef<HTMLAudioElement>(null);
  const secondAudioRef = useRef<HTMLAudioElement>(null);
  const tracksRef = useRef<Track[]>(tracks);
  const activeDeckRef = useRef<Deck>(0);
  const deckGenerationsRef = useRef<[number, number]>([0, 0]);
  const currentTrackIdRef = useRef<string | null>(null);
  const nativePlayIntentRef = useRef(false);
  const releasedRef = useRef(false);
  const nativeCommandsRef = useRef(new NativePlaybackCommands(invoke));
  const initialPlaybackRef = useRef(initialPlayback);
  const restoreStartedRef = useRef(false);
  const queueNavigationRef = useRef(queueNavigation);
  const nextToPreload = useCallback(() => queueNavigationRef.current.repeatTrack ? undefined : queueNavigationRef.current.peekNext(), []);
  const completeTrack = useCallback(() => {
    if (!queueNavigationRef.current.repeatTrack) return queueNavigationRef.current.completeCurrent();
    return tracksRef.current[trackPosition(tracksRef.current, currentTrackIdRef.current)];
  }, []);
  const pendingRestoreTimeRef = useRef<number | null>(null);
  const pendingPlaybackDeckRef = useRef<Deck | null>(null);
  const lastRemoteActionRef = useRef({ action: "", timestamp: 0 });
  const deckPlaybackKindsRef = useRef<Array<Track["playbackKind"] | null>>([
    null,
    null,
  ]);
  const dashPlayersRef = useRef<Array<MediaPlayerClass | null>>([null, null]);
  const nativeLoadGenerationRef = useRef(0);
  const nativeReadyGenerationRef = useRef<number | null>(null);
  const nativeSkipSample = useRef<{ generation: number; revision: number; safeUntil: number } | null>(null);
  const reportedPlayRef = useRef(false);
  const onTrackPlayedRef = useRef(onTrackPlayed);
  onTrackPlayedRef.current = onTrackPlayed;

  const reportPlay = useCallback(() => {
    if (reportedPlayRef.current) return;
    const track = tracksRef.current[trackPosition(tracksRef.current, currentTrackIdRef.current)];
    if (!track) return;
    reportedPlayRef.current = true;
    onTrackPlayedRef.current(track);
  }, []);

  const [previousActivation, setPreviousActivation] = useState(0);
  const [nextActivation, setNextActivation] = useState(0);
  const [currentTrackId, setCurrentTrackId] = useState<string | null>(null);
  const [clock] = useState(createPlaybackClock);
  const setCurrentTime = clock.set;
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [isSessionRestored, setIsSessionRestored] = useState(false);
  const [nativeQuality, setNativeQuality] = useState<{
    source: string;
    quality: AudioQuality;
  } | null>(null);

  tracksRef.current = tracks;
  queueNavigationRef.current = queueNavigation;
  const usesNativeAudio = isTauri();
  const currentTrack = tracks[trackPosition(tracks, currentTrackId)];

  const audioForDeck = useCallback(
    (deck: Deck) =>
      deck === 0 ? firstAudioRef.current : secondAudioRef.current,
    [],
  );

  const activeAudio = useCallback(
    () => audioForDeck(activeDeckRef.current),
    [audioForDeck],
  );

  useEffect(() => {
    if (usesNativeAudio) return;
    // The browser exposes its media clock directly, including buffering and seeks.
    const interpolated = clock.getSmooth;
    clock.getSmooth = () => activeAudio()?.currentTime ?? clock.get();
    return () => { clock.getSmooth = interpolated; };
  }, [clock, activeAudio, usesNativeAudio]);

  const runRemoteAction = useCallback((action: string, handler: () => void) => {
    const timestamp = performance.now();
    const previous = lastRemoteActionRef.current;
    if (previous.action === action && timestamp - previous.timestamp < 300) {
      return;
    }

    lastRemoteActionRef.current = { action, timestamp };
    handler();
  }, []);

  const releaseDeck = useCallback(
    (deck: Deck) => {
      deckGenerationsRef.current[deck]++;
      if (pendingPlaybackDeckRef.current === deck) {
        pendingPlaybackDeckRef.current = null;
      }

      const dashPlayer = dashPlayersRef.current[deck];
      if (dashPlayer) {
        dashPlayer.reset();
        dashPlayersRef.current[deck] = null;
      }

      const audio = audioForDeck(deck);
      if (!audio) return;
      audio.pause();
      audio.removeAttribute("src");
      delete audio.dataset.trackId;
      deckPlaybackKindsRef.current[deck] = null;
    },
    [audioForDeck],
  );

  const clearPlayback = useCallback(() => {
    clock.setRunning(false);
    setNativeQuality(null);
    setPlaybackError(null);
    restoreStartedRef.current = true;
    nativeLoadGenerationRef.current += 1;
    nativeReadyGenerationRef.current = null;
    currentTrackIdRef.current = null;
    nativePlayIntentRef.current = false;
    pendingRestoreTimeRef.current = null;
    pendingPlaybackDeckRef.current = null;
    if (usesNativeAudio) {
      void nativeCommandsRef.current.run("queue_native_audio", { source: null })
        .catch(error => console.warn("Could not clear native queue:", error));
      void nativeCommandsRef.current.run("pause_native_audio")
        .catch(error => console.warn("Could not stop native playback:", error));
    }
    releaseDeck(0);
    releaseDeck(1);
    setCurrentTrackId(null);
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setIsSessionRestored(true);
  }, [releaseDeck, usesNativeAudio]);

  const prepareDeck = useCallback(
    (deck: Deck, trackIndex: number) => {
      const audio = audioForDeck(deck);
      const track = tracksRef.current[trackIndex];

      if (!audio || !track) return;
      if (audio.dataset.trackId === track.globalId) return;

      releaseDeck(deck);
      audio.dataset.trackId = track.globalId;
      if (usesNativeAudio) return;
      deckPlaybackKindsRef.current[deck] = track.playbackKind;

      if (track.playbackKind === "dash") {
        const generation = deckGenerationsRef.current[deck];
        void import("dashjs").then(({ MediaPlayer }) => {
          if (deckGenerationsRef.current[deck] !== generation) return;
          const dashPlayer = MediaPlayer().create();
          dashPlayersRef.current[deck] = dashPlayer;
          dashPlayer.initialize(audio, track.audio, false);
        }).catch(error => console.error("Could not load browser DASH playback:", error));
      } else {
        audio.src = track.audio;
        audio.load();
      }
    },
    [audioForDeck, releaseDeck, usesNativeAudio],
  );

  const loadNativeTrack = useCallback(
    (track: Track, positionSeconds: number, autoplay: boolean) => {
      if (releasedRef.current) return;
      const nextTrack = nextToPreload();
      const loadGeneration = nativeLoadGenerationRef.current + 1;
      nativeLoadGenerationRef.current = loadGeneration;
      setNativeQuality(null);
      nativeReadyGenerationRef.current = null;
      nativePlayIntentRef.current = autoplay;
      setPlaybackError(null);

      void nativeCommandsRef.current.run("load_native_audio", {
        source: nativeAudioSource(track),
        nextSource: nextTrack ? nativeAudioSource(nextTrack) : null,
        positionSeconds,
        autoplay,
      })
        .then(() => {
          if (nativeLoadGenerationRef.current !== loadGeneration) return;
          nativeReadyGenerationRef.current = loadGeneration;
          setIsSessionRestored(true);
        })
        .catch((error) => {
          if (nativeLoadGenerationRef.current !== loadGeneration) return;
          nativeReadyGenerationRef.current = loadGeneration;
          nativePlayIntentRef.current = false;
          setPlaybackError(String(error));
          setIsPlaying(false);
          setIsSessionRestored(true);
          console.error("Could not load native audio:", error);
        });
    },
    [nextToPreload],
  );

  const acceptNativeAdvance = useCallback((currentSource: string | null) => {
    if (releasedRef.current) return false;
    const advancedTrack = trackForNativeAudioAdvance(
      queueNavigationRef.current.peekNext(),
      currentSource,
    );
    if (!advancedTrack) return false;

    const committedTrack = queueNavigationRef.current.next();
    if (committedTrack?.globalId !== advancedTrack.globalId) return false;

    currentTrackIdRef.current = advancedTrack.globalId;
    reportedPlayRef.current = false;
    setCurrentTrackId(advancedTrack.globalId);
    setCurrentTime(0);
    setDuration(advancedTrack.durationSeconds);

    const followingTrack = nextToPreload();
    void nativeCommandsRef.current.run("queue_native_audio", {
      source: followingTrack ? nativeAudioSource(followingTrack) : null,
      expectedSource: nativeAudioSource(advancedTrack),
    }).catch((error) =>
      console.warn("Could not preload the next native track:", error),
    );
    return true;
  }, [nextToPreload]);

  const requestDeckPlayback = useCallback(
    (deck: Deck) => {
      const audio = audioForDeck(deck);
      if (!audio || deck !== activeDeckRef.current) return;

      pendingPlaybackDeckRef.current = deck;
      if (
        !canAttemptPlayback(
          deckPlaybackKindsRef.current[deck],
          audio.readyState,
        )
      ) {
        return;
      }

      void audio.play().catch((error) => {
        if (pendingPlaybackDeckRef.current === deck) {
          console.debug("Playback is waiting for media readiness:", error);
        }
      });
    },
    [audioForDeck],
  );

  const switchToTrack = useCallback(
    (requestedIndex: number, shouldPlay: boolean) => {
      if (releasedRef.current) return;
      const library = tracksRef.current;
      if (library.length === 0) return;

      pendingRestoreTimeRef.current = null;

      const targetIndex = requestedIndex;
      const targetTrack = library[targetIndex];
      if (!targetTrack) return;
      restoreStartedRef.current = true;
      reportedPlayRef.current = false;

      if (usesNativeAudio) {
        clock.setRunning(false);
        currentTrackIdRef.current = targetTrack.globalId;
        setCurrentTrackId(targetTrack.globalId);
        setCurrentTime(0);
        setDuration(targetTrack.durationSeconds);
        setIsPlaying(shouldPlay);
        setIsSessionRestored(false);
        loadNativeTrack(targetTrack, 0, shouldPlay);
        return;
      }

      const outgoingDeck = activeDeckRef.current;
      const incomingDeck: Deck = outgoingDeck === 0 ? 1 : 0;
      const outgoingAudio = audioForDeck(outgoingDeck);
      const incomingAudio = audioForDeck(incomingDeck);

      if (!outgoingAudio || !incomingAudio) return;

      // Sequential changes use the deck that was preloaded in advance.
      prepareDeck(incomingDeck, targetIndex);

      outgoingAudio.pause();
      outgoingAudio.currentTime = 0;
      activeDeckRef.current = incomingDeck;
      currentTrackIdRef.current = targetTrack.globalId;

      setCurrentTrackId(targetTrack.globalId);
      setCurrentTime(0);
      setDuration(
        Number.isFinite(incomingAudio.duration) ? incomingAudio.duration : 0,
      );
      setIsPlaying(false);

      if (shouldPlay) {
        requestDeckPlayback(incomingDeck);
      }

      const followingTrack = nextToPreload();
      const followingIndex = followingTrack
        ? trackPosition(library, followingTrack.globalId)
        : -1;
      if (followingIndex >= 0) prepareDeck(outgoingDeck, followingIndex);
      else releaseDeck(outgoingDeck);
    },
    [
      audioForDeck,
      loadNativeTrack,
      nextToPreload,
      prepareDeck,
      releaseDeck,
      requestDeckPlayback,
      usesNativeAudio,
    ],
  );

  const seek = useCallback(
    (time: number) => {
      if (releasedRef.current) return;
      if (usesNativeAudio) {
        setCurrentTime(time);
        void nativeCommandsRef.current.run("seek_native_audio", { positionSeconds: time }).catch(
          (error) => console.warn("Could not seek native audio:", error),
        );
        return;
      }

      const deck = activeDeckRef.current;
      const audio = activeAudio();
      if (!audio) return;

      const shouldContinue =
        !audio.paused || pendingPlaybackDeckRef.current === deck;
      audio.currentTime = time;
      setCurrentTime(time);
      if (shouldContinue) requestDeckPlayback(deck);
    },
    [activeAudio, requestDeckPlayback, usesNativeAudio],
  );

  const playActive = useCallback(() => {
    if (releasedRef.current) return;
    if (usesNativeAudio) {
      nativePlayIntentRef.current = true;
      setPlaybackError(null);
      setIsPlaying(true);
      void nativeCommandsRef.current.run("play_native_audio").catch((error) => {
        nativePlayIntentRef.current = false;
        setIsPlaying(false);
        setPlaybackError(String(error));
        console.warn("Could not play native audio:", error);
      });
      return;
    }
    requestDeckPlayback(activeDeckRef.current);
  }, [requestDeckPlayback, usesNativeAudio]);

  const pauseActive = useCallback(() => {
    if (releasedRef.current) return;
    if (usesNativeAudio) {
      clock.setRunning(false);
      nativePlayIntentRef.current = false;
      setIsPlaying(false);
      void nativeCommandsRef.current.run("pause_native_audio").catch((error) =>
        console.warn("Could not pause native audio:", error),
      );
      return;
    }
    pendingPlaybackDeckRef.current = null;
    activeAudio()?.pause();
  }, [activeAudio, usesNativeAudio]);

  const stopPlayback = useCallback(() => {
    pauseActive();
    clearPlayback();
  }, [clearPlayback, pauseActive]);

  const togglePlayback = useCallback(async () => {
    if (usesNativeAudio) {
      if (nativePlayIntentRef.current) pauseActive();
      else playActive();
      return;
    }

    const deck = activeDeckRef.current;
    const audio = activeAudio();
    if (!audio) return;

    if (!audio.paused) {
      pendingPlaybackDeckRef.current = null;
      audio.pause();
      return;
    }

    requestDeckPlayback(deck);
  }, [
    activeAudio,
    pauseActive,
    playActive,
    requestDeckPlayback,
    usesNativeAudio,
  ]);

  const playTrack = useCallback(
    (trackId: string, preparedTrack?: Track) => {
      if (preparedTrack) {
        const preparedIndex = trackPosition(
          tracksRef.current,
          preparedTrack.globalId,
        );
        tracksRef.current = preparedIndex < 0
          ? [...tracksRef.current, preparedTrack]
          : tracksRef.current.map((track, index) =>
              index === preparedIndex ? preparedTrack : track,
            );
      }
      const trackIndex = trackPosition(tracksRef.current, trackId);
      if (trackIndex < 0) return;
      switchToTrack(trackIndex, true);
    },
    [switchToTrack],
  );

  const previous = useCallback(() => {
    if (expressiveMotion() && currentTrackIdRef.current) setPreviousActivation(activation => activation + 1);
    if (usesNativeAudio) {
      if (clock.get() > 3) {
        seek(0);
        return;
      }
      const previousTrack = queueNavigationRef.current.previous();
      if (!previousTrack) {
        seek(0);
        return;
      }
      const previousIndex = trackPosition(tracksRef.current, previousTrack.globalId);
      if (previousIndex >= 0) {
        switchToTrack(previousIndex, nativePlayIntentRef.current);
      }
      return;
    }

    const audio = activeAudio();
    if (!audio) return;

    if (audio.currentTime > 3) {
      seek(0);
      return;
    }

    const previousTrack = queueNavigationRef.current.previous();
    if (!previousTrack) {
      seek(0);
      return;
    }
    const previousIndex = trackPosition(tracksRef.current, previousTrack.globalId);
    if (previousIndex < 0) return;

    const shouldContinue =
      !audio.paused || pendingPlaybackDeckRef.current === activeDeckRef.current;
    switchToTrack(previousIndex, shouldContinue);
  }, [activeAudio, seek, switchToTrack, usesNativeAudio]);

  const next = useCallback(() => {
    if (expressiveMotion() && currentTrackIdRef.current) setNextActivation(activation => activation + 1);
    if (usesNativeAudio) {
      const advance = () => {
        const nextTrack = queueNavigationRef.current.next();
        if (!nextTrack) return;
        const nextIndex = trackPosition(tracksRef.current, nextTrack.globalId);
        if (nextIndex >= 0) switchToTrack(nextIndex, nativePlayIntentRef.current);
      };
      const sample = nativeSkipSample.current;
      if (sample && sample.generation === nativeLoadGenerationRef.current
        && nativeCommandsRef.current.acceptsStatus(sample.revision)
        && performance.now() < sample.safeUntil) {
        advance();
        return;
      }
      void (async () => {
        try {
          const playback = await invoke<NativeAudioStatus>("native_audio_status");
          const statusTrack = trackForNativeAudioStatus(
            tracksRef.current,
            currentTrackIdRef.current,
            queueNavigationRef.current.peekNext(),
            playback.currentSource,
          );
          if (statusTrack?.advanced) {
            acceptNativeAdvance(playback.currentSource);
          }
        } catch (error) {
          console.warn("Could not reconcile native audio before skipping:", error);
        }

        advance();
      })();
      return;
    }

    const nextTrack = queueNavigationRef.current.next();
    if (!nextTrack) return;
    const nextIndex = trackPosition(tracksRef.current, nextTrack.globalId);
    if (nextIndex < 0) return;

    const audio = activeAudio();
    if (!audio) return;

    const shouldContinue =
      (!audio.paused ||
        pendingPlaybackDeckRef.current === activeDeckRef.current) &&
      !audio.ended;
    switchToTrack(nextIndex, shouldContinue);
  }, [acceptNativeAdvance, activeAudio, switchToTrack, usesNativeAudio]);

  const onLoadedMetadata = useCallback(
    (deck: Deck, event: SyntheticEvent<HTMLAudioElement>) => {
      if (deck !== activeDeckRef.current) return;

      const loadedDuration = event.currentTarget.duration;
      setDuration(Number.isFinite(loadedDuration) ? loadedDuration : 0);

      const pendingRestoreTime = pendingRestoreTimeRef.current;
      if (pendingRestoreTime !== null && Number.isFinite(loadedDuration)) {
        const restoredTime = Math.min(pendingRestoreTime, loadedDuration);
        event.currentTarget.currentTime = restoredTime;
        setCurrentTime(restoredTime);
        pendingRestoreTimeRef.current = null;
      }

      setIsSessionRestored(true);
    },
    [],
  );

  const onTimeUpdate = useCallback(
    (deck: Deck, event: SyntheticEvent<HTMLAudioElement>) => {
      if (deck === activeDeckRef.current && pendingRestoreTimeRef.current === null) {
        setCurrentTime(event.currentTarget.currentTime);
      }
    },
    [],
  );

  const onDurationChange = useCallback(
    (deck: Deck, event: SyntheticEvent<HTMLAudioElement>) => {
      if (deck !== activeDeckRef.current) return;

      const updatedDuration = event.currentTarget.duration;
      if (Number.isFinite(updatedDuration)) {
        setDuration(updatedDuration);
      }
    },
    [],
  );

  const onCanPlay = useCallback(
    (deck: Deck) => {
      if (
        deck === activeDeckRef.current &&
        pendingPlaybackDeckRef.current === deck
      ) {
        requestDeckPlayback(deck);
      }
    },
    [requestDeckPlayback],
  );

  const onPlaying = useCallback((deck: Deck) => {
    if (deck === activeDeckRef.current) {
      clock.set(activeAudio()?.currentTime ?? clock.get());
      clock.setRunning(true);
      pendingPlaybackDeckRef.current = null;
      setIsPlaying(true);
      reportPlay();
    }
  }, []);

  const onPause = useCallback((deck: Deck) => {
    if (deck === activeDeckRef.current) {
      clock.setRunning(false);
      clock.set(activeAudio()?.currentTime ?? clock.get());
      setIsPlaying(false);
    }
  }, []);

  const onWaiting = useCallback((deck: Deck) => {
    if (deck === activeDeckRef.current) {
      clock.setRunning(false);
      clock.set(activeAudio()?.currentTime ?? clock.get());
    }
  }, []);

  const onEnded = useCallback(
    (deck: Deck) => {
      if (deck === activeDeckRef.current) {
        const nextTrack = completeTrack();
        if (!nextTrack) {
          clearPlayback();
          return;
        }
        const nextIndex = trackPosition(tracksRef.current, nextTrack.globalId);
        if (nextIndex >= 0) switchToTrack(nextIndex, true);
      }
    },
    [clearPlayback, completeTrack, switchToTrack],
  );

  useEffect(() => {
    if (restoreStartedRef.current || !restoreReady) return;
    const restored = playbackRestore(tracks, initialPlaybackRef.current);
    if (!restored) return;
    restoreStartedRef.current = true;
    const initialTrack = restored.track;
    const initialTrackIndex = trackPosition(tracks, initialTrack.globalId);

    activeDeckRef.current = 0;
    currentTrackIdRef.current = initialTrack.globalId;
    pendingRestoreTimeRef.current = restored.position;
    setCurrentTrackId(initialTrack.globalId);
    setCurrentTime(restored.position);
    setDuration(initialTrack.durationSeconds);
    setIsPlaying(false);
    setIsSessionRestored(false);

    releaseDeck(0);
    releaseDeck(1);

    if (usesNativeAudio) {
      pendingRestoreTimeRef.current = null;
      loadNativeTrack(initialTrack, restored.position, false);
      return;
    }

    prepareDeck(0, initialTrackIndex);
    if (tracks.length > 1) {
      prepareDeck(1, (initialTrackIndex + 1) % tracks.length);
    }
  }, [tracks, restoreReady, loadNativeTrack, prepareDeck, releaseDeck, usesNativeAudio]);

  const queuedNextTrackId = queueNavigation.repeatTrack ? null : queueNavigation.nextTrack?.globalId ?? null;
  useEffect(() => {
    if (!currentTrack || releasedRef.current) return;

    const nextTrack = nextToPreload();
    if (usesNativeAudio) {
      if (!isSessionRestored) return;
      void nativeCommandsRef.current.run("queue_native_audio", {
        source: nextTrack ? nativeAudioSource(nextTrack) : null,
        expectedSource: nativeAudioSource(currentTrack),
      }).catch((error) =>
        console.warn("Could not preload the next native track:", error),
      );
      return;
    }

    const inactiveDeck: Deck = activeDeckRef.current === 0 ? 1 : 0;
    if (!nextTrack) {
      releaseDeck(inactiveDeck);
      return;
    }
    const nextIndex = trackPosition(tracksRef.current, nextTrack.globalId);
    if (nextIndex >= 0) prepareDeck(inactiveDeck, nextIndex);
  }, [
    currentTrack,
    isSessionRestored,
    nextToPreload,
    prepareDeck,
    queuedNextTrackId,
    releaseDeck,
    usesNativeAudio,
  ]);

  useEffect(() => {
    if (!usesNativeAudio || !currentTrack) return;

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestRevision = 0;
    // The last read of an engine at rest: paused, with nothing loading and no play asked for.
    let atRest: { generation: number; revision: number; at: number } | null = null;

    const poll = async (resumed = false) => {
      if (disposed || releasedRef.current) return;
      const request = ++requestRevision;
      const statusGeneration = nativeLoadGenerationRef.current;
      const commandRevision = nativeCommandsRef.current.revision;
      if (
        nativeCommandsRef.current.pending > 0 ||
        nativeReadyGenerationRef.current !== statusGeneration
      ) {
        timer = setTimeout(poll, 200);
        return;
      }
      // A paused engine changes only when this player asks it to, and every such command
      // (and load) is counted above. Until one is, it is read once a second rather than five
      // times: each read is a round trip to the native side that wakes both ends for nothing.
      if (
        !resumed && atRest && atRest.generation === statusGeneration && atRest.revision === commandRevision
        && !nativePlayIntentRef.current && performance.now() - atRest.at < NATIVE_IDLE_READ_MS
      ) {
        timer = setTimeout(poll, 200);
        return;
      }

      // A WebView IPC reply can stall while the window is backgrounded. A new
      // read must be able to replace it, and its eventual reply must be ignored.
      timer = setTimeout(() => void poll(), 2000);
      const askedAt = performance.now();
      try {
        const playback = await invoke<NativeAudioStatus>("native_audio_status");
        if (disposed || releasedRef.current || request !== requestRevision) return;
        clearTimeout(timer);

        if (
          !nativeCommandsRef.current.acceptsStatus(commandRevision) ||
          statusGeneration !== nativeLoadGenerationRef.current ||
          nativeReadyGenerationRef.current !== statusGeneration
        ) {
          timer = setTimeout(poll, 200);
          return;
        }

        const statusTrack = trackForNativeAudioStatus(
          tracksRef.current,
          currentTrackIdRef.current,
          queueNavigationRef.current.peekNext(),
          playback.currentSource,
        );
        if (!statusTrack) {
          timer = setTimeout(poll, 200);
          return;
        }
        nativeSkipSample.current = !statusTrack.advanced && playback.isPlaying && !playback.buffering
          && !playback.ended && !playback.error && Number.isFinite(playback.duration)
          ? {
            generation: statusGeneration,
            revision: commandRevision,
            safeUntil: askedAt + Math.min(NATIVE_SKIP_SAMPLE_MS,
              (playback.duration - playback.currentTime - NATIVE_HANDOFF_MARGIN_SECONDS) * 1000),
          }
          : null;

        const apply = () => {
          if (statusTrack.advanced) {
            acceptNativeAdvance(playback.currentSource);
          } else if (resumed) {
            // A native handoff may have updated the ref while its React render waited.
            setCurrentTrackId(statusTrack.track.globalId);
          }

          setNativeQuality((previous) => {
            if (!playback.currentSource || !playback.audioQuality) return null;
            if (
              previous?.source === playback.currentSource &&
              JSON.stringify(previous.quality) === JSON.stringify(playback.audioQuality)
            ) return previous;
            return { source: playback.currentSource, quality: playback.audioQuality };
          });
          clock.setRunning(playback.isPlaying && !playback.buffering);
          setCurrentTime(playback.currentTime);
          if (playback.duration > 0) setDuration(playback.duration);
          if (playback.ended || playback.error) {
            nativePlayIntentRef.current = false;
          }
          if (playback.error) setPlaybackError(playback.error);
          else if (playback.isPlaying) setPlaybackError(null);
          if (playback.isPlaying && !playback.buffering && !playback.error) reportPlay();
          // Keep the pause control active through a short rebuffer. The native
          // worker still intends to play and will resume by itself.
          setIsPlaying(
            playback.isPlaying || (playback.buffering && nativePlayIntentRef.current),
          );

          if (playback.ended) {
            const nextTrack = completeTrack();
            if (nextTrack) {
              const nextIndex = trackPosition(
                tracksRef.current,
                nextTrack.globalId,
              );
              if (nextIndex >= 0) switchToTrack(nextIndex, true);
            } else {
              clearPlayback();
            }
            return;
          }
        };
        // Returning to the player must commit its track, time and transport
        // together, without waiting for another user input to flush React work.
        if (resumed) flushSync(apply);
        else apply();
        // A repeated track has the same identity but a new native load. Keep following it.
        if (playback.ended && statusGeneration === nativeLoadGenerationRef.current) return;
        atRest = !playback.isPlaying && !playback.buffering && !playback.error && !nativePlayIntentRef.current
          ? { generation: statusGeneration, revision: commandRevision, at: performance.now() } : null;
      } catch (error) {
        if (disposed || request !== requestRevision) return;
        clearTimeout(timer);
        if (!disposed)
          console.warn("Could not read native audio state:", error);
      }

      if (!disposed) timer = setTimeout(poll, 200);
    };

    const refresh = () => {
      clearTimeout(timer);
      void poll(true);
    };
    const stopResume = onWindowResume(refresh);
    void poll();
    return () => {
      disposed = true;
      requestRevision++;
      if (timer !== undefined) clearTimeout(timer);
      stopResume();
    };
  }, [acceptNativeAdvance, clearPlayback, completeTrack, currentTrack, switchToTrack, usesNativeAudio]);

  useEffect(() => {
    if (!usesNativeAudio) return;

    let disposed = false;
    let stopListening: (() => void) | undefined;
    void listen<string>("native-audio-source-changed", ({ payload }) => {
      acceptNativeAdvance(payload);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stopListening = unlisten;
    });

    return () => {
      disposed = true;
      stopListening?.();
    };
  }, [acceptNativeAdvance, usesNativeAudio]);

  useEffect(
    () => () => {
      if (usesNativeAudio && !releasedRef.current) {
        void nativeCommandsRef.current.run("queue_native_audio", { source: null }).catch(() => {});
        void nativeCommandsRef.current.run("pause_native_audio").catch(() => {});
      }
      dashPlayersRef.current[0]?.reset();
      dashPlayersRef.current[1]?.reset();
    },
    [usesNativeAudio],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!matchesShortcut(event, "playPause") || !acceptsPlayPauseShortcut(event)) return;

      event.preventDefault();
      if (event.repeat) return;
      void togglePlayback();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [togglePlayback]);

  // Comma and period skip back and ahead; Left and Right seek, repeating while held.
  const transport = useRef({ previous, next, seek, duration, hasTrack: false });
  transport.current = { previous, next, seek, duration, hasTrack: currentTrack !== undefined };
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const { previous, next, seek, duration, hasTrack } = transport.current;
      const step = matchesShortcut(event, "seekBackward") ? -SEEK_STEP_SECONDS
        : matchesShortcut(event, "seekForward") ? SEEK_STEP_SECONDS : 0;
      if (step !== 0) {
        if (!hasTrack || !acceptsPlaybackShortcut(event, true)) return;
        event.preventDefault();
        // Holding Right stops short of the end instead of running on into the next song.
        const end = duration > 0 ? Math.max(0, duration - 1) : Infinity;
        seek(Math.min(end, Math.max(0, clock.get() + step)));
        return;
      }
      const skip = matchesShortcut(event, "previousTrack") ? previous : matchesShortcut(event, "nextTrack") ? next : null;
      if (!skip || !acceptsPlaybackShortcut(event)) return;
      event.preventDefault();
      if (event.repeat || !hasTrack) return;
      skip();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [clock]);

  useEffect(() => {
    if (usesNativeAudio || !("mediaSession" in navigator)) return;

    const mediaSession = navigator.mediaSession;
    const register = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler,
    ) => {
      try {
        mediaSession.setActionHandler(action, handler);
      } catch (error) {
        console.warn(`Media action ${action} is unavailable:`, error);
      }
    };

    register("play", () => runRemoteAction("play", playActive));
    register("pause", () => runRemoteAction("pause", pauseActive));
    register("nexttrack", () => runRemoteAction("next", next));
    register("previoustrack", () => runRemoteAction("previous", previous));

    return () => {
      for (const action of [
        "play",
        "pause",
        "nexttrack",
        "previoustrack",
      ] as MediaSessionAction[]) {
        try {
          mediaSession.setActionHandler(action, null);
        } catch {
          // Some WebKit versions expose Media Session but not every action.
        }
      }
    };
  }, [
    next,
    pauseActive,
    playActive,
    previous,
    runRemoteAction,
    usesNativeAudio,
  ]);

  useEffect(() => {
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState =
        usesNativeAudio || !currentTrack
          ? "none"
          : isPlaying
            ? "playing"
            : "paused";
    }
  }, [currentTrack, isPlaying, usesNativeAudio]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    if (!currentTrack) {
      navigator.mediaSession.metadata = null;
      return;
    }
    if (usesNativeAudio) {
      navigator.mediaSession.metadata = null;
      return;
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.name,
        artist: currentTrack.artist,
        album: currentTrack.album,
        artwork: [{ src: currentTrack.cover }],
      });
    } catch (error) {
      console.warn("Could not publish WebKit media artwork:", error);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.name,
        artist: currentTrack.artist,
        album: currentTrack.album,
      });
    }
  }, [currentTrack, usesNativeAudio]);

  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    let stopListening: (() => void) | undefined;

    void listen<string>("native-media-control", ({ payload }) => {
      switch (payload) {
        case "play":
          runRemoteAction("play", playActive);
          break;
        case "pause":
          runRemoteAction("pause", pauseActive);
          break;
        case "toggle":
          runRemoteAction("toggle", () => void togglePlayback());
          break;
        case "next":
          runRemoteAction("next", next);
          break;
        case "previous":
          runRemoteAction("previous", previous);
          break;
      }
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stopListening = unlisten;
    });

    return () => {
      disposed = true;
      stopListening?.();
    };
  }, [
    next,
    pauseActive,
    playActive,
    previous,
    runRemoteAction,
    togglePlayback,
  ]);

  useEffect(() => {
    if (!isTauri() || !currentTrack) return;

    void invoke("set_native_media_metadata", {
      metadata: {
        title: currentTrack.name,
        artist: currentTrack.artist,
        album: currentTrack.album,
        durationSeconds: currentTrack.durationSeconds,
        coverSource: currentTrack.nativeCover,
        assetSource: nativeAudioSource(currentTrack),
      },
    }).catch((error) => console.warn("Could not update Now Playing:", error));
  }, [currentTrack]);

  useEffect(() => {
    if (!isTauri()) return;

    void invoke("set_native_media_commands_enabled", {
      enabled:
        currentTrack !== undefined &&
        (usesNativeAudio || currentTrack.provider === "local"),
    }).catch((error) =>
      console.warn("Could not switch native media command ownership:", error),
    );
  }, [currentTrack, usesNativeAudio]);

  useEffect(() => {
    if (!isTauri()) return;

    // Follows the clock directly so whole-second updates don't rerender the app.
    let sentSeconds: number | null = null;
    const update = () => {
      const positionSeconds = Math.floor(clock.get());
      if (positionSeconds === sentSeconds) return;
      sentSeconds = positionSeconds;
      void invoke("set_native_media_playback", {
        isPlaying: currentTrack !== undefined && isPlaying,
        positionSeconds,
      }).catch((error) =>
        console.warn("Could not update native playback state:", error),
      );
    };
    update();
    return clock.subscribe(update);
  }, [clock, currentTrack, isPlaying]);

  return {
    playTrack,
    clear: stopPlayback,
    release: async () => {
      releasedRef.current = true;
      nativeLoadGenerationRef.current++;
      clock.setRunning(false);
      if (usesNativeAudio) {
        await nativeCommandsRef.current.run("queue_native_audio", { source: null });
        await nativeCommandsRef.current.run("pause_native_audio");
      } else { releaseDeck(0); releaseDeck(1); }
    },
    reclaim: () => {
      const track = tracksRef.current[trackPosition(tracksRef.current, currentTrackIdRef.current)];
      setIsPlaying(false);
      if (track && usesNativeAudio) loadNativeTrack(track, clock.get(), false);
    },
    currentTrack,
    audioQuality: currentTrack && nativeQuality?.source === nativeAudioSource(currentTrack)
      ? nativeQuality.quality
      : null,
    clock,
    duration,
    isPlaying,
    playbackError,
    isSessionRestored,
    togglePlayback,
    previousActivation,
    nextActivation,
    previous,
    next,
    seek,
    audioDecks: {
      firstAudioRef,
      secondAudioRef,
      onLoadedMetadata,
      onDurationChange,
      onTimeUpdate,
      onCanPlay,
      onPlaying,
      onPause,
      onWaiting,
      onEnded,
    },
  };
}
