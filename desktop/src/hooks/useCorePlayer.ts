import { expressiveMotion } from "../utils/motion";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  coreCommand,
  coreOutputs,
  coreView,
  coreViewAge,
  followCore,
  subscribeCore,
  type CoreOutput,
  type CoreView,
} from "../api/core";
import { restoreGeneralOutputs } from "./useStages";
import { isFriend, serverConnection } from "../api/serverConnection";
import { createPlaybackClock, holdSongForSkip } from "../utils/playbackClock";
import { useAudioSettings } from "./AudioSettingsContext";
import type { AudioDeckController, AudioPlayer } from "./useAudioPlayer";
import type { QueueController } from "./useQueue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  acceptsPlaybackShortcut,
  acceptsPlayPauseShortcut,
} from "../utils/keyboard";
import { announceShortcut, matchesShortcut } from "../utils/shortcuts";
import { playMovesHere } from "../utils/handoff";
import { waitingForHost } from "../utils/listenAlong";
import { outputOnThisComputer } from "../utils/playbackTarget";
import {
  createOutputMediaControlHandler,
  ownsPlaybackOutput,
  playsOnOutputs,
} from "../utils/outputMediaControls";
import { serverAudioSource } from "../utils/nativeAudioSource";
import type { Track } from "../types/music";

const noDeck = () => {};

/** This device's engine, as the shared output reports it (remote_endpoint.rs `show_status`). */
type EngineStatus = {
  currentSource: string | null;
  currentTime: number;
  duration?: number;
  isPlaying: boolean;
  buffering: boolean;
};
type PendingSeek = {
  instance: string;
  track: string;
  position: number;
  startedAt: number;
  confirmedAt: number | null;
};
/** The engine is followed only while it keeps reporting. */
const ENGINE_FRESH_MS = 1500;
/** How long a play, pause or skip shown at once waits for the server to agree. */
const PENDING_MS = 4000;
/** The server starts the song over instead of going back once it's past this (session.rs). */
const RESTART_AFTER_SECONDS = 3;

/** The endpoint reports the server's URL; the UI uses its own bridge address and access token. */
function sameSource(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  if (!left || !right) return false;
  const key = (source: string) => {
    const api = source.indexOf("/api/");
    if (api < 0) return source;
    const url = new URL(source.slice(api), "http://ambra.local");
    url.searchParams.delete("access_token");
    url.searchParams.sort();
    return url.pathname + url.search;
  };
  return key(left) === key(right);
}

/**
 * Whether this device's engine may act on its own, ahead of the server: only when it plays
 * alone. A synced group pauses, seeks and skips together, so the server is asked. So is a
 * friend's, which sees only its own output of the group.
 */
const playsAlone = () => !isFriend() && coreOutputs(coreView()).length <= 1;

/** Where the song is now, carrying `view`'s position forward while it plays. */
function positionOf(view: CoreView) {
  const running = view.playing && !view.buffering && view.outputOnline;
  const position =
    view.positionSeconds + (running ? Math.min(6, coreViewAge()) : 0);
  return view.duration > 0 ? Math.min(position, view.duration) : position;
}

/**
 * The server's playback, for every device alike: what's playing, where, and on which
 * output. The controls ask the server; nothing plays in this app unless the server picks
 * one of its outputs.
 */
