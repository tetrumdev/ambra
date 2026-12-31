import { TextField } from "../design-system/TextField";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import type { ServerAdmin } from "../api/localServer";
import { Dialog, DialogCloseButton } from "../design-system/Dialog";
import { Dropdown } from "../design-system/Dropdown";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import { sharedPlaybackKey } from "../utils/sharedPlaybackKey";
import { openDialog } from "../utils/dialogs";
import { closeInviteDialog, inviteDialog, openJoin, subscribeInviteDialog } from "../utils/inviteDialogs";
import { STAYS, appLink, inviteMessage, isAmbraLink, isInvite, joinedWith, typedCode, typedLink, webLink, type Friends, type Invite } from "../utils/invites";
import { getPersistentItem, setPersistentItem } from "../utils/persistentStorage";
import { JoinFlow, applyConnection } from "./settings/ServerSettings";
import "./InviteDialogs.css";

const words = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const nameKey = "ambra.friend-name.v1";

/** The dialogs that invite a friend and join one, and the `ambra://` links that open the latter. */
export function InviteDialogs() {
  const shown = useSyncExternalStore(subscribeInviteDialog, inviteDialog);
  useEffect(() => {
    if (!isTauri()) return;
    let stop: (() => void) | undefined;
    let disposed = false;
    const open = (urls: string[] | null) => { const link = urls?.find(isAmbraLink); if (link) openJoin(link); };
    // The link that started the app, then any that come while it runs.
    void getCurrent().then(urls => { if (!disposed) open(urls); }).catch(() => {});
    void onOpenUrl(open).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, []);
  if (!shown) return null;
  const close = () => closeInviteDialog(shown.id);
  return shown.kind === "invite" ? <InviteFriend key={shown.id} admin={shown.admin} onClose={close} /> : <JoinFriend key={shown.id} link={shown.link} onClose={close} />;
}

function Frame({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => { openDialog(dialog.current); }, []);
  const close = () => { dialog.current?.close(); onClose(); };
  return <Dialog ref={dialog} className="inviteDialog" aria-labelledby={heading} onDismiss={close}>
    <h2 id={heading}>{title}</h2>
    <DialogCloseButton onClick={close} />
    {children}
  </Dialog>;
}

/** Made but not sent anywhere yet, so opening the dialog again shows it rather than making another. */
let unsent: { admin: ServerAdmin; id: string } | null = null;

function InviteFriend({ admin, onClose }: { admin: ServerAdmin; onClose: () => void }) {
  const [invite, setInvite] = useState<Invite | null>(null);
  const [stay, setStay] = useState("24");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [joined, setJoined] = useState<string | null>(null);
  const before = useRef<Friends | null>(null);
  const make = useCallback(async () => {
    setInvite(null);
    setError("");
    setCopied(false);
    setJoined(null);
    try {
      const list = await admin<Friends>({ type: "friends" });
      before.current = list;
      const again = unsent?.admin === admin ? list.invites.find(open => open.id === unsent?.id) : undefined;
      // A server from before codes wants a name on every invite.
      const next = await admin<Invite>({ type: "invite-friend", invite: again && list.codes ? { id: again.id } : { hours: 24, ...(list.codes ? {} : { name: "Friend" }) } });
      setStay(again && list.codes ? String(again.hours ?? "") : "24");
      unsent = { admin, id: next.id };
      setInvite(next);
    } catch (reason) { setError(words(reason)); }
  }, [admin]);
  const started = useRef(false);
  useEffect(() => { if (!started.current) { started.current = true; void make(); } }, [make]);
  useEffect(() => {
    if (!invite || joined) return;
    let disposed = false;
    const timer = setInterval(() => void admin<Friends>({ type: "friends" }).then(now => {
      const friend = !disposed && before.current && joinedWith(invite, before.current, now);
      if (friend) setJoined(friend === "used" ? "" : friend.name);
    }).catch(() => {}), 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, [invite, joined, admin]);
  const changeStay = (value: string) => {
    if (!invite) return;
    const previous = stay;
    setStay(value);
    setError("");
    void admin({ type: "invite-friend", invite: { id: invite.id, hours: value ? Number(value) : null } }).catch(reason => { setStay(previous); setError(words(reason)); });
  };
  const sent = () => { unsent = null; };
  const copy = () => invite && void navigator.clipboard.writeText(webLink(invite.payload)).then(() => { sent(); setCopied(true); }, () => setError("Couldn't copy the link."));
  const share = () => invite && void navigator.share({ text: inviteMessage(invite) }).then(sent, () => {});
  if (joined !== null) return <Frame title={joined ? `${joined} joined` : "Invite used"} onClose={onClose}>
    <p className="inviteHint" role="status">They can press Listen along now. To play for them yourself, tick their name in the volume menu.</p>
    <div className="inviteActions">
      <button type="button" className="uiButton" onClick={() => void make()}>Invite someone else</button>
      <button type="button" className="uiButton uiButtonPrimary" onClick={onClose}>Done</button>
    </div>
  </Frame>;
  return <Frame title="Invite a friend" onClose={onClose}>
    <p className="inviteHint">They listen along on their own device and can add songs to the queue.</p>
    {error && <p className="settingsError" role="alert">{error}</p>}
    {!invite && error ? <div className="inviteActions"><button type="button" className="uiButton" onClick={() => void make()}>Try again</button></div> : <>
      <div className="inviteBody" aria-busy={!invite}>
        <div className="inviteQr">{invite?.svg && <img alt="Invite QR code" src={`data:image/svg+xml;utf8,${encodeURIComponent(invite.svg)}`} />}</div>
        <div className="inviteWays">
          <span className="inviteLabel">{invite && !invite.code ? "Scan it, or send the link" : "Scan it, or enter"}</span>
          {invite?.code ? <output className="inviteCode">{invite.code}</output> : !invite && <span className="inviteCode" role="status" aria-label="Making the invite">····-····</span>}
          <div className="inviteActions">
            <button type="button" className="uiButton uiButtonPrimary" disabled={!invite} onClick={copy}>{copied ? "Copied" : "Copy link"}</button>
            {"share" in navigator && <button type="button" className="uiButton" disabled={!invite} onClick={share}>Send…</button>}
          </div>
        </div>
      </div>
      <div className="inviteFoot">
        {(!invite || before.current?.codes) && <span className="inviteStay">They can stay <Dropdown label="How long they can stay" value={stay} options={STAYS} disabled={!invite} onChange={changeStay} /></span>}
        <span>Lets one person in, within 24 hours</span>
      </div>
    </>}
  </Frame>;
}

type Found = { address: string; serverName: string };
const pause = () => new Promise(resolve => setTimeout(resolve, 1000));

function JoinFriend({ link, onClose }: { link: string | null; onClose: () => void }) {
  const { setSharedPlayback } = useClientConnection();
  const [typed, setTyped] = useState(typedCode(link ?? ""));
  const [name, setName] = useState(() => getPersistentItem(nameKey) ?? "");
  const [found, setFound] = useState<Found | null>(null);
  const [pairing, setPairing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const work = async (run: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await run(); }
    catch (reason) { if (open.current) setError(words(reason)); }
    finally { if (open.current) setBusy(false); }
  };
  const find = (address: string) => work(async () => {
    const next = await invoke<Found>("read_invite", { link: address });
    if (open.current) setFound(next);
  });
  const looked = useRef(false);
  useEffect(() => { if (link && !looked.current) { looked.current = true; void find(appLink(link)); } });
  const join = () => found && work(async () => {
    setPersistentItem(nameKey, name.trim());
    const { requestId } = await invoke<{ requestId: string }>("start_pairing", { address: found.address, name: name.trim() });
    for (;;) {
      if (!open.current) { await invoke("cancel_pairing", { requestId }); return; }
      const status = await invoke<string>("poll_pairing", { address: found.address, requestId });
      if (status === "approved") break;
      if (status !== "pending") throw new Error("This invite has been used or has run out. Ask for a new one.");
      await pause();
    }
    // Whoever last chose their own music here still means to listen along now.
    setPersistentItem(sharedPlaybackKey, "true");
    await applyConnection("join_server", setSharedPlayback, { requestId });
    await setSharedPlayback(true);
    onClose();
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (found) void join();
    else { const address = typedLink(typed); if (address) void find(address); }
  };
  if (found && !isInvite(found.address)) return <Frame title={`Pair with ${found.serverName}`} onClose={onClose}>
    {pairing ? <JoinFlow server={{ name: found.serverName, address: found.address }} onCancel={onClose} onConnected={onClose} /> : <>
      <p className="inviteHint">This device gets full use of the server, once you approve it there.</p>
      <div className="inviteActions"><button type="button" className="uiButton uiButtonPrimary" onClick={() => setPairing(true)}>Pair</button></div>
    </>}
  </Frame>;
  return <Frame title={found ? `Join ${found.serverName}` : "Join a friend"} onClose={onClose}>
    <form className="inviteForm" onSubmit={submit}>
      {found ? <>
        <p className="inviteHint">Listen along with their music here, and add songs to their queue.</p>
        <label>Your name<TextField autoFocus maxLength={40} value={name} placeholder="So they know it’s you" onChange={event => setName(event.currentTarget.value)} /></label>
      </> : <label>Invite code<TextField className="inviteCodeField" autoFocus value={typed} placeholder="XXXX-XXXX"
        onChange={event => { setTyped(typedCode(event.currentTarget.value)); setError(""); }} /></label>}
      {error && <p className="settingsError" role="alert">{error}</p>}
      <div className="inviteActions">
        <button type="submit" className="uiButton uiButtonPrimary" disabled={busy || (found ? !name.trim() : !typedLink(typed))}>{busy ? found ? "Joining…" : "Looking it up…" : found ? "Join" : "Continue"}</button>
      </div>
    </form>
  </Frame>;
}
