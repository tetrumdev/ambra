import { invoke, isTauri } from "@tauri-apps/api/core";
import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { connectToServer, getServerConnection, subscribeServerConnection, type ConnectionMethod } from "../../api/serverConnection";
import { useClientConnection } from "../../hooks/ClientConnectionContext";
import { flushPersistentState } from "../../utils/persistentStorage";
import { flushServerState, withServerStateTransition } from "../../utils/serverState";
import { Help, SettingRow, Toggle } from "./SettingsControls";
import { Dropdown } from "../../design-system/Dropdown";
import {
  MAIN_SESSION, coreOutputs, coreSession, coreSessions, createCoreSession, removeCoreSession, renameCoreSession, setCoreSession, subscribeCore, syncCoreSettings,
  type CoreSession,
} from "../../api/core";

type Discovered = { id: string; name: string; version: string; address: string };
type PairingStarted = { requestId: string; code: string; address: string; serverName: string };
type SavedServer = { id: string; name: string; address: string; publicKey: string | null; selected: boolean };
type ConnectionCommand = "join_server" | "leave_server" | "connect_saved_server" | "forget_saved_server" | "set_connection_method";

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
async function applyConnection(command: ConnectionCommand, setSharedPlayback: (shared: boolean, remember?: boolean) => Promise<void>, args?: Record<string, unknown>) {
  window.dispatchEvent(new Event("ambra:save-session"));
  await flushPersistentState();
  await withServerStateTransition(async () => {
    await invoke(command, args);
    await setSharedPlayback(false, false);
    await connectToServer();
  });
}

function JoinFlow({ server, onCancel, onConnected }: { server: { name: string; address: string }; onCancel: () => void; onConnected: () => void }) {
  const { setSharedPlayback } = useClientConnection();
  const completed = useRef(onConnected);
  completed.current = onConnected;
  const [pairing, setPairing] = useState<PairingStarted | null>(null);
  const [error, setError] = useState<string | null>(null);
  const commandInput = useRef<HTMLInputElement>(null);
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
    timer = setTimeout(poll, 1500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [pairing, setSharedPlayback]);
  const command = pairing ? `ambra approve ${pairing.code}` : "";
  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopyStatus("copied");
    } catch {
      commandInput.current?.focus();
      commandInput.current?.select();
      setCopyStatus("failed");
    }
  };
  return <div className="serverJoin" role="status">
    {error ? <p className="settingsError">{error}</p> : pairing ? <>
      <p>Run this command on <strong>{pairing.serverName}</strong> to approve this device.</p>
      <div className="settingsActions">
        <input ref={commandInput} className="uiField serverJoinCommand" aria-label="Pairing approval command" readOnly value={command}
          onFocus={event => event.currentTarget.select()} />
        <button type="button" className="uiButton" onClick={copyCommand}>{copyStatus === "copied" ? "Copied" : "Copy command"}</button>
      </div>
      {copyStatus === "failed" && <p className="settingsError">Clipboard unavailable. Copy the selected command manually.</p>}
      <p className="serverJoinCode" aria-label={`Code ${pairing.code}`}>{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</p>
      <p className="settingsMuted">Waiting for approval. Your local library and playlists stay on this device.</p>
    </> : <p className="settingsMuted">Asking {server.name}…</p>}
    <button type="button" className="settingsLink" onClick={onCancel}>{error ? "Close" : "Cancel"}</button>
  </div>;
}

