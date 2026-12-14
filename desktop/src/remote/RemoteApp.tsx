import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { serverUrl } from "../api/serverConnection";
import { FluidGradientBackground } from "../components/FluidGradientBackground";
import { PlayerControls } from "../components/PlayerControls";
import { artworkPalettePath, parseArtworkPalette, swirlPalette, type ArtworkPalette } from "../utils/artworkPalette";
import { SURFACE_BLACK } from "../utils/surfaceBlack";
import { useReducedMotion } from "../utils/reducedMotion";
import type { Track } from "../types/music";
import {
  Unpaired,
  awaitPairing,
  command,
  currentTrack,
  follow,
  pairedToken,
  remoteView,
  remoteViewAge,
  requestPairing,
  subscribe,
  type PairingStarted,
} from "./client";

const COVER_ID = "remoteCover";
const blackPalette: ArtworkPalette = { colors: [SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK, SURFACE_BLACK], weights: [1, 0, 0, 0] };

/** The bigscreen's swirl, colored from the cover. */
function Swirl({ track, playing }: { track: Track | null; playing: boolean }) {
  const reduceMotion = useReducedMotion();
  const [palette, setPalette] = useState(blackPalette);
  const path = track ? artworkPalettePath(track.provider, track.nativeCover, track.cover) : null;
  useEffect(() => {
    if (!path) { setPalette(blackPalette); return; }
    let cancelled = false;
    void fetch(serverUrl(path))
      .then(async response => response.ok ? parseArtworkPalette(await response.json()) : null)
      .catch(() => null)
      .then(next => { if (!cancelled) setPalette(next ? swirlPalette(next) : blackPalette); });
    return () => { cancelled = true; };
  }, [path]);
  return (
    <div className="remoteSwirl" aria-hidden="true">
      <FluidGradientBackground
        colors={track ? palette.colors : blackPalette.colors}
        weights={track ? palette.weights : blackPalette.weights}
        active
        animate={!!track && !reduceMotion}
        playing={playing}
      />
    </div>
  );
}

const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
};

function Progress({ position, duration, onSeek, disabled }: {
  position: number;
  duration: number;
  onSeek: (seconds: number) => void;
  disabled: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const canSeek = !disabled && duration > 0;
  const at = (event: PointerEvent) => {
    const rect = bar.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) * duration;
  };
  const shown = Math.min(duration, dragging ?? position);
  const fraction = duration > 0 ? shown / duration : 0;
  return (
    <div className="remoteProgress" data-dragging={dragging !== null}>
      <div
        ref={bar}
        className="remoteProgressHit"
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Playback position"
        aria-disabled={!canSeek}
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={shown}
        aria-valuetext={`${clock(shown)} of ${clock(duration)}`}
        onKeyDown={event => {
          if (!canSeek) return;
          let seek: number;
          switch (event.key) {
            case "ArrowLeft":
            case "ArrowDown": seek = shown - 5; break;
            case "ArrowRight":
            case "ArrowUp": seek = shown + 5; break;
            case "PageDown": seek = shown - 30; break;
            case "PageUp": seek = shown + 30; break;
            case "Home": seek = 0; break;
            case "End": seek = duration; break;
            default: return;
          }
          event.preventDefault();
          onSeek(Math.max(0, Math.min(duration, seek)));
        }}
        onPointerDown={event => {
          if (!canSeek) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(at(event));
        }}
        onPointerMove={event => { if (dragging !== null) setDragging(at(event)); }}
        onPointerUp={event => {
          if (!canSeek || dragging === null) return;
          setDragging(null);
          onSeek(at(event));
        }}
        onPointerCancel={() => setDragging(null)}
        onLostPointerCapture={() => setDragging(null)}
      >
        <div className="remoteProgressTrack">
          <div className="remoteProgressFill" style={{ transform: `scaleX(${fraction})` }} />
        </div>
      </div>
      <div className="remoteTimes">
        <span>{clock(shown)}</span>
        <span>-{clock(duration - shown)}</span>
      </div>
    </div>
  );
}

/** Where the song is now: the last report carried forward while playing. */
function usePosition(playing: boolean, reported: number, duration: number) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => tick(value => value + 1), 250);
    return () => clearInterval(timer);
  }, [playing]);
  return Math.min(duration, reported + (playing ? remoteViewAge() : 0));
}

