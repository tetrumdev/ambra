import { useEffect, useRef, useState } from "react";
import { connectStatus, sendConnectCommand, type ConnectCommand, type ConnectProvider, type ConnectStatus } from "../api/connect";

const REFRESH_MS = 1000;

export function ConnectDevices({ provider, connected, active = true }: {
  provider: ConnectProvider;
  connected: boolean;
  active?: boolean;
}) {
  if (!connected) return <p className="audioControlsNote">Connect to Ambra Server to use Spotify Connect.</p>;
  return <DeviceControls key={provider} provider={provider} active={active} />;
}

function DeviceControls({ provider, active }: { provider: ConnectProvider; active: boolean }) {
  const [status, setStatus] = useState<ConnectStatus>();
  const [statusError, setStatusError] = useState<string>();
  const [commandError, setCommandError] = useState<string>();
  const [pending, setPending] = useState<ConnectCommand>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await connectStatus(provider, controller.signal);
        if (controller.signal.aborted) return;
        setStatus(result);
        setStatusError(undefined);
      } catch (error) {
        if (controller.signal.aborted) return;
        setStatus(undefined);
        setStatusError(error instanceof Error ? error.message : "Could not reach Spotify Connect.");
      }
      timer = setTimeout(poll, REFRESH_MS);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, provider, refresh]);

  const commandRequest = useRef<AbortController | null>(null);
  useEffect(() => () => commandRequest.current?.abort(), []);
  const send = (command: ConnectCommand) => {
    if (commandRequest.current) return;
    const controller = new AbortController();
    commandRequest.current = controller;
    setCommandError(undefined);
    setPending(command);
    void sendConnectCommand(provider, command, controller.signal).catch(error => {
      if (!controller.signal.aborted) setCommandError(error instanceof Error ? error.message : "Could not control playback.");
    }).finally(() => {
      if (controller.signal.aborted) return;
      commandRequest.current = null;
      setPending(undefined);
      setRefresh(count => count + 1);
    });
  };
  const [seekPreview, setSeekPreview] = useState<number>();
  const seek = (input: HTMLInputElement) => {
    if (seekPreview === undefined) return;
    setSeekPreview(undefined);
    send({ type: "seek", positionMs: Number(input.value) });
  };

  if (statusError) return <p className="audioControlsError" role="alert">{statusError}</p>;
  if (!status) return <p className="audioControlsNote" role="status">Loading Spotify Connect…</p>;
  if (status.state === "signedOut") return <p className="audioControlsNote">Sign in to Spotify in Settings → Services.</p>;
  if (status.state === "connecting") return <p className="audioControlsNote" role="status">{status.error ?? "Connecting to Spotify…"}</p>;

  const error = commandError ?? status.error;
  const playback = status.playback;
  return <>
    <div className="audioDeviceList" role="group" aria-label="Spotify Connect devices">
      {status.devices.map(device => <button
        key={device.id}
        type="button"
        className="uiMenuOption"
        aria-current={device.id === status.activeDeviceId ? "true" : undefined}
        disabled={!!pending || !device.canTransfer}
        onClick={() => send({ type: "transfer", deviceId: device.id })}
      >
        <span className="uiMenuCheck" aria-hidden="true" />
        <span className="audioDeviceName" data-tooltip={device.name} data-tooltip-overflow="">{device.name}</span>
      </button>)}
    </div>
    {status.devices.some(device => device.requiresActivation) &&
      <p className="audioControlsNote">Start Spotify on an unavailable device to enable transfers.</p>}
    {pending?.type === "transfer" && <p className="audioControlsNote" role="status">Transferring playback…</p>}
    {!playback && !pending && <p className="audioControlsNote">Start a Spotify track to transfer playback.</p>}
    {playback && <div className="connectPlayback">
      <span className="audioDeviceName" data-tooltip={playback.title} data-tooltip-overflow="">{playback.title}</span>
      {playback.durationMs > 0 && <input
        aria-label="Spotify playback position"
        className="volumeSlider"
        type="range"
        min={0}
        max={playback.durationMs}
        step={1000}
        value={Math.min(playback.durationMs, seekPreview ?? playback.positionMs)}
        disabled={!!pending || playback.buffering}
        onChange={event => setSeekPreview(Number(event.currentTarget.value))}
        onPointerUp={event => seek(event.currentTarget)}
        onKeyUp={event => seek(event.currentTarget)}
        onBlur={event => seek(event.currentTarget)}
        onPointerCancel={() => setSeekPreview(undefined)}
      />}
      <div className="connectTransport">
        <button type="button" className="audioStageIconButton" aria-label="Previous Spotify track" disabled={!!pending} onClick={() => send({ type: "previous" })}>
          <img src="/back.svg" alt="" />
        </button>
        <button type="button" className="audioStageIconButton" aria-label={playback.playing || playback.buffering ? "Pause Spotify" : "Play Spotify"} disabled={!!pending}
          onClick={() => send({ type: playback.playing || playback.buffering ? "pause" : "play" })}>
          <img src={playback.playing || playback.buffering ? "/pause.svg" : "/play.svg"} alt="" />
        </button>
        <button type="button" className="audioStageIconButton" aria-label="Next Spotify track" disabled={!!pending} onClick={() => send({ type: "next" })}>
          <img src="/skip.svg" alt="" />
        </button>
      </div>
    </div>}
    {error && <p className="audioControlsError" role="alert">{error}</p>}
  </>;
}
