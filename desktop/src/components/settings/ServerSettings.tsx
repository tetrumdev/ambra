import { TextField } from "../../design-system/TextField";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { connectToServer, getServerConnection, subscribeServerConnection, type ConnectionMethod } from "../../api/serverConnection";
import { useClientConnection } from "../../hooks/ClientConnectionContext";
import { flushPersistentState } from "../../utils/persistentStorage";
import { flushServerState, withServerStateTransition } from "../../utils/serverState";
import { Help, SettingRow, Toggle } from "./SettingsControls";
import { ServerUpdate } from "./ServerUpdate";
import { openJoin } from "../../utils/inviteDialogs";
import { isInvite } from "../../utils/invites";
import { Dropdown } from "../../design-system/Dropdown";
import {
  MAIN_SESSION, coreOutputs, coreSession, coreSessions, createCoreSession, removeCoreSession, renameCoreSession, setCoreSession, subscribeCore, syncCoreSettings,
  type CoreSession,
} from "../../api/core";

type Discovered = { id: string; name: string; version: string; address: string };
type PairingStarted = { requestId: string; code: string; address: string; serverName: string };
type SavedServer = { id: string; name: string; address: string; publicKey: string | null; selected: boolean };
type ConnectionCommand = "join_server" | "leave_server" | "connect_local_desktop" | "connect_saved_server" | "forget_saved_server" | "set_connection_method";

const connectionMethods: { value: ConnectionMethod | ""; label: string }[] = [
  { value: "", label: "Automatic" },
  { value: "Lan", label: "Local network" },
  { value: "Public", label: "Internet (direct)" },
  { value: "HyperDHT", label: "HyperDHT" },
  { value: "TcpPunch", label: "Direct TCP (Nostr)" },
  { value: "Pwnat", label: "pwnat" },
  { value: "Tailcat", label: "Tailcat" },
];

/** Save both owners before changing the optional server; leave the local player mounted. */
export async function applyConnection(command: ConnectionCommand, setSharedPlayback: (shared: boolean, remember?: boolean) => Promise<void>, args?: Record<string, unknown>) {
  window.dispatchEvent(new Event("ambra:save-session"));
  await flushPersistentState();
  await withServerStateTransition(async () => {
    await invoke(command, args);
    await setSharedPlayback(false, false);
    await connectToServer();
  });
}

export function JoinFlow({ server, onCancel, onConnected }: {
  server: { name: string; address: string };
  onCancel: () => void;
  onConnected: () => void;
}) {
  const { setSharedPlayback } = useClientConnection();
  const completed = useRef(onConnected);
  completed.current = onConnected;
  const [pairing, setPairing] = useState<PairingStarted | null>(null);
  const invited = server.address.includes("?invite=");
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    let disposed = false;
    let started: Promise<PairingStarted> | undefined;
    // Let StrictMode finish its development remount before starting native pairing.
    // Two concurrent starts share a device identity and invalidate each other.
    queueMicrotask(() => {
      if (disposed) return;
      started = invoke<PairingStarted>("start_pairing", { address: server.address });
      void started.then(value => { if (!disposed) setPairing(value); })
        .catch(reason => { if (!disposed) setError(String(reason)); });
    });
    return () => {
      disposed = true;
      void started?.then(value => invoke("cancel_pairing", { requestId: value.requestId })).catch(() => {});
    };
  }, [server.address]);
  useEffect(() => {
    if (!pairing) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const status = await invoke<string>("poll_pairing", { address: pairing.address, requestId: pairing.requestId });
        if (disposed) return;
        if (status === "approved") {
          await applyConnection("join_server", setSharedPlayback, { requestId: pairing.requestId });
          completed.current();
        }
        else if (status === "denied") setError(`${pairing.serverName} refused this device.`);
        else if (status === "expired") setError("The pairing request expired. Try again.");
        else timer = setTimeout(poll, 1500);
      } catch (reason) { if (!disposed) setError(String(reason)); }
    };
    // An invite lets this device in at once.
    timer = setTimeout(poll, invited ? 0 : 1500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [pairing, invited, setSharedPlayback]);
  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyStatus("copied");
    } catch { setCopyStatus("failed"); }
  };
  return <div className="serverJoin">
    {error ? <p className="settingsError" role="alert">{error}</p> : pairing && !invited ? <>
      <p>On <strong>{pairing.serverName}</strong>, open Settings → Devices and approve the request with this code.</p>
      <p className="serverJoinCode" aria-label={`Code ${pairing.code}`}>{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</p>
      <div className="settingsActions">
        <button type="button" className="uiButton" onClick={() => void copyCode(pairing.code)}>{copyStatus === "copied" ? "Copied" : "Copy code"}</button>
      </div>
      {copyStatus === "failed" && <p className="settingsError" role="alert">Could not copy the code. Enter the six digits shown above.</p>}
      <p className="settingsMuted" role="status">Waiting for approval.</p>
    </> : <p className="settingsMuted" role="status">{invited ? "Joining with your invite…" : `Asking ${server.name}…`}</p>}
    <button type="button" className="settingsLink" onClick={onCancel}>{error ? "Close" : "Cancel"}</button>
  </div>;
}