function Player() {
  const view = useSyncExternalStore(subscribe, remoteView);
  const track = currentTrack(view);
  // Shown at once; the server's answer settles it.
  const [wantPlaying, setWantPlaying] = useState<boolean | null>(null);
  const [commandFailed, setCommandFailed] = useState(false);
  const latestCommand = useRef(0);
  const [activations, setActivations] = useState({ previous: 0, next: 0 });
  const playing = wantPlaying ?? view?.playing ?? false;
  const duration = track ? view?.duration || track.durationSeconds || 0 : 0;
  const position = usePosition(!!view?.playing && !view.buffering, view?.positionSeconds ?? 0, duration);
  const disabled = !track || !view?.output;
  useEffect(() => setWantPlaying(null), [view?.playing, view?.revision]);

  const send = (action: string, details?: Record<string, unknown>) => {
    const attempt = ++latestCommand.current;
    setCommandFailed(false);
    void command(action, details).catch(() => {
      if (attempt !== latestCommand.current) return;
      setWantPlaying(null);
      setCommandFailed(true);
    });
  };

  return (
    <>
      <Swirl track={track} playing={playing} />
      <main className="remotePlayer">
        <div id={COVER_ID} className="remoteCover" data-empty={!track}>
          {track
            ? <img key={track.fullCover ?? track.cover} src={track.fullCover ?? track.cover} alt={`${track.album} album cover`} />
            : <img src="/remote/ambraIcon.svg" alt="Ambra" />}
        </div>
        <div className="remoteInfo">
          <h1>{track?.name ?? "Nothing playing"}</h1>
          <p role="status">{view && !view.output ? "Choose an output in Ambra" : track?.artist || " "}</p>
        </div>
        <Progress
          key={disabled ? "disabled" : track.globalId}
          position={position}
          duration={duration}
          disabled={disabled}
          onSeek={seconds => send("seek", { positionSeconds: seconds })}
        />
        <PlayerControls
          isPlaying={playing}
          previousActivation={activations.previous}
          nextActivation={activations.next}
          disabled={disabled}
          onPrevious={() => {
            setActivations(current => ({ ...current, previous: current.previous + 1 }));
            send("previous");
          }}
          onTogglePlayback={() => {
            setWantPlaying(!playing);
            send(playing ? "pause" : "play");
          }}
          onNext={() => {
            setActivations(current => ({ ...current, next: current.next + 1 }));
            send("next");
          }}
        />
        {commandFailed && <p className="remoteErrorMessage" role="alert">Command failed. Try again.</p>}
      </main>
    </>
  );
}

function Pairing({ onPaired }: { onPaired: () => void }) {
  const [pairing, setPairing] = useState<PairingStarted | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setError(null);
    setPairing(null);
    // Let a discarded mount clean up before creating a pairing code on the server.
    queueMicrotask(async () => {
      if (abort.signal.aborted) return;
      try {
        const started = await requestPairing(abort.signal);
        if (abort.signal.aborted) return;
        setPairing(started);
        await awaitPairing(started.requestId, abort.signal);
        if (!abort.signal.aborted) onPaired();
      } catch (reason) {
        if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      }
    });
    return () => abort.abort();
  }, [attempt]);

  return (
    <>
      <Swirl track={null} playing={false} />
      <main className="remotePairing">
        <h1>Pair with Ambra</h1>
        {error ? <>
          <p role="alert">{error}</p>
          <button type="button" className="uiButton" onClick={() => setAttempt(value => value + 1)}>Try again</button>
        </> : pairing ? <>
          <p>Approve this code on the computer running the server:</p>
          <div className="remoteCode" role="status">{pairing.code}</div>
          <code>ambra approve {pairing.code}</code>
        </> : <p role="status">Asking the server…</p>}
      </main>
    </>
  );
}

export function RemoteApp() {
  const [paired, setPaired] = useState(() => !!pairedToken());
  useEffect(() => {
    if (!paired) return;
    const abort = new AbortController();
    void follow(abort.signal).catch(error => { if (error instanceof Unpaired) setPaired(false); });
    return () => abort.abort();
  }, [paired]);
  return paired ? <Player /> : <Pairing onPaired={() => setPaired(true)} />;
}
