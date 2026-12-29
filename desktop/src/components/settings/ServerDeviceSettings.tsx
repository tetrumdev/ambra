import { useEffect, useState } from "react";
import type { LocalServerAction } from "../../api/localServer";
import { getServerConnection } from "../../api/serverConnection";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./ManagedServer";
import { Dropdown } from "../../design-system/Dropdown";
import { ServerActionDialog } from "./ServerActionDialog";
import { SettingRow } from "./SettingsControls";

type PairingLink = { payload: string; svg: string | null };
type Request = { code: string; clientName: string; address: string };
type Device = { id: string; name: string; pairedAtMs: number };
type Pairing = { pending: Request[]; paired: Device[] };
type Friend = { id: string; name: string; expiresAtMs: number | null; listening: boolean };
type Invite = { id: string; name: string; hours: number | null; expiresAtMs: number };
type Friends = { friends: Friend[]; invites: Invite[] };

/** How long a friend may stay, in hours; "" until removed. */
const STAYS = [
  { value: "24", label: "For a day" },
  { value: "168", label: "For a week" },
  { value: "720", label: "For a month" },
  { value: "", label: "Until I remove them" },
];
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
        <input id={id} className="uiField serverPairInput" readOnly value={link.payload} onFocus={event => event.currentTarget.select()} />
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
  const [name, setName] = useState("");
  const [stay, setStay] = useState("24");
  const [created, setCreated] = useState<(PairingLink & { id: string; name: string }) | null>(null);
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
  // Used or removed: its link no longer lets anyone in.
  useEffect(() => { if (list && !busy) setCreated(current => current && list.invites.some(invite => invite.id === current.id) ? current : null); }, [list, busy]);
  if (!list) return null;
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); setList(await admin<Friends>({ type: "friends" })); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const invite = () => void act(async () => {
    const friend = name.trim();
    const link = await admin<PairingLink & { id: string }>({ type: "invite-friend", name: friend, hours: stay ? Number(stay) : null });
    setCreated({ ...link, name: friend });
    setName("");
  });
  const remove = (id: string) => void act(() => admin({ type: "remove-friend", id }));
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Friends{list.friends.length > 0 && ` · ${list.friends.length}`}</h2>
    <SettingRow label="Invite a friend" hint="They can listen along on their own devices and change the queue."
      help="Friends can't open your library, playlists or settings, and can't play on your devices. You can add their devices to the music, but only they set the volume there.">
      <form className="settingsActions" onSubmit={event => { event.preventDefault(); invite(); }}>
        <input className="uiField" aria-label="Friend's name" placeholder="Name" maxLength={40} value={name} onChange={event => setName(event.currentTarget.value)} />
        <Dropdown label="How long they can stay" value={stay} options={STAYS} onChange={setStay} />
        <button type="submit" className="uiButton uiButtonPrimary" disabled={busy || !name.trim()}>Create invite</button>
      </form>
    </SettingRow>
    {created && <>
      <PairingCode key={created.id} link={created} id="server-friend-link" label="Invite link" />
      <p className="settingsMuted" role="status">Send this to {created.name} within 24 hours. The link lets one device in.</p>
    </>}
    {error && <p className="settingsError" role="alert">{error}</p>}
    {list.friends.map(friend => <SettingRow key={friend.id} label={friend.name}
      hint={[friend.listening && "Listening", friend.expiresAtMs === null ? "Until you remove them" : `Until ${when(friend.expiresAtMs)}`].filter(Boolean).join(" · ")}>
      <button type="button" className="settingsLink" disabled={busy} aria-label={`Remove ${friend.name}`} onClick={() => remove(friend.id)}>Remove</button>
    </SettingRow>)}
    {list.invites.map(invite => <SettingRow key={invite.id} label={invite.name} hint={`Invited · Link works until ${when(invite.expiresAtMs)}`}>
      <button type="button" className="settingsLink" disabled={busy} aria-label={`Cancel the invite for ${invite.name}`} onClick={() => remove(invite.id)}>Cancel invite</button>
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