function FindServers({ onConnected }: { onConnected: () => void }) {
  const [servers, setServers] = useState<Discovered[]>([]);
  const [searching, setSearching] = useState(true);
  const file = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [joining, setJoining] = useState<{ name: string; address: string } | null>(null);
  const search = useCallback(async () => {
    setSearching(true);
    setError(null);
    try { setServers(await invoke<Discovered[]>("discover_servers", { timeoutMs: 1500 })); }
    catch (reason) { setError(String(reason)); }
    finally { setSearching(false); }
  }, []);
  useEffect(() => { void search(); }, [search]);
  const join = () => {
    if (isInvite(address)) openJoin(address);
    else if (address.trim()) setJoining({ name: address.trim(), address: address.trim() });
  };
  if (joining) return <JoinFlow key={joining.address} server={joining} onCancel={() => setJoining(null)} onConnected={onConnected} />;
  return <>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel serverGroupHeading">On this network
        <button type="button" className="settingsLink" disabled={searching} onClick={() => void search()}>{searching ? "Searching…" : "Search again"}</button>
      </h2>
      {servers.map(server => <SettingRow key={server.id} label={server.name} hint={`${server.address} · version ${server.version}`}>
        <button type="button" className="uiButton" onClick={() => setJoining(server)}>Connect</button>
      </SettingRow>)}
      {!servers.length && <p className="settingsMuted" role="status">{searching ? "Looking for Ambra servers…" : "No Ambra servers answered on this network."}</p>}
    </div>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel">Connect by address</h2>
      <SettingRow label="Address or pairing link" help="An IP address, a hostname, or the ambra://pair/ link from the server's QR code.">
        <span className="settingsActions">
          <TextField className="serverAddressInput" aria-label="Server address or pairing link" placeholder="ambra://pair/… or music.local" value={address}
            onChange={event => setAddress(event.currentTarget.value)} onKeyDown={event => { if (event.key === "Enter") join(); }} />
          <button type="button" className="uiButton" disabled={!address.trim()} onClick={join}>Connect</button>
        </span>
      </SettingRow>
      <SettingRow label="Pairing link file" help="A text file holding the pairing link the server made.">
        <button type="button" className="uiButton" onClick={() => file.current?.click()}>Choose file…</button>
        <input ref={file} hidden aria-label="Import pairing link" type="file" accept="text/plain,.txt" onChange={event => {
          const chosen = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (chosen) void chosen.text().then(text => {
            if (!text.trim().startsWith("ambra://pair/")) throw new Error("Choose a file containing an Ambra pairing link.");
            setError(null);
            setAddress(text.trim());
          }).catch(reason => setError(String(reason)));
        }} />
      </SettingRow>
      {error && <p className="settingsError" role="alert">{error}</p>}
    </div>
  </>;
}

/** Optional connection screen. Local playback remains mounted behind this settings panel. */
export function ServerSetup({ onBack }: { onBack: () => void }) {
  return <div className="serverSetup">
    <button type="button" className="settingsLink serverSetupBack" onClick={onBack}>‹ Back to connection</button>
    <p className="settingsMuted">A server, running on its own, brings streaming services, a shared library and shared playback. Local music works without one.</p>
    <FindServers onConnected={onBack} />
  </div>;
}

/** Servers paired earlier: connect to one without pairing again, or forget its pairing. */
function SavedServers({ saved, changing, onChange, onAdd }: {
  saved: SavedServer[];
  changing: boolean;
  onChange: (command: ConnectionCommand, args: Record<string, unknown>) => void;
  onAdd: () => void;
}) {
  const others = saved.filter(server => !server.selected);
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Other servers</h2>
    {!others.length && <p className="settingsMuted">Servers you pair with stay here, so you can switch without pairing again.</p>}
    {others.map(server => <SettingRow key={server.publicKey ?? server.id} label={server.name} hint={server.address}>
      <span className="settingsActions">
        <button type="button" className="uiButton" disabled={changing || !server.publicKey}
          onClick={() => onChange("connect_saved_server", { publicKey: server.publicKey })}>Connect</button>
        <button type="button" className="uiButton" disabled={changing || !server.publicKey}
          onClick={() => onChange("forget_saved_server", { publicKey: server.publicKey })}>Forget</button>
      </span>
    </SettingRow>)}
    <button type="button" className="uiButton" disabled={changing} onClick={onAdd}>Add a server</button>
  </div>;
}