function FindServers({ onConnected }: { onConnected: () => void }) {
  const [servers, setServers] = useState<Discovered[]>([]);
  const [searching, setSearching] = useState(false);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [joining, setJoining] = useState<{ name: string; address: string } | null>(null);
  const search = useCallback(async () => {
    setSearching(true);
    try { setServers(await invoke<Discovered[]>("discover_servers", { timeoutMs: 1500 })); }
    catch (reason) { setError(String(reason)); }
    finally { setSearching(false); }
  }, []);
  useEffect(() => { void search(); }, [search]);
  const join = () => { if (address.trim()) setJoining({ name: address.trim(), address: address.trim() }); };
  if (joining) return <JoinFlow key={joining.address} server={joining} onCancel={() => setJoining(null)} onConnected={onConnected} />;
  return <>
    {servers.map(server => <SettingRow key={server.id} label={server.name} hint={`${server.address} · version ${server.version}`}>
      <button type="button" className="uiButton" onClick={() => setJoining(server)}>Connect</button>
    </SettingRow>)}
    {!servers.length && !searching && <p className="settingsMuted">No Ambra servers answered on this network.</p>}
    <SettingRow label="Server address or pairing link" help="An IP address, a hostname, or the ambra://pair/ link from the server's QR code.">
      <span className="settingsActions">
        <input className="uiField serverAddressInput" aria-label="Server address or pairing link" placeholder="ambra://pair/… or music.local" value={address}
          onChange={event => setAddress(event.currentTarget.value)} onKeyDown={event => { if (event.key === "Enter") join(); }} />
        <button type="button" className="uiButton" disabled={!address.trim()} onClick={join}>Connect</button>
      </span>
    </SettingRow>
    <SettingRow label="Import pairing link" help="A text file holding the pairing link the server made.">
      <input aria-label="Import pairing link" type="file" accept="text/plain,.txt" onChange={event => {
        const file = event.currentTarget.files?.[0];
        if (file) void file.text().then(text => {
          if (!text.trim().startsWith("ambra://pair/")) throw new Error("Choose a file containing an Ambra pairing link.");
          setAddress(text.trim());
        }).catch(reason => setError(String(reason)));
      }} />
    </SettingRow>
    {error && <p className="settingsError" role="alert">{error}</p>}
    <button type="button" className="settingsLink" disabled={searching} onClick={() => void search()}>{searching ? "Searching…" : "Search again"}</button>
  </>;
}

/** Optional connection screen. Local playback remains mounted behind this settings panel. */
export function ServerSetup({ onBack }: { onBack: () => void }) {
  return <div className="serverSetup">
    <h2 className="uiSectionLabel">Connect to Ambra Server<Help topic="Ambra Server">A server, running on its own, brings streaming services, a shared library and shared playback. Local music works without one.</Help></h2>
    <FindServers onConnected={onBack} />
    <button type="button" className="settingsLink" onClick={onBack}>Back to local player settings</button>
  </div>;
}

/** Servers paired earlier: connect to one without pairing again, or forget its pairing. */
function SavedServers({ saved, changing, onChange }: {
  saved: SavedServer[];
  changing: boolean;
  onChange: (command: ConnectionCommand, args: Record<string, unknown>) => void;
}) {
  const others = saved.filter(server => !server.selected);
  if (!others.length) return null;
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Saved servers</h2>
    {others.map(server => <SettingRow key={server.publicKey ?? server.id} label={server.name} hint={server.address}>
      <span className="settingsActions">
        <button type="button" className="uiButton" disabled={changing || !server.publicKey}
          onClick={() => onChange("connect_saved_server", { publicKey: server.publicKey })}>Connect</button>
        <button type="button" className="uiButton" disabled={changing || !server.publicKey}
          onClick={() => onChange("forget_saved_server", { publicKey: server.publicKey })}>Forget</button>
      </span>
    </SettingRow>)}
  </div>;
}

function describeSession(session: CoreSession, sessions: CoreSession[]) {
  const syncedWith = session.settingsFrom && sessions.find(other => other.id === session.settingsFrom)?.name;
  const track = session.track ? [session.track.title, session.track.artist].filter(Boolean).join(" · ") : "Nothing queued";
  const outputs = coreOutputs(session);
  const output = outputs.length ? `${session.playing ? "Playing" : "Paused"} on ${outputs.map(output => output.endpointName).join(", ")}` : "No output";
  return `${track} — ${output}${syncedWith ? ` — Settings synced with ${syncedWith}` : ""}`;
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
        <button type="button" className="uiButton" onClick={() => setNaming({ id: session.id, name: session.name })}>Rename</button>
        {session.id !== MAIN_SESSION && <button type="button" className="uiButton"
          onClick={() => void act(() => removeCoreSession(session.id))}>Remove</button>}
        {session.settingsFrom
          ? <button type="button" className="uiButton" onClick={() => void act(() => syncCoreSettings(session.id, null))}>Stop syncing</button>
          : sessions.length > 1 && <button type="button" className="uiButton" aria-expanded={linking === session.id}
            onClick={() => setLinking(linking === session.id ? null : session.id)}>Sync with</button>}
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
        <input className="uiField" type="text" aria-label="Session name" value={naming.name} maxLength={60} autoFocus
          onChange={event => setNaming({ ...naming, name: event.target.value })}
          onKeyDown={event => { if (event.key === "Enter") save(); else if (event.key === "Escape") setNaming(null); }} />
        <button type="button" className="uiButton" disabled={!naming.name.trim()} onClick={save}>Save</button>
        <button type="button" className="settingsLink" onClick={() => setNaming(null)}>Cancel</button>
      </span>
    </SettingRow> : <button type="button" className="uiButton" onClick={() => setNaming({ id: null, name: "" })}>New session</button>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </div>;
}

