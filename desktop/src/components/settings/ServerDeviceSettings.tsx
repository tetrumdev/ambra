import { useEffect, useState } from "react";
import type { LocalServerAction } from "../../api/localServer";
import { getServerConnection } from "../../api/serverConnection";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./ManagedServer";
import { ServerActionDialog } from "./ServerActionDialog";
import { SettingRow } from "./SettingsControls";

type PairingLink = { payload: string; svg: string | null };
type Request = { code: string; clientName: string; address: string };
type Device = { id: string; name: string; pairedAtMs: number };
type Pairing = { pending: Request[]; paired: Device[] };

/** Who can use the server: devices asking to pair, and those already paired. */
export function ServerDevicesPage({ active, managed, onOpenConnection }: { active: boolean; managed: ManagedServer; onOpenConnection: () => void }) {
  return <>
    <ManagedServerHeader title="Devices" managed={managed} />
    {managed.available ? <ServerDeviceSettings key={managed.key} active={active} admin={managed.admin} />
      : <ServerUnavailable managed={managed} purpose="manage its devices" onOpenConnection={onOpenConnection} />}
  </>;
}

function ServerDeviceSettings({ active, admin }: { active: boolean; admin: ManagedServer["admin"] }) {
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [link, setLink] = useState<PairingLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Device | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  useEffect(() => {
    if (!active || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const value = await admin<Pairing>({ type: "pairing" });
        if (!disposed) { setPairing(value); setPollError(""); }
      } catch (reason) {
        if (!disposed) setPollError(String(reason));
      } finally {
        if (!disposed) timer = setTimeout(refresh, 2000);
      }
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, busy, admin]);
  const act = async (action: LocalServerAction, feedback: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await admin(action);
      setPairing(await admin<Pairing>({ type: "pairing" }));
      setMessage(feedback);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const showLink = async () => {
    setBusy(true);
    setError("");
    setCopied(false);
    try { setLink(await admin<PairingLink>({ type: "pairing-link" })); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const thisDevice = getServerConnection()?.clientId;
  return <>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel">Pair a device</h2>
      <SettingRow label="Pairing code" hint="Scan it, or paste its link into Ambra on the other device. Its request then appears here.">
        <button type="button" className="uiButton uiButtonPrimary" disabled={busy} onClick={() => {
          if (link) setLink(null); else void showLink();
        }}>{link ? "Hide pairing code" : "Show pairing code"}</button>
      </SettingRow>
      {link && <div className="serverPair">
        {link.svg && <img className="serverPairQr" alt="Ambra pairing QR code" src={`data:image/svg+xml;utf8,${encodeURIComponent(link.svg)}`} />}
        <div className="serverPairLink">
          <label htmlFor="services-server-pair-link">Pairing link</label>
          <div className="settingsActions">
            <input id="services-server-pair-link" className="uiField serverPairInput" readOnly value={link.payload}
              onFocus={event => event.currentTarget.select()} />
            <button type="button" className="uiButton" onClick={() => {
              void navigator.clipboard.writeText(link.payload).then(() => { setCopied(true); setError(""); })
                .catch(() => setError("Could not copy the link. Select the pairing link to copy it manually."));
            }}>{copied ? "Copied" : "Copy link"}</button>
          </div>
        </div>
      </div>}
      {pairing?.pending.map(({ code, clientName, address }) => <SettingRow key={code} label={`${clientName} wants to pair`}
        hint={`Check that it shows ${code.slice(0, 3)} ${code.slice(3)} · ${address}`}>
        <div className="settingsActions">
          <button type="button" className="uiButton uiButtonPrimary" disabled={busy} aria-label={`Approve ${clientName}`}
            onClick={() => void act({ type: "approve", code }, `${clientName} paired.`)}>Approve</button>
          <button type="button" className="uiButton" disabled={busy} aria-label={`Deny ${clientName}`}
            onClick={() => void act({ type: "deny", code }, `Request from ${clientName} denied.`)}>Deny</button>
        </div>
      </SettingRow>)}
      {message && <p className="settingsMuted" role="status">{message}</p>}
      {(error || pollError) && <p className="settingsError" role="alert">{error || pollError}</p>}
    </div>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel">Paired devices{pairing && ` · ${pairing.paired.length}`}</h2>
      {!pairing && !pollError && <p className="settingsMuted" role="status">Reading paired devices…</p>}
      {pairing && !pairing.paired.length && <p className="settingsMuted">No devices have been paired yet.</p>}
      {pairing && [...pairing.paired].sort((a, b) => b.pairedAtMs - a.pairedAtMs).map(device => <SettingRow key={device.id} label={device.name}
        hint={`${device.id === thisDevice ? "This device · " : ""}Paired ${new Date(device.pairedAtMs).toLocaleDateString()}`}>
        <button type="button" className="settingsLink" disabled={busy} aria-label={`Revoke access for ${device.name}`}
          onClick={() => setConfirm(device)}>Revoke</button>
      </SettingRow>)}
    </div>
    {confirm && active && <ServerActionDialog onDismiss={() => setConfirm(null)} confirmation={{
      title: `Revoke access for ${confirm.name}?`,
      description: "The device will disconnect and need to pair again to use this server.",
      confirm: "Revoke access",
      run: () => void act({ type: "revoke", client: confirm.id }, `Access revoked for ${confirm.name}.`),
    }} />}
  </>;
}