function describeSession(session: CoreSession, sessions: CoreSession[]) {
  const syncedWith = session.settingsFrom && sessions.find(other => other.id === session.settingsFrom)?.name;
  const track = session.track ? [session.track.title, session.track.artist].filter(Boolean).join(" · ") : "Nothing queued";
  const outputs = coreOutputs(session);
  const output = outputs.length ? `${session.playing ? "Playing" : "Paused"} on ${outputs.map(output => output.endpointName).join(", ")}` : "No output";
  return [track, output, syncedWith && `Settings synced with ${syncedWith}`].filter(Boolean).join(" · ");
}

/** The server's sessions: each has its own queue and output, and this device follows one. */
function PlaybackSessions() {
  const current = useSyncExternalStore(subscribeCore, coreSession);
  const [sessions, setSessions] = useState<CoreSession[]>([]);
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => coreSessions().then(setSessions), []);
  useEffect(() => {
    void refresh().catch(reason => setError(String(reason)));
    const timer = setInterval(() => void refresh().catch(() => {}), 3000);
    return () => clearInterval(timer);
  }, [refresh]);
  // A server from before sessions answers with none.
  if (!sessions.length) return null;
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); await refresh(); }
    catch (reason) { setError(String(reason)); }
  };
  const save = () => {
    if (!naming?.name.trim()) return;
    void act(async () => {
      if (naming.id) await renameCoreSession(naming.id, naming.name);
      else setCoreSession((await createCoreSession(naming.name)).id);
      setNaming(null);
    });
  };
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Sessions<Help topic="Sessions">Each session is a profile: its own queue, stages and settings, so different rooms can play different music at once. This device controls the one it follows, with that session's settings. Sync with shares another session's settings.</Help></h2>
    {sessions.map(session => <Fragment key={session.id}><SettingRow label={session.name} hint={describeSession(session, sessions)}>
      <span className="settingsActions">
        {session.id === current
          ? <span className="settingsChip" data-state="connected">Following</span>
          : <button type="button" className="uiButton" onClick={() => setCoreSession(session.id)}>Follow</button>}
        <button type="button" className="settingsLink" onClick={() => setNaming({ id: session.id, name: session.name })}>Rename</button>
        {session.settingsFrom
          ? <button type="button" className="settingsLink" onClick={() => void act(() => syncCoreSettings(session.id, null))}>Stop syncing</button>
          : sessions.length > 1 && <button type="button" className="settingsLink" aria-expanded={linking === session.id}
            onClick={() => setLinking(linking === session.id ? null : session.id)}>Sync with…</button>}
        {session.id !== MAIN_SESSION && <button type="button" className="settingsLink"
          onClick={() => void act(() => removeCoreSession(session.id))}>Remove</button>}
      </span>
    </SettingRow>
    {linking === session.id && !session.settingsFrom && <SettingRow label="Sync settings with">
      <span className="settingsActions">
        {sessions.filter(other => (other.settingsFrom ?? other.id) !== session.id && other.id !== session.id).map(other =>
          <button key={other.id} type="button" className="uiButton"
            onClick={() => void act(async () => { await syncCoreSettings(session.id, other.id); setLinking(null); })}>{other.name}</button>)}
      </span>
    </SettingRow>}
    </Fragment>)}
    {naming ? <SettingRow label={naming.id ? "Rename session" : "New session"}>
      <span className="settingsActions">
        <TextField type="text" aria-label="Session name" value={naming.name} maxLength={60} autoFocus
          onChange={event => setNaming({ ...naming, name: event.target.value })}
          onKeyDown={event => { if (event.key === "Enter") save(); else if (event.key === "Escape") setNaming(null); }} />
        <button type="button" className="uiButton" disabled={!naming.name.trim()} onClick={save}>Save</button>
        <button type="button" className="settingsLink" onClick={() => setNaming(null)}>Cancel</button>
      </span>
    </SettingRow> : <button type="button" className="uiButton" onClick={() => setNaming({ id: null, name: "" })}>New session</button>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </div>;
}