type PairingQr = { payload: string; svg: string | null };
type Waiting = { code: string; clientName: string; address: string; ageSeconds: number };

/**
 * Pairs a phone or another computer with the server running on this computer: its QR code and
 * pairing link, and the devices waiting for approval, approved here instead of with the CLI.
 */
function PairDevices() {
  const [qr, setQr] = useState<PairingQr | null>(null);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!qr) return;
    let disposed = false;
    const refresh = () => void invoke<{ pending: Waiting[] }>("local_pairing", { action: "list" })
      .then(list => { if (!disposed) setWaiting(list.pending); })
      .catch(reason => { if (!disposed) setError(String(reason)); });
    refresh();
    const timer = setInterval(refresh, 1500);
    return () => { disposed = true; clearInterval(timer); };
  }, [qr]);
  if (!isTauri()) return null;
  const show = async () => {
    setBusy(true);
    setError(null);
    // Showing the code also opens the server's pairing window for a while.
    try { setQr(await invoke<PairingQr>("local_pairing", { action: "qr" })); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const answer = (action: "approve" | "deny", code: string) => {
    setError(null);
    void invoke("local_pairing", { action, code })
      .then(() => setWaiting(current => current.filter(item => item.code !== code)))
      .catch(reason => setError(String(reason)));
  };
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Pair a device<Help topic="Pair a device">Scan the code with Ambra on a phone, or paste the link into another computer's Server settings. Then approve the six-digit code it shows. Only the computer running the server can pair devices.</Help></h2>
    {!qr ? <button type="button" className="uiButton" disabled={busy} onClick={() => void show()}>{busy ? "Preparing…" : "Show pairing code"}</button> : <>
      <div className="serverPair">
        {qr.svg && <img className="serverPairQr" alt="Pairing QR code" src={`data:image/svg+xml;utf8,${encodeURIComponent(qr.svg)}`} />}
        <div className="serverPairLink">
          <SettingRow label="Pairing link" help="Contains only public details for finding this server; it grants no access until you approve a device.">
            <span className="settingsActions">
              <input className="uiField serverPairInput" aria-label="Pairing link" readOnly value={qr.payload} onFocus={event => event.currentTarget.select()} />
              <button type="button" className="uiButton" onClick={() => void navigator.clipboard.writeText(qr.payload).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? "Copied" : "Copy"}</button>
            </span>
          </SettingRow>
          {waiting.length === 0 && <p className="settingsMuted" role="status">Waiting for a device to ask…</p>}
          {waiting.map(item => <SettingRow key={item.code} label={item.clientName} hint={`${item.address} · code ${item.code.slice(0, 3)} ${item.code.slice(3)}`}>
            <span className="settingsActions">
              <button type="button" className="uiButton uiButtonPrimary" onClick={() => answer("approve", item.code)}>Approve</button>
              <button type="button" className="uiButton" onClick={() => answer("deny", item.code)}>Deny</button>
            </span>
          </SettingRow>)}
          <button type="button" className="settingsLink" onClick={() => { setQr(null); setWaiting([]); }}>Hide</button>
        </div>
      </div>
    </>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </div>;
}

type ServerCommand = { path: string; installed: boolean; available: boolean };

/** Downloads the server for this computer from the release matching this app; the app never ships it. */
function ServerCommandInstall() {
  const [command, setCommand] = useState<ServerCommand | null>(null);
  const [installing, setInstalling] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (isTauri()) void invoke<ServerCommand>("server_command_status").then(setCommand).catch(() => {});
  }, []);
  if (!command?.available) return null;
  const install = async () => {
    setInstalling(true);
    setError(null);
    try { setCommand(await invoke<ServerCommand>("install_server_command")); setDone(true); }
    catch (reason) { setError(String(reason)); }
    finally { setInstalling(false); }
  };
  return <div className="settingsGroup">
    <SettingRow label="Run a server on this computer"
      hint={command.installed ? `Installed at ${command.path}` : undefined}
      help="Downloads the ambra command for this computer and adds it to your PATH.">
      <button type="button" className="uiButton" disabled={installing} onClick={() => void install()}>
        {installing ? "Downloading…" : command.installed ? "Update" : "Download"}
      </button>
    </SettingRow>
    {done && <p className="settingsMuted" role="status">Installed. Open a new terminal and run <code>ambra start</code>.</p>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </div>;
}

export function ServerSettings({ active }: { active: boolean }) {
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
  const connectionType = !server ? "Local" : !connected ? "Offline"
    : network.method === "Lan" ? "Local network"
    : network.method === "TcpPunch" ? "Direct TCP (Nostr)"
    : network.method === "Pwnat" ? "pwnat"
    : network.method === "HyperDHT" ? "HyperDHT"
    : network.method === "Tailcat" ? network.tailcatPath?.kind === "direct" ? "Tailcat (direct)"
      : network.tailcatPath?.kind === "derp" ? "Tailcat (DERP relay)" : "Tailcat (path unknown)"
    : network.method === "Public" ? "Internet (direct)" : "Unknown";
  return <>
    <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">Server</h1></header>
    {error && <p className="settingsError" role="alert">{error}</p>}
    {setup && active ? <ServerSetup onBack={() => setSetup(false)} /> : <>
      <div className="settingsGroup">
        <SettingRow label="Connection type" hint={`Current: ${connectionType}.`}
          help="Automatic chooses the best available connection. A manual type never falls back to another. Changing the type reconnects and turns off shared playback.">
          <Dropdown label="Connection type" value={server ? connection?.connectionMethod ?? "" : ""} options={connectionMethods}
            disabled={!server || changing || !isTauri()}
            onChange={method => void change("set_connection_method", { method: method || null })} />
        </SettingRow>
        {server ? <>
          <SettingRow label={server.name} hint={server.address}>
            <span className="settingsChip" data-state={connected ? "connected" : "away"}>{connected ? "Connected" : "Disconnected"}</span>
          </SettingRow>
          {network.error && <p className="settingsMuted" role="status">{network.error}</p>}
          <SettingRow label="Shared playback session" help="Controls the server's queue and shares this device's outputs with it. Turn it off to play your own local queue.">
            <Toggle label="Shared playback session" checked={sharedPlayback} disabled={!connected && !sharedPlayback} onChange={shared => void setSharedPlayback(shared).catch(reason => setError(String(reason)))} />
          </SettingRow>
          <div className="settingsActions">
            <button type="button" className="uiButton" onClick={reconnect}>Reconnect</button>
            <button type="button" className="uiButton" disabled={changing} onClick={() => void change("leave_server")}>Disconnect</button>
            <button type="button" className="uiButton" disabled={changing || !server.publicKey}
              onClick={() => void change("forget_saved_server", { publicKey: server.publicKey })}>Forget</button>
            <button type="button" className="uiButton" onClick={() => {
              void flushServerState().then(() => setSetup(true)).catch(reason => setError(String(reason)));
            }}>Add a server</button>
          </div>
        </> : <>
          <p className="settingsMuted">No server connected. Local music, playlists, queues, and settings stay on this device.</p>
          <button type="button" className="uiButton uiButtonPrimary" disabled={!isTauri()} onClick={() => setSetup(true)}>Add a server</button>
        </>}
      </div>
      {server && sharedPlayback && connected && <PlaybackSessions />}
      <PairDevices />
      <SavedServers saved={saved} changing={changing} onChange={(command, args) => void change(command, args)} />
      <ServerCommandInstall />
    </>}
  </>;
}
