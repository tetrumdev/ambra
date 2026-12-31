import { TextField } from "../../design-system/TextField";
import { useEffect, useState } from "react";
import type { LocalServerAction } from "../../api/localServer";
import { getServerConnection } from "../../api/serverConnection";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./ManagedServer";
import { openInvite } from "../../utils/inviteDialogs";
import { typedCode, type Friends } from "../../utils/invites";
import { ServerActionDialog } from "./ServerActionDialog";
import { SettingRow } from "./SettingsControls";

type PairingLink = { payload: string; svg: string | null };
type Request = { code: string; clientName: string; address: string };
type Device = { id: string; name: string; pairedAtMs: number };
type Pairing = { pending: Request[]; paired: Device[] };

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Who can use the server: devices asking to pair, and those already paired. */
export function ServerDevicesPage({ active, managed, onOpenConnection }: { active: boolean; managed: ManagedServer; onOpenConnection: () => void }) {
  return <>
    <ManagedServerHeader title="Devices" managed={managed} />
    {managed.available ? <ServerDeviceSettings key={managed.key} active={active} admin={managed.admin} />
      : <ServerUnavailable managed={managed} purpose="manage its devices" onOpenConnection={onOpenConnection} />}
  </>;
}

/** A pairing link as a QR code and as text to copy. */
function PairingCode({ link, id, label }: { link: PairingLink; id: string; label: string }) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  return <div className="serverPair">
    {link.svg && <img className="serverPairQr" alt={`Ambra ${label.toLowerCase()} QR code`} src={`data:image/svg+xml;utf8,${encodeURIComponent(link.svg)}`} />}
    <div className="serverPairLink">
      <label htmlFor={id}>{label}</label>
      <div className="settingsActions">
        <TextField id={id} className="serverPairInput" readOnly value={link.payload} onFocus={event => event.currentTarget.select()} />
        <button type="button" className="uiButton" onClick={() => {
          void navigator.clipboard.writeText(link.payload).then(() => setCopied("copied"), () => setCopied("failed"));
        }}>{copied === "copied" ? "Copied" : "Copy link"}</button>
      </div>
      {copied === "failed" && <p className="settingsError" role="alert">Could not copy the link. Select it to copy it manually.</p>}
    </div>
  </div>;
}

/** Friends listen along on their own devices and add songs; they reach nothing else on the server. */
function FriendSettings({ active, admin }: { active: boolean; admin: ManagedServer["admin"] }) {
  const [list, setList] = useState<Friends | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      // A server from before friends has none to list; saying so again under every page isn't needed.
      try { const next = await admin<Friends>({ type: "friends" }); if (!disposed) setList(next); } catch { /* Read again below. */ }
      if (!disposed) timer = setTimeout(refresh, 3000);
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, busy, admin]);
  if (!list) return null;
  const remove = async (id: string) => {
    setBusy(true);
    setError("");
    try { await admin({ type: "remove-friend", id }); setList(await admin<Friends>({ type: "friends" })); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Friends{list.friends.length > 0 && ` · ${list.friends.length}`}</h2>
    <SettingRow label="Invite a friend" hint="They can listen along on their own devices and change the queue."
      help="Friends can't open your library, playlists or settings, and can't play on your devices. You can add their devices to the music, but only they set the volume there.">
      <button type="button" className="uiButton uiButtonPrimary" onClick={() => openInvite(admin)}>Invite</button>
    </SettingRow>
    {error && <p className="settingsError" role="alert">{error}</p>}
    {list.friends.map(friend => <SettingRow key={friend.id} label={friend.name}
      hint={[friend.listening && "Listening", friend.expiresAtMs === null ? "Until you remove them" : `Until ${when(friend.expiresAtMs)}`].filter(Boolean).join(" · ")}>
      <button type="button" className="settingsLink" disabled={busy} aria-label={`Remove ${friend.name}`} onClick={() => void remove(friend.id)}>Remove</button>
    </SettingRow>)}
    {list.invites.map(invite => <SettingRow key={invite.id} label={invite.name || (invite.code ? `Invite ${typedCode(invite.code)}` : "Invite")} hint={`Not used yet · Works until ${when(invite.expiresAtMs)}`}>
      <button type="button" className="settingsLink" disabled={busy} aria-label={`Cancel ${invite.name ? `the invite for ${invite.name}` : `invite ${invite.code ?? ""}`}`} onClick={() => void remove(invite.id)}>Cancel invite</button>
    </SettingRow>)}
  </div>;
}

function ServerDeviceSettings({ active, admin }: { active: boolean; admin: ManagedServer["admin"] }) {
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [link, setLink] = useState<PairingLink | null>(null);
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
      {link && <PairingCode link={link} id="services-server-pair-link" label="Pairing link" />}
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
    <FriendSettings active={active} admin={admin} />
    {confirm && active && <ServerActionDialog onDismiss={() => setConfirm(null)} confirmation={{
      title: `Revoke access for ${confirm.name}?`,
      description: "The device will disconnect and need to pair again to use this server.",
      confirm: "Revoke access",
      run: () => void act({ type: "revoke", client: confirm.id }, `Access revoked for ${confirm.name}.`),
    }} />}
  </>;
}