export function ServerSettings({ active, children }: { active: boolean; children?: ReactNode }) {
  const { connected, network, sharedPlayback, setSharedPlayback, reconnect } = useClientConnection();
  const [setup, setSetup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connection = useSyncExternalStore(subscribeServerConnection, getServerConnection);
  const server = connection?.server;
  const [changing, setChanging] = useState(false);
  const [saved, setSaved] = useState<SavedServer[]>([]);
  useEffect(() => {
    if (!isTauri() || !active || setup) return;
    let disposed = false;
    void invoke<SavedServer[]>("saved_servers").then(list => { if (!disposed) setSaved(list); })
      .catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [active, setup, connection]);
  const change = async (command: ConnectionCommand, args?: Record<string, unknown>) => {
    if (changing) return;
    setChanging(true);
    setError(null);
    try {
      await applyConnection(command, setSharedPlayback, args);
      setSaved(await invoke<SavedServer[]>("saved_servers"));
    }
    catch (reason) { setError(String(reason)); }
    finally { setChanging(false); }
  };
  const connectionType = network.method === "Lan" ? "Local network"
    : network.method === "TcpPunch" ? "Direct TCP (Nostr)"
    : network.method === "Pwnat" ? "pwnat"
    : network.method === "HyperDHT" ? "HyperDHT"
    : network.method === "Tailcat" ? network.tailcatPath?.kind === "direct" ? "Tailcat (direct)"
      : network.tailcatPath?.kind === "derp" ? "Tailcat (DERP relay)" : "Tailcat (path unknown)"
    : network.method === "Public" ? "Internet (direct)" : null;
  const joinFriend = isTauri() && <div className="settingsGroup">
    <h2 className="uiSectionLabel">Friends</h2>
    <SettingRow label="Listen along with a friend" hint="Their invite is a link, or a code of 8 letters and digits.">
      <button type="button" className="uiButton" onClick={() => openJoin()}>Enter a code</button>
    </SettingRow>
  </div>;
  const addServer = () => void flushServerState().then(() => setSetup(true)).catch(reason => setError(String(reason)));
  return <>
    {error && <p className="settingsError" role="alert">{error}</p>}
    {setup && active ? <ServerSetup onBack={() => setSetup(false)} /> : <>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Current server</h2>
        <article className="settingsOutput serverCard" data-selected={connected || undefined}>
          <div className="settingsOutputHeader">
            <div className="serverCardTitle">
              <strong>{server ? server.name : "No server"}</strong>
              <span>{server ? server.address : "Local music, playlists, queues, and settings stay on this device."}</span>
            </div>
            {server && <span className="settingsChip" data-state={connected ? "connected" : "away"}>{connected ? connectionType ? `Connected · ${connectionType}` : "Connected" : "Disconnected"}</span>}
            <span className="settingsOutputSpacer" />
            {server ? <span className="settingsActions">
              <button type="button" className={`uiButton${connected ? "" : " uiButtonPrimary"}`} onClick={reconnect}>Reconnect</button>
              <button type="button" className="uiButton" disabled={changing} onClick={() => void change("leave_server")}>Disconnect</button>
            </span> : <button type="button" className="uiButton uiButtonPrimary" disabled={!isTauri()} onClick={addServer}>Add a server</button>}
          </div>
          {!server && !isTauri() && <p className="settingsMuted">Use the desktop app to add a server.</p>}
          {server && network.error && <p className="settingsError" role="status">{network.error}</p>}
          {server && <>
            {isTauri() && !server.friend && <ServerUpdate key={server.id} active={active} name={server.name} />}
            <SettingRow label={server.friend ? "Listen along" : "Shared playback"} help={server.friend
              ? "Follows the music playing there. Turn it off to play your own local queue."
              : "Controls the server's queue and shares this device's outputs with it. Turn it off to play your own local queue."}>
              <Toggle label={server.friend ? "Listen along" : "Shared playback"} checked={sharedPlayback} disabled={!connected && !sharedPlayback} onChange={shared => void setSharedPlayback(shared).catch(reason => setError(String(reason)))} />
            </SettingRow>
            <SettingRow label="Connection type" keywords={connectionMethods.map(method => method.label).join(" ")}
              help="Automatic chooses the best available connection. A manual type never falls back to another. Changing the type reconnects and turns off shared playback.">
              <Dropdown label="Connection type" value={connection?.connectionMethod ?? ""} options={connectionMethods}
                disabled={changing || !isTauri()}
                onChange={method => void change("set_connection_method", { method: method || null })} />
            </SettingRow>
            <SettingRow label="Forget this server" hint={`Disconnects and removes the pairing. Connecting again needs a new ${server.friend ? "invite" : "code"}.`}>
              <button type="button" className="uiButton" disabled={changing || !server.publicKey}
                onClick={() => void change("forget_saved_server", { publicKey: server.publicKey })}>Forget</button>
            </SettingRow>
          </>}
        </article>
      </div>
      {server && !server.friend && sharedPlayback && connected && <PlaybackSessions />}
      {joinFriend}
      {isTauri() && (server || saved.length > 0) && <SavedServers saved={saved} changing={changing} onAdd={addServer}
        onChange={(command, args) => void change(command, args)} />}
      {children}
    </>}
  </>;
}
