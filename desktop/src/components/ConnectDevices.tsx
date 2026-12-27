import { moveMenuFocus } from "../design-system/menuNavigation";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  mergeConnectDevices, scanConnectReceivers, sendConnectCommand,
  type ConnectCommand, type ConnectProvider, type LanReceiver,
} from "../api/connect";
import { serverConnectionSignal } from "../api/serverConnection";
import { useConnectStatus } from "../hooks/useConnectStatus";
import { musicProviderName } from "../utils/musicProviderName";

const LAN_REFRESH_MS = 15_000;
/** The name under which Spotify lists Ambra's own lossless player. It is also what Spotify's app shows for pairing. */
const OWN_PLAYER = "Ambra Soloist Pairing";

export function ConnectDevices({ provider, connected, active = true, linked = false }: {
  provider: ConnectProvider;
  connected: boolean;
  active?: boolean;
  linked?: boolean;
}) {
  if (!connected) return <p className="uiMessage connectMessage">Connect to Ambra Server to use {musicProviderName(provider)} Connect.</p>;
  return <DeviceControls key={provider} provider={provider} active={active} linked={linked} />;
}

function DeviceControls({ provider, active, linked }: {
  provider: ConnectProvider;
  active: boolean;
  linked: boolean;
}) {
  const name = musicProviderName(provider);
  const { status, statusError, refreshAfterCommand } = useConnectStatus(provider, active);
  const [receivers, setReceivers] = useState<LanReceiver[]>([]);
  const [commandError, setCommandError] = useState<string>();
  const [pending, setPending] = useState<ConnectCommand>();

  useEffect(() => {
    if (!active || status?.state !== "ready") return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const scan = async () => {
      try {
        const result = await scanConnectReceivers();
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
      refreshAfterCommand();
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
  const message = statusError ?? (!status ? `Loading ${name} Connect…` :
    status.state === "signedOut" ? `Sign in to ${name} in Settings → Services.` :
    status.state === "connecting" ? status.error ?? `Connecting to ${name}…` : null);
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
  const devices = mergeConnectDevices(status.devices.filter(device => !device.local), receivers)
    .map(device => device.name === OWN_PLAYER ? { ...device, name: "This app", own: true } : { ...device, own: false });
  const controls = status.controls;
  const volume = controls?.supportsVolume && controls.volumePercent !== null ? volumePreview ?? controls.volumePercent : null;
  return <>
    <div className="audioDeviceList" role="group" aria-label={`${name} Connect devices`} onKeyDown={event => moveMenuFocus(event)}>
      <span className="uiMenuHeading">Devices</span>
      {devices.length === 0 && <p className="uiMessage connectMessage">No {name} devices found.</p>}
      {devices.map(device => (
        <button
          key={device.id}
          type="button"
          className="uiMenuOption connectDevice"
          aria-current={device.id === status.activeDeviceId ? "true" : undefined}
          disabled={!!pending || updating || !device.canTransfer}
          onClick={() => {
            if (!device.own) send({ type: "transfer", deviceId: device.id });
            else if (linked) send({ type: "disconnect" });
          }}
        >
          <span className="audioDeviceName"
            data-tooltip={device.restricted && !device.canTransfer ? `${name} restricts control of this device` : device.name}
            data-tooltip-overflow={device.restricted && !device.canTransfer ? undefined : ""}>{device.name}</span>
          <span className="uiMenuCheck" aria-hidden="true" />
        </button>
      ))}
    </div>
    {updating && <p className="uiMessage connectMessage" role="status">{message}</p>}
    {status.webAuthorizationRequired &&
      <p className="uiMessage connectMessage">To find more account devices, authorize {name} Web API access on Ambra Server.</p>}
    {devices.some(device => device.requiresActivation && !device.canTransfer) &&
      <p className="uiMessage connectMessage">Start {name} on an unavailable device to enable transfers.</p>}
    {pending?.type === "transfer" && <p className="uiMessage connectMessage" role="status">{
      devices.find(device => device.id === pending.deviceId)?.requiresActivation
        ? `Connecting to ${name} receiver…`
        : "Transferring playback…"
    }</p>}
    {disconnect}
    {error && <p className="uiMessage connectMessage" role="alert">{error}</p>}
    {linked && status.activeDeviceId && volume !== null && <div className="connectSettings">
      <div className="connectVolume">
        <img src={volume === 0 ? "/volume-muted.svg" : "/volume-high.svg"} alt="" />
        <input aria-label={`${name} volume`} aria-valuetext={`${volume}%`} className="volumeSlider"
          type="range" min={0} max={100} value={volume} disabled={updating || !!pending}
          style={{ "--volume": `${volume}%` } as CSSProperties}
          onChange={event => setVolumePreview(Number(event.currentTarget.value))}
          onPointerUp={event => commitVolume(event.currentTarget)}
          onKeyUp={event => commitVolume(event.currentTarget)}
          onBlur={event => commitVolume(event.currentTarget)}
          onPointerCancel={() => setVolumePreview(undefined)} />
        <span aria-hidden="true">{volume}%</span>
      </div>
    </div>}
  </>;
}
