import { moveMenuFocus } from "../design-system/menuNavigation";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  connectStatus, followConnectStatus, mergeConnectDevices, scanSpotifyReceivers, sendConnectCommand,
  type ConnectCommand, type ConnectProvider, type ConnectStatus, type LanReceiver, type RepeatMode,
} from "../api/connect";
import { serverConnectionSignal } from "../api/serverConnection";

const RETRY_MS = 1000;
const STATUS_REFRESH_MS = 5000;
const LAN_REFRESH_MS = 15_000;

export function ConnectDevices({ provider, connected, active = true, linked = false }: {
  provider: ConnectProvider;
  connected: boolean;
  active?: boolean;
  linked?: boolean;
}) {
  if (!connected) return <p className="uiMessage connectMessage">Connect to Ambra Server to use Spotify Connect.</p>;
  return <DeviceControls key={provider} provider={provider} active={active} linked={linked} />;
}

function DeviceControls({ provider, active, linked }: {
  provider: ConnectProvider;
  active: boolean;
  linked: boolean;
}) {
  const [status, setStatus] = useState<ConnectStatus>();
  const live = useRef(false);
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
      setStatus(previous => result.state === "connecting" && previous && previous.state !== "signedOut"
        ? { ...previous, state: result.state, error: result.error }
        : result);
      setStatusError(undefined);
    };
    const poll = async () => {
      try {
        receive(await connectStatus(provider, controller.signal));
      } catch (error) {
        if (controller.signal.aborted) return;
        setStatusError(error instanceof Error ? error.message : "Could not reach Spotify Connect.");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, STATUS_REFRESH_MS);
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
        timer = setTimeout(stream, RETRY_MS);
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
        // Retain the last completed LAN scan when a scan fails.
      }
      if (!disposed) timer = setTimeout(scan, LAN_REFRESH_MS);
    };
    void scan();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, status?.state]);

  const commandRequest = useRef(false);
  const send = (command: ConnectCommand) => {
    if (commandRequest.current) return;
    const signal = serverConnectionSignal();
    commandRequest.current = true;
    setCommandError(undefined);
    setPending(command);
    void sendConnectCommand(provider, command, signal).catch(error => {
      if (!signal.aborted) setCommandError(error instanceof Error ? error.message : "Could not control playback.");
    }).finally(() => {
      commandRequest.current = false;
      if (signal.aborted) return;
      setPending(undefined);
      if (!live.current) setRefresh(count => count + 1);
    });
  };
  const [volumePreview, setVolumePreview] = useState<number>();
  useEffect(() => setVolumePreview(undefined), [status?.activeDeviceId, linked]);
  const commitVolume = (input: HTMLInputElement) => {
    if (volumePreview === undefined) return;
    setVolumePreview(undefined);
    send({ type: "volume", percent: Number(input.value) });
  };
  const updating = Boolean(statusError || status?.state === "connecting");
  const message = statusError ?? (!status ? "Loading Spotify Connect…" :
    status.state === "signedOut" ? "Sign in to Spotify in Settings → Server → Settings." :
    status.state === "connecting" ? status.error ?? "Connecting to Spotify…" : null);
  const disconnect = linked && <button type="button" className="uiButton connectDisconnect"
    disabled={!!pending} onClick={() => send({ type: "disconnect" })}>
    Return to Ambra playback
  </button>;
  if (!status || status.state === "signedOut" || (updating && status.devices.length === 0)) return <>
    <p className="uiMessage connectMessage" role={statusError ? "alert" : "status"}>{message}</p>
    {disconnect}
    {commandError && <p className="uiMessage connectMessage" role="alert">{commandError}</p>}
  </>;

  const error = commandError ?? (updating ? null : status.error);
  const devices = mergeConnectDevices(status.devices.filter(device => !device.local), receivers);
  const controls = status.controls;
  const blocked = (action: string) => updating || !!pending || !!controls?.disallowed.includes(action);
  const volume = controls?.supportsVolume && controls.volumePercent !== null ? volumePreview ?? controls.volumePercent : null;
  return <>
    <div className="audioDeviceList" role="group" aria-label="Spotify Connect devices" onKeyDown={event => moveMenuFocus(event)}>
      <span className="uiMenuHeading">Devices</span>
      {devices.length === 0 && <p className="uiMessage connectMessage">No Spotify devices found.</p>}
      {devices.map(device => (
        <button
          key={device.id}
          type="button"
          className="uiMenuOption connectDevice"
          aria-current={device.id === status.activeDeviceId ? "true" : undefined}
          disabled={!!pending || updating || !device.canTransfer}
          onClick={() => send({ type: "transfer", deviceId: device.id })}
        >
          <span className="audioDeviceName"
            data-tooltip={device.restricted && !device.canTransfer ? "Spotify restricts control of this device" : device.name}
            data-tooltip-overflow={device.restricted && !device.canTransfer ? undefined : ""}>{device.name}</span>
          <span className="uiMenuCheck" aria-hidden="true" />
        </button>
      ))}
    </div>
    {updating && <p className="uiMessage connectMessage" role="status">{message}</p>}
    {status.webAuthorizationRequired &&
      <p className="uiMessage connectMessage">To find more account devices, authorize Spotify Web API access on Ambra Server.</p>}
    {devices.some(device => device.requiresActivation && !device.canTransfer) &&
      <p className="uiMessage connectMessage">Start Spotify on an unavailable device to enable transfers.</p>}
    {pending?.type === "transfer" && <p className="uiMessage connectMessage" role="status">{
      devices.find(device => device.id === pending.deviceId)?.requiresActivation
        ? "Connecting to Spotify receiver…"
        : "Transferring playback…"
    }</p>}
    {disconnect}
    {error && <p className="uiMessage connectMessage" role="alert">{error}</p>}
    {linked && status.activeDeviceId && controls && <div className="connectSettings">
      {status.activeDeviceId && volume !== null && <div className="connectVolume">
        <img src={volume === 0 ? "/volume-muted.svg" : "/volume-high.svg"} alt="" />
        <input aria-label="Spotify volume" aria-valuetext={`${volume}%`} className="volumeSlider"
          type="range" min={0} max={100} value={volume} disabled={updating || !!pending}
          style={{ "--volume": `${volume}%` } as CSSProperties}
          onChange={event => setVolumePreview(Number(event.currentTarget.value))}
          onPointerUp={event => commitVolume(event.currentTarget)}
          onKeyUp={event => commitVolume(event.currentTarget)}
          onBlur={event => commitVolume(event.currentTarget)}
          onPointerCancel={() => setVolumePreview(undefined)} />
        <span aria-hidden="true">{volume}%</span>
      </div>}
      {(controls.shuffle !== null || controls.repeat !== null) && <div className="connectOptions">
        {controls.shuffle !== null && <button type="button" className="uiButton" aria-pressed={controls.shuffle}
          disabled={blocked("toggling_shuffle")} onClick={() => send({ type: "shuffle", enabled: !controls.shuffle })}>
          Shuffle
        </button>}
        {controls.repeat !== null && <label className="connectRepeat">
          Repeat
          <select className="uiField" aria-label="Spotify repeat mode" value={controls.repeat} disabled={updating || !!pending}
            onChange={event => send({ type: "repeat", mode: event.currentTarget.value as RepeatMode })}>
            <option value="off">Off</option>
            <option value="context" disabled={blocked("toggling_repeat_context")}>All</option>
            <option value="track" disabled={blocked("toggling_repeat_track")}>Track</option>
          </select>
        </label>}
      </div>}
    </div>}
  </>;
}
