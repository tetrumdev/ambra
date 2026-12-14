import { useEffect, useState } from "react";
import { localServerAction, type LocalServerAction, type ServerAdmin } from "../../api/localServer";
import { ServerActionDialog } from "./ServerActionDialog";
import { SettingRow } from "./SettingsControls";

type PairingLink = { payload: string; svg: string | null };
type Request = { code: string; clientName: string; address: string };
type Device = { id: string; name: string; pairedAtMs: number };
type Pairing = { pending: Request[]; paired: Device[] };

export function ServerDeviceSettings({ active, disabled, pairedClients, onChanged, admin = localServerAction }: {
  active: boolean;
  admin?: ServerAdmin;
  disabled: boolean;
  pairedClients: number;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [link, setLink] = useState<PairingLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Device | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  useEffect(() => {
    if (!open || !active || busy) return;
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
  }, [active, open, busy, admin]);
  const act = async (action: LocalServerAction, feedback: string) => {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await admin(action);
      setPairing(await admin<Pairing>({ type: "pairing" }));
      setMessage(feedback);
      onChanged();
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
  return <details className="serverSettingsDisclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Devices <span className="settingsMuted">{pairedClients} paired</span></summary>
    <SettingRow label="Pair a new device" hint="Scan a QR code or paste the pairing link into Ambra on another device.">
      <button type="button" className="uiButton" disabled={busy || disabled} onClick={() => {
        if (link) setLink(null); else void showLink();
      }}>{link ? "Hide pairing code" : busy && !pairing ? "Preparing…" : "Show pairing code"}</button>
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
        <p className="settingsMuted">Match the six-digit code on the other device to its request below.</p>
      </div>
    </div>}
    {!pairing && !pollError && <p className="settingsMuted" role="status">Reading paired devices…</p>}
    {pairing && <>
      <h3>Pairing requests</h3>
      {!pairing.pending.length && <p className="settingsMuted">No devices are waiting to pair.</p>}
      {pairing.pending.map(({ code, clientName, address }) => <SettingRow key={code} label={clientName} hint={`Code ${code.slice(0, 3)} ${code.slice(3)} · ${address}`}>
        <div className="settingsActions">
          <button type="button" className="uiButton uiButtonPrimary" disabled={busy || disabled} aria-label={`Approve ${clientName}`}
            onClick={() => void act({ type: "approve", code }, `${clientName} paired.`)}>Approve</button>
          <button type="button" className="uiButton" disabled={busy || disabled} aria-label={`Deny ${clientName}`}
            onClick={() => void act({ type: "deny", code }, `Request from ${clientName} denied.`)}>Deny</button>
        </div>
      </SettingRow>)}
      <h3>Paired devices</h3>
      {!pairing.paired.length && <p className="settingsMuted">No devices have been paired yet.</p>}
      {pairing.paired.map(device => <SettingRow key={device.id} label={device.name}
        hint={`Paired ${new Date(device.pairedAtMs).toLocaleDateString()}`}>
        <button type="button" className="uiButton" disabled={busy || disabled} aria-label={`Revoke access for ${device.name}`}
          onClick={() => setConfirm(device)}>Revoke access</button>
      </SettingRow>)}
    </>}
    {message && <p className="settingsMuted" role="status">{message}</p>}
    {(error || pollError) && <p className="settingsError" role="alert">{error || pollError}</p>}
    {confirm && <ServerActionDialog onDismiss={() => setConfirm(null)} confirmation={{
      title: `Revoke access for ${confirm.name}?`,
      description: "The device will disconnect and need to pair again to use this server.",
      confirm: "Revoke access",
      run: () => void act({ type: "revoke", client: confirm.id }, `Access revoked for ${confirm.name}.`),
    }} />}
  </details>;
}
