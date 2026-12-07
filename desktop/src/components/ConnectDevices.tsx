import { useEffect, useRef, useState } from "react";
import {
  connectStatus, followConnectStatus, mergeConnectDevices, scanSpotifyReceivers, sendConnectCommand,
  type ConnectCommand, type ConnectProvider, type ConnectStatus, type LanReceiver, type RepeatMode,
} from "../api/connect";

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
  const sampledAt = useRef(0);
  const live = useRef(false);
  const [clock, setClock] = useState(0);
  const [receivers, setReceivers] = useState<LanReceiver[]>([]);
  const [statusError, setStatusError] = useState<string>();
  const [commandError, setCommandError] = useState<string>();
  const [pending, setPending] = useState<ConnectCommand>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const receive = (result: ConnectStatus) => {
      if (controller.signal.aborted) return;
      sampledAt.current = performance.now();
      setClock(sampledAt.current);
      setStatus(result);
      setStatusError(undefined);
    };
    const poll = async () => {
      try {
        receive(await connectStatus(provider, controller.signal));
      } catch (error) {
        if (controller.signal.aborted) return;
        setStatus(undefined);
        setStatusError(error instanceof Error ? error.message : "Could not reach Spotify Connect.");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, REFRESH_MS);
    };
    const stream = async () => {
      try {
        if (!await followConnectStatus(provider, controller.signal, result => {
          if (!controller.signal.aborted) live.current = true;
          receive(result);
        })) {
          if (!controller.signal.aborted) await poll();
          return;
        }
      } catch {
        if (!controller.signal.aborted) await pollOnce();
      }
      if (!controller.signal.aborted) {
        live.current = false;
        timer = setTimeout(stream, REFRESH_MS);
      }
    };
    const pollOnce = async () => {
      try { receive(await connectStatus(provider, controller.signal)); }
      catch { if (!controller.signal.aborted) setStatusError("Could not reach Spotify Connect."); }
    };
    void stream();
    return () => { live.current = false; controller.abort(); clearTimeout(timer); };
  }, [active, provider, refresh]);

  useEffect(() => {
    if (!active || status?.state !== "ready") return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const scan = async () => {
      try {
        const result = await scanSpotifyReceivers();
        if (!disposed) setReceivers(result);
      } catch {
        if (!disposed) setReceivers([]);
      }
      if (!disposed) timer = setTimeout(scan, 30_000);
    };
    void scan();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, status?.state]);

  useEffect(() => {
    if (!active || !status?.playback?.playing || status.playback.buffering) return;
    const timer = setInterval(() => setClock(performance.now()), 500);
    return () => clearInterval(timer);
  }, [active, status?.playback?.playing, status?.playback?.buffering]);

  const commandRequest = useRef<AbortController | null>(null);
  useEffect(() => () => commandRequest.current?.abort(), []);
  const send = (command: ConnectCommand) => {
    if (commandRequest.current) return;
    const controller = new AbortController();
    commandRequest.current = controller;
    setCommandError(undefined);
    setPending(command);
    void sendConnectCommand(provider, command, controller.signal).then(() => {
      if (!controller.signal.aborted && (command.type === "queue" || command.type === "start")) {
        setQueueUri(value => value.trim() === command.uri ? "" : value);
      }
    }).catch(error => {
      if (!controller.signal.aborted) setCommandError(error instanceof Error ? error.message : "Could not control playback.");
    }).finally(() => {
      if (controller.signal.aborted) return;
      commandRequest.current = null;
      setPending(undefined);
      if (!live.current) setRefresh(count => count + 1);
    });
  };
  const [seekPreview, setSeekPreview] = useState<number>();
  const [volumePreview, setVolumePreview] = useState<number>();
  const [queueUri, setQueueUri] = useState("");
  useEffect(() => {
    setVolumePreview(undefined);
    setSeekPreview(undefined);
  }, [status?.activeDeviceId, status?.playback?.title]);
  const commitVolume = (input: HTMLInputElement) => {
    if (volumePreview === undefined) return;
    setVolumePreview(undefined);
    send({ type: "volume", percent: Number(input.value) });
  };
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
  const devices = mergeConnectDevices(status.devices, receivers);
  const controls = status.controls;
  const blocked = (action: string) => !!pending || !!controls?.disallowed.includes(action);
  const progress = playback?.playing && !playback.buffering ? Math.max(0, clock - sampledAt.current) : 0;
  return <>
    <div className="audioDeviceList" role="group" aria-label="Spotify Connect devices">
      {devices.map(device => {
        const sharesName = device.local && devices.some(other =>
          other.id !== device.id && other.name.trim().toLowerCase() === device.name.trim().toLowerCase());
        const label = sharesName ? `${device.name} (this server)` : device.name;
        return <button
          key={device.id}
          type="button"
          className="uiMenuOption"
          aria-current={device.id === status.activeDeviceId ? "true" : undefined}
          disabled={!!pending || !device.canTransfer}
          onClick={() => send({ type: "transfer", deviceId: device.id })}
        >
          <span className="uiMenuCheck" aria-hidden="true" />
          <span className="audioDeviceName"
            data-tooltip={device.restricted && !device.canTransfer ? "Spotify restricts control of this device" : label}
            data-tooltip-overflow={device.restricted && !device.canTransfer ? undefined : ""}>{label}</span>
        </button>;
      })}
    </div>
    {status.webAuthorizationRequired &&
      <p className="audioControlsNote">To find more account devices, authorize Spotify Web API access on Ambra Server.</p>}
    {devices.some(device => device.requiresActivation && !device.canTransfer) &&
      <p className="audioControlsNote">Start Spotify on an unavailable device to enable transfers.</p>}
    {pending?.type === "transfer" && <p className="audioControlsNote" role="status">{
      devices.find(device => device.id === pending.deviceId)?.requiresActivation
        ? "Connecting to Spotify receiver…"
        : "Transferring playback…"
    }</p>}
    {!playback && !pending && <p className="audioControlsNote">Start a Spotify track to transfer playback.</p>}
    {(playback || status.activeDeviceId) && <div className="connectPlayback">
      {playback && <span className="audioDeviceName" data-tooltip={playback.title} data-tooltip-overflow="">{playback.title}</span>}
      {playback && playback.durationMs > 0 && <input
        aria-label="Spotify playback position"
        className="volumeSlider"
        type="range"
        min={0}
        max={playback.durationMs}
        step={1000}
        value={Math.min(playback.durationMs, seekPreview ?? playback.positionMs + progress)}
        disabled={blocked("seeking") || playback.buffering}
        onChange={event => setSeekPreview(Number(event.currentTarget.value))}
        onPointerUp={event => seek(event.currentTarget)}
        onKeyUp={event => seek(event.currentTarget)}
        onBlur={event => seek(event.currentTarget)}
        onPointerCancel={() => setSeekPreview(undefined)}
      />}
      <div className="connectTransport">
        <button type="button" className="audioStageIconButton" aria-label="Previous Spotify track" disabled={blocked("skipping_prev")} onClick={() => send({ type: "previous" })}>
          <img src="/back.svg" alt="" />
        </button>
        <button type="button" className="audioStageIconButton" aria-label={playback?.playing || playback?.buffering ? "Pause Spotify" : "Play Spotify"} disabled={blocked(playback?.playing || playback?.buffering ? "pausing" : "resuming")}
          onClick={() => send({ type: playback?.playing || playback?.buffering ? "pause" : "play" })}>
          <img src={playback?.playing || playback?.buffering ? "/pause.svg" : "/play.svg"} alt="" />
        </button>
        <button type="button" className="audioStageIconButton" aria-label="Next Spotify track" disabled={blocked("skipping_next")} onClick={() => send({ type: "next" })}>
          <img src="/skip.svg" alt="" />
        </button>
      </div>
    </div>}
    {status.activeDeviceId && controls && <div className="connectPlayback">
      {controls.supportsVolume && controls.volumePercent !== null &&
        <input aria-label="Spotify volume" className="volumeSlider" type="range" min={0} max={100}
          value={volumePreview ?? controls.volumePercent} disabled={!!pending}
          onChange={event => setVolumePreview(Number(event.currentTarget.value))}
          onPointerUp={event => commitVolume(event.currentTarget)}
          onKeyUp={event => commitVolume(event.currentTarget)}
          onBlur={event => commitVolume(event.currentTarget)}
          onPointerCancel={() => setVolumePreview(undefined)} />}
      <div className="connectOptions">
        {controls.shuffle !== null && <button type="button" className="uiMenuOption" aria-pressed={controls.shuffle}
          disabled={blocked("toggling_shuffle")} onClick={() => send({ type: "shuffle", enabled: !controls.shuffle })}>
          Shuffle
        </button>}
        {controls.repeat !== null && <label>
          Repeat{" "}
          <select aria-label="Spotify repeat mode" value={controls.repeat} disabled={!!pending}
            onChange={event => send({ type: "repeat", mode: event.currentTarget.value as RepeatMode })}>
            <option value="off">Off</option>
            <option value="context" disabled={blocked("toggling_repeat_context")}>All</option>
            <option value="track" disabled={blocked("toggling_repeat_track")}>Track</option>
          </select>
        </label>}
      </div>
      <form className="connectQueue" onSubmit={event => {
        event.preventDefault();
        if (queueUri.trim()) send({ type: "queue", uri: queueUri.trim() });
      }}>
        <input aria-label="Spotify track or episode URI" placeholder="Spotify track or episode URI"
          value={queueUri} onChange={event => setQueueUri(event.currentTarget.value)} />
        <div className="connectOptions">
          <button type="submit" className="uiMenuOption" disabled={blocked("adding_to_queue") || !queueUri.trim()}>Add to queue</button>
          <button type="button" className="uiMenuOption" disabled={!!pending || !queueUri.trim()}
            onClick={() => send({ type: "start", uri: queueUri.trim() })}>Play on Spotify</button>
        </div>
      </form>
    </div>}
    {error && <p className="audioControlsError" role="alert">{error}</p>}
  </>;
}