export function useCorePlayer(
  queue: QueueController,
  markSkipDirection?: (direction: "next" | "previous") => void,
): AudioPlayer {
  useEffect(followCore, []);
  const view = useSyncExternalStore(subscribeCore, coreView);
  const audio = useAudioSettings();
  const [previousActivation, setPreviousActivation] = useState(0);
  const [nextActivation, setNextActivation] = useState(0);
  const [clock] = useState(createPlaybackClock);
  const firstAudioRef = useRef<HTMLAudioElement>(null);
  const secondAudioRef = useRef<HTMLAudioElement>(null);
  const latestQueue = useRef(queue);
  latestQueue.current = queue;
  const [enginePlaying, setEnginePlaying] = useState<boolean | null>(null);
  const [engineDuration, setEngineDuration] = useState<number | null>(null);
  const shownEngine = useRef<{
    playing: boolean | null;
    duration: number | null;
  }>({ playing: null, duration: null });

  // While this device is the output and its engine plays the server's song, the clock follows the
  // engine itself: what's heard here, with no trip to the server and back in between.
  const engine = useRef<{ status: EngineStatus; at: number } | null>(null);
  // A skip shown at once: the server's view of the song it leaves is ignored until it loads the next.
  // `to` is null for a new song whose track this hook doesn't have yet: found by `trackId` once
  // the queue showing it renders.
  const skipping = useRef<{
    to: string | null;
    trackId?: string;
    outputId: string | undefined;
    at: number;
  } | null>(null);
  const spotifySeek = useRef<object | null>(null);
  const pendingSeek = useRef<PendingSeek | null>(null);
  const acceptsSeekPosition = useCallback((position: number) => {
    const seek = pendingSeek.current;
    if (!seek) return true;
    const now = performance.now();
    if (coreView()?.instanceId !== seek.instance
      || latestQueue.current.currentEntry?.track.globalId !== seek.track
      || now - seek.startedAt > PENDING_MS) {
      pendingSeek.current = null;
      return true;
    }
    if (seek.confirmedAt === null) return false;
    // A reply can beat both stream updates. Keep the target until a report is
    // close to it, allowing for playback since the seek completed.
    const tolerance = 0.35;
    const elapsed = (now - seek.confirmedAt) / 1000;
    if (position < seek.position - tolerance || position > seek.position + elapsed + tolerance) return false;
    pendingSeek.current = null;
    return true;
  }, []);
  useEffect(() => () => { pendingSeek.current = null; }, []);
  const followsEngine = useCallback(() => {
    const current = coreView();
    if (current?.spotifyConnect) {
      skipping.current = null;
      return false;
    }
    const heard = engine.current;
    const fresh = !!heard && performance.now() - heard.at < ENGINE_FRESH_MS;
    const pending = skipping.current;
    if (pending && pending.to === null) {
      const shown = latestQueue.current.currentEntry?.track;
      if (shown && shown.globalId === pending.trackId)
        pending.to = serverAudioSource(shown);
    }
    if (
      pending &&
      (current?.output?.endpointId !== pending.outputId ||
        sameSource(current?.loadedSource, pending.to) ||
        (performance.now() - pending.at > PENDING_MS &&
          !(fresh && sameSource(heard.status.currentSource, pending.to))))
    ) {
      skipping.current = null;
    }
    const track = latestQueue.current.currentEntry?.track;
    // Direct streams belong to the selected track, even before the server confirms its load.
    // Live PCM has a session URL instead of the track URL, so use the server's source for it.
    const source = skipping.current
      ? skipping.current.to
      : current?.loadedSource?.includes("/api/playback/live/")
        ? current.loadedSource
        : ((track && serverAudioSource(track)) ?? current?.loadedSource);
    return (
      !!current &&
      fresh &&
      ownsPlaybackOutput(current.output, serverConnection?.clientId) &&
      sameSource(heard.status.currentSource, source)
    );
  }, []);
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<EngineStatus>("shared-output-status", ({ payload }) => {
      if (disposed) return;
      const heardBefore = engine.current?.status.currentSource;
      engine.current = { status: payload, at: performance.now() };
      const queue = latestQueue.current;
      const next = queue.peekNext()?.track;
      const current = queue.currentEntry?.track;
      // A gapless handoff is already audible here, even if the server still shows the old song.
      // Only an actual move from the current song to the next one counts: after going back (or
      // replaying a played song) the song being left is "next", and the engine keeps reporting it
      // until the server's load arrives.
      if (
        !skipping.current &&
        next &&
        current &&
        ownsPlaybackOutput(coreView()?.output, serverConnection?.clientId) &&
        sameSource(heardBefore, serverAudioSource(current)) &&
        sameSource(payload.currentSource, serverAudioSource(next)) &&
        !sameSource(
          payload.currentSource,
          current && serverAudioSource(current),
        )
      ) {
        skipping.current = {
          to: serverAudioSource(next),
          outputId: coreView()?.output?.endpointId,
          at: performance.now(),
        };
        queue.next(false);
        clock.setRunning(false);
        clock.set(0);
      }
      if (!followsEngine()) return;
      if (acceptsSeekPosition(payload.currentTime)) {
        clock.set(payload.currentTime);
        clock.setRunning(payload.isPlaying && !payload.buffering);
      }
      // Reported ten times a second; only a change may rerender the app, never a repeat.
      const playing = payload.isPlaying || payload.buffering;
      const duration =
        typeof payload.duration === "number" &&
        Number.isFinite(payload.duration) &&
        payload.duration > 0
          ? payload.duration
          : null;
      if (shownEngine.current.playing !== playing)
        setEnginePlaying((shownEngine.current.playing = playing));
      if (shownEngine.current.duration !== duration)
        setEngineDuration((shownEngine.current.duration = duration));
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [clock, followsEngine, acceptsSeekPosition]);

  // Otherwise the clock follows the server, sampled often enough to stay smooth between its updates.
  useEffect(() => {
    if (!view) return;
    const sample = () => {
      // Mid-skip the server still describes the song being left; the clock waits at the start.
      if (followsEngine() || skipping.current || (view.spotifyConnect && spotifySeek.current)) return;
      if (shownEngine.current.playing !== null)
        setEnginePlaying((shownEngine.current.playing = null));
      if (shownEngine.current.duration !== null)
        setEngineDuration((shownEngine.current.duration = null));
      const position = positionOf(view);
      if (!acceptsSeekPosition(position)) return;
      clock.set(position);
      clock.setRunning(view.playing && !view.buffering && view.outputOnline);
    };
    sample();
    if (
      !view.playing &&
      !view.spotifyConnect &&
      !ownsPlaybackOutput(view.output, serverConnection?.clientId)
    )
      return;
    const timer = setInterval(sample, 500);
    return () => clearInterval(timer);
  }, [view, clock, followsEngine, acceptsSeekPosition]);

  const latestAudio = useRef(audio);
  latestAudio.current = audio;
  const outputHere = useCallback(() => outputOnThisComputer(latestAudio.current?.settings), []);
  /** This computer's output, when play pressed here starts here (`utils/handoff.ts`); says so if that leaves another. */
  const moveHere = useCallback((): CoreOutput | undefined => {
    const current = coreView();
    const output = outputHere();
    if (!output || !playMovesHere(current, output.endpointId)) return undefined;
    const left = coreOutputs(current);
    if (left.length > 0 && current?.outputOnline)
      announceShortcut(`Moved from ${left[0].endpointName}`, () =>
        coreCommand("outputs", { outputs: left }));
    return output;
  }, [outputHere]);
  // Once per connection (or session followed), after this computer's outputs are known.
  const restoreChecked = useRef(false);
  const audioLoading = audio?.loading ?? false;
  useEffect(() => {
    if (!view) {
      restoreChecked.current = false;
      return;
    }
    const fallback = outputHere();
    if (view.spotifyConnect || restoreChecked.current || audioLoading || !fallback) return;
    restoreChecked.current = true;
    const localDevices = new Set([
      "",
      ...(latestAudio.current?.devices ?? []).map((device) => device.id),
    ]);
    void restoreGeneralOutputs(localDevices, fallback).catch(() => {});
  }, [view, audioLoading, outputHere]);

  const audioDecks = useMemo<AudioDeckController>(
    () => ({
      firstAudioRef,
      secondAudioRef,
      onLoadedMetadata: noDeck,
      onDurationChange: noDeck,
      onTimeUpdate: noDeck,
      onCanPlay: noDeck,
      onPlaying: noDeck,
      onPause: noDeck,
      onWaiting: noDeck,
      onEnded: noDeck,
    }),
    [],
  );

  const currentTrack = queue.currentEntry?.track;
  const localOutput = playsOnOutputs(
    coreOutputs(view),
    serverConnection?.clientId,
  );
  // A local skip can be audible before the server confirms it. The old song's duration
  // must not be paired with the new title, progress bar, or seek limits.
  const sessionMatchesTrack =
    !!currentTrack &&
    view?.queue.current?.globalTrackId === currentTrack.globalId &&
    (!view.loadedSource ||
      view.loadedSource.includes("/api/playback/live/") ||
      sameSource(view.loadedSource, serverAudioSource(currentTrack)));
  const reportedQuality = sessionMatchesTrack ? view.audioQuality ?? null : null;
  const audioQuality = reportedQuality?.playbackBackend === "librespot" && !reportedQuality.codec
    ? null : reportedQuality;
  const engineMatchesTrack =
    !!currentTrack &&
    (sameSource(
      engine.current?.status.currentSource,
      serverAudioSource(currentTrack),
    ) ||
      sessionMatchesTrack);
  const duration =
    (engineMatchesTrack && followsEngine() ? engineDuration : null) ??
    ((sessionMatchesTrack ? view?.duration : 0) ||
      currentTrack?.durationSeconds ||
      0);

  // Play and pause show at once. On this device's own output they act on its engine alone, which
  // the server takes on from the engine's next report; elsewhere the server is asked.
  const [pendingPlaying, setPendingPlaying] = useState<{
    playing: boolean;
    at: number;
  } | null>(null);
  // What shows once the pending state lets go. The engine reports only ten times a second, so the
  // server can confirm first; letting go then would flash the engine's stale state for a moment.
  const settledPlaying =
    (followsEngine() ? enginePlaying : null) ?? view?.playing;
  useEffect(() => {
    if (!pendingPlaying) return;
    if (settledPlaying === pendingPlaying.playing) {
      setPendingPlaying(null);
      return;
    }
    const timer = setTimeout(
      () => setPendingPlaying(null),
      Math.max(0, pendingPlaying.at + PENDING_MS - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [pendingPlaying, settledPlaying]);
  const playingNow = useRef(false);
  playingNow.current = pendingPlaying?.playing ?? settledPlaying ?? false;
  /**
   * Plays, pauses or seeks with this device's engine, when it's the one playing the server's
   * song: the listener here has full control, however slow the way to the server is. Otherwise,
   * or if the engine can't, the server is asked.
   */
  const control = useCallback(
    async (action: "play" | "pause" | "seek", positionSeconds?: number, moveTo?: CoreOutput) => {
      if (followsEngine() && playsAlone()) {
        try {
          await invoke("shared_output_control", { action, positionSeconds });
          return;
        } catch {
          /* No longer this device's to play: the server decides. */
        }
      }
      await coreCommand(action, action === "seek" ? { positionSeconds } : {}, moveTo);
    },
    [followsEngine],
  );
  const setPlaying = useCallback(
    async (playing: boolean) => {
      const spotify = coreView()?.spotifyConnect;
      if (spotify?.disallowed.includes(playing ? "resuming" : "pausing")) return;
      const moveTo = playing ? moveHere() : undefined;
      const waiting = playing ? waitingForHost(coreView()) : undefined;
      if (waiting) {
        announceShortcut(waiting);
        return control("play", undefined, moveTo);
      }
      setPendingPlaying({ playing, at: performance.now() });
      // The clock's listeners run before the next render and publish to Now Playing. A stale
      // "playing" right after a headset pause makes macOS drop it from the AirPods' auto-resume.
      playingNow.current = playing;
      // Pause freezes the display immediately. Resume waits for the output
      // position so preparing audio cannot run the clock ahead of the sound.
      if (!playing) clock.setRunning(false);
      return control(playing ? "play" : "pause", undefined, moveTo);
    },
    [clock, control, moveHere],
  );
  const seekTo = useCallback(
    (positionSeconds: number) => {
      const current = coreView();
      if (isFriend() || current?.spotifyConnect?.disallowed.includes("seeking")) return;
      clock.setRunning(false);
      clock.set(positionSeconds);
      const spotify = current?.spotifyConnect;
      if (!spotify) {
        const track = latestQueue.current.currentEntry?.track.globalId;
        const pending: PendingSeek | null = current && track ? {
          instance: current.instanceId, track, position: positionSeconds,
          startedAt: performance.now(), confirmedAt: null,
        } : null;
        pendingSeek.current = pending;
        const settle = (confirmed: boolean) => {
          if (!pending || pendingSeek.current !== pending) return;
          const latest = coreView();
          if (latest?.instanceId !== pending.instance || latestQueue.current.currentEntry?.track.globalId !== pending.track) {
            pendingSeek.current = null;
            return;
          }
          const heard = followsEngine() ? engine.current?.status : null;
          const position = heard?.currentTime ?? positionOf(latest);
          if (confirmed) {
            pending.confirmedAt = performance.now();
            if (!acceptsSeekPosition(position)) return;
          } else {
            // A paused remote session has no position timer to undo a failed seek.
            pendingSeek.current = null;
          }
          clock.set(position);
          clock.setRunning(heard ? heard.isPlaying && !heard.buffering : latest.playing && !latest.buffering && latest.outputOnline);
        };
        void control("seek", positionSeconds).then(() => settle(true), () => settle(false));
        return;
      }
      pendingSeek.current = null;
      const pending = {};
      spotifySeek.current = pending;
      clock.setRunning(current.playing && !current.buffering && current.outputOnline);
      void control("seek", positionSeconds).catch(() => {}).finally(() => {
        if (spotifySeek.current !== pending) return;
        spotifySeek.current = null;
        const latest = coreView();
        if (latest?.instanceId !== current.instanceId || !latest.spotifyConnect) return;
        clock.set(positionOf(latest));
        clock.setRunning(latest.playing && !latest.buffering && latest.outputOnline);
      });
    },
    [clock, control, followsEngine, acceptsSeekPosition],
  );
  /**
   * Silences the song being left on this device's engine while the core moves on, so a slow or
   * lost skip can't leave it playing. The core's load of the next song plays as it asks.
   */
  const holdForSkip = useCallback(() => {
    // A synced group is silenced by the server, all together.
    if (!playsAlone()) return;
    void invoke("shared_output_control", { action: "hold" }).catch(() => {});
  }, []);
  const skip = useCallback(
    (direction: "next" | "previous") => {
      const spotify = coreView()?.spotifyConnect;
      if (spotify) {
        if (!spotify.disallowed.includes(direction === "next" ? "skipping_next" : "skipping_prev")) {
          markSkipDirection?.(direction);
          void coreCommand(direction).catch(() => {});
        }
        return;
      }
      if (direction === "previous" && isFriend()) {
        // What played before isn't theirs to see, so the server alone knows where this goes.
        markSkipDirection?.(direction);
        void coreCommand(direction).catch(() => {});
        return;
      }
      if (direction === "previous" && clock.get() > RESTART_AFTER_SECONDS) {
        // Starting the song over. Only a seek: a "previous" sent after it would find the server
        // already at 0 and go back a song instead.
        seekTo(0);
        return;
      }
      markSkipDirection?.(direction);
      if (direction === "next" && followsEngine() && playsAlone()) {
        // This device's engine usually has the next song ready already: it starts it at once, and
        // the server follows from its report as it does when a song ends.
        const from = coreView()?.loadedSource;
        const next = queue.peekNext()?.track;
        if (!next) {
          queue.next();
          return;
        }
        const pending = {
          to: serverAudioSource(next),
          outputId: coreView()?.output?.endpointId,
          at: performance.now(),
        };
        skipping.current = pending;
        const release = holdSongForSkip(queue.currentEntry?.track.globalId);
        clock.setRunning(false);
        clock.set(0);
        void invoke<boolean>("shared_output_skip")
          .catch(() => false)
          .then((skipped) => {
            if (skipping.current !== pending) return;
            if (coreView()?.loadedSource !== from) {
              skipping.current = null;
              return;
            }
            // Not ready here: the old song stops while the core moves on.
            if (!skipped) holdForSkip();
            if (!queue.next(!skipped)) skipping.current = null;
          })
          .finally(() => {
            // Let go once the queue's move has rendered, so the old lyrics are already leaving.
            requestAnimationFrame(release);
          });
        return;
      }
      const local = followsEngine();
      const release = holdSongForSkip(queue.currentEntry?.track.globalId);
      const moved = direction === "next" ? queue.next() : queue.previous();
      // Let go once the move has rendered, as above.
      requestAnimationFrame(release);
      if (!moved) return;
      if (local) holdForSkip();
      skipping.current = {
        to: serverAudioSource(moved.track),
        outputId: coreView()?.output?.endpointId,
        at: performance.now(),
      };
      clock.setRunning(false);
      clock.set(0);
    },
    [clock, followsEngine, holdForSkip, markSkipDirection, queue, seekTo],
  );
  const transport = useRef({ setPlaying, seekTo, skip });
  transport.current = { setPlaying, seekTo, skip };
  // App shortcuts control the shared transport; hardware controls only affect local playback.
  const shortcutState = useRef({ track: currentTrack, duration });
  shortcutState.current = { track: currentTrack, duration };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const current = shortcutState.current;
      if (
        matchesShortcut(event, "playPause") &&
        acceptsPlayPauseShortcut(event)
      ) {
        event.preventDefault();
        if (!event.repeat)
          void transport.current
            .setPlaying(!playingNow.current)
            .catch(() => {});
        return;
      }
      if (!current.track) return;
      const step = matchesShortcut(event, "seekBackward")
        ? -5
        : matchesShortcut(event, "seekForward")
          ? 5
          : 0;
      if (step && acceptsPlaybackShortcut(event, true)) {
        event.preventDefault();
        const end =
          current.duration > 0 ? Math.max(0, current.duration - 1) : Infinity;
        transport.current.seekTo(
          Math.min(end, Math.max(0, clock.get() + step)),
        );
      } else if (acceptsPlaybackShortcut(event)) {
        const action = matchesShortcut(event, "previousTrack")
          ? "previous"
          : matchesShortcut(event, "nextTrack")
            ? "next"
            : null;
        if (action) {
          event.preventDefault();
          if (event.repeat) return;
          if (expressiveMotion()) {
            const activate =
              action === "next" ? setNextActivation : setPreviousActivation;
            activate((activation) => activation + 1);
          }
          transport.current.skip(action);
        }
      }
    };
    window.addEventListener("keydown", keydown);
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // Headset and system controls go the same way as the app's own buttons.
    const mediaControl = createOutputMediaControlHandler(
      serverConnection?.clientId,
      () => coreOutputs(coreView()),
      async (action) => {
        if (action === "play" || action === "pause" || action === "toggle") {
          await transport.current.setPlaying(
            action === "toggle" ? !playingNow.current : action === "play",
          );
        } else if (action === "next" || action === "previous") {
          transport.current.skip(action);
        }
      },
    );
    if (isTauri())
      void listen<string>("native-media-control", ({ payload }) => {
        if (!disposed) mediaControl(payload);
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("keydown", keydown);
      clock.setRunning(false);
    };
  }, [clock]);

  useEffect(() => {
    if (!isTauri()) return;
    void invoke("set_native_media_commands_enabled", {
      enabled: localOutput && !!currentTrack,
    }).catch(() => {});
    if (!localOutput || !currentTrack) return;
    void invoke("set_native_media_metadata", {
      metadata: {
        title: currentTrack.name,
        artist: currentTrack.artist,
        album: currentTrack.album,
        durationSeconds: currentTrack.durationSeconds,
        coverSource: currentTrack.nativeCover,
        assetSource: currentTrack.audio,
      },
    }).catch((error) => console.warn("Could not update Now Playing:", error));
  }, [currentTrack, localOutput]);

  useEffect(() => {
    if (!isTauri()) return;
    let lastSecond = -1;
    const update = () => {
      const positionSeconds = localOutput ? Math.floor(clock.get()) : 0;
      if (positionSeconds === lastSecond) return;
      lastSecond = positionSeconds;
      void invoke("set_native_media_playback", {
        isPlaying: localOutput && !!currentTrack && playingNow.current,
        positionSeconds,
      }).catch(() => {});
    };
    update();
    return clock.subscribe(update);
  }, [
    clock,
    currentTrack,
    view?.playing,
    pendingPlaying,
    enginePlaying,
    localOutput,
  ]);

  return {
    currentTrack,
    audioQuality,
    clock,
    duration,
    isPlaying: playingNow.current,
    playbackError: view?.error ?? null,
    isSessionRestored: view !== null,
    togglePlayback: async () => {
      await setPlaying(!playingNow.current);
    },
    previousActivation,
    nextActivation,
    previous: () => {
      if (expressiveMotion())
        setPreviousActivation((activation) => activation + 1);
      skip("previous");
    },
    next: () => {
      if (expressiveMotion()) setNextActivation((activation) => activation + 1);
      skip("next");
    },
    seek: seekTo,
    audioDecks,
    // The queue change just before this carries it, so the server starts the song once.
    playTrack: (trackId: string, preparedTrack?: Track) => {
      // A new song (or a shuffle) starts like a skip: the old one stops here at once, and the
      // progress starts at 0 instead of showing the old song's position until the server loads it.
      if (followsEngine()) holdForSkip();
      const moveTo = moveHere();
      skipping.current = {
        to: preparedTrack ? serverAudioSource(preparedTrack) : null,
        trackId,
        outputId: (moveTo ?? coreView()?.output)?.endpointId,
        at: performance.now(),
      };
      clock.setRunning(false);
      clock.set(0);
      // Shown as playing while it loads, not as a paused song at 0:00.
      setPendingPlaying({ playing: true, at: performance.now() });
      void coreCommand("playTrack", { trackId }, moveTo).catch(() => {});
    },
    clear: () => {
      void coreCommand("stop").catch(() => {});
    },
    reclaim: noDeck,
    release: async () => {},
  };
}
