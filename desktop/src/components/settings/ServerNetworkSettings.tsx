import { TextField } from "../../design-system/TextField";
import { ServerDisclosure } from "./ServerDisclosure";
import { useCallback, useEffect, useState } from "react";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./ManagedServer";
import { selectedServerConfig, type LocalServerConfig, type ServerAdmin } from "../../api/localServer";
import { SettingRow, Toggle } from "./SettingsControls";

type NetworkStatus = {
  publicKey: string;
  listening: string | null;
  secureListening: string | null;
  authenticatedConnectedDevices: number;
  lanError?: string;
  discoveryError?: string;
};

const networkSwitches = [
  { id: "discovery", label: "Local network discovery", help: "Let other Ambra devices find this server on the local network." },
  { id: "p2p", label: "Remote networking", help: "Let paired devices connect from outside the local network." },
  { id: "tailcat", label: "Tailcat fallback", help: "Allow a direct or relayed connection when other remote routes fail." },
  { id: "pwnat", label: "pwnat fallback", help: "Allow a raw ICMP route when the server has a compatible helper." },
] as const;

/** The server's name, where it listens and how devices reach it. A stopped server on this computer can be set up too. */
export function ServerConfigurationPage({ active, managed, onOpenConnection }: { active: boolean; managed: ManagedServer; onOpenConnection: () => void }) {
  const { local, manageLocal, available, admin } = managed;
  const config = manageLocal ? local.overview?.config : null;
  return <>
    <ManagedServerHeader title="Configuration" managed={managed} />
    {config ? <>
      <ServerConfiguration key={managed.key} config={config} onSaved={local.updateConfig} admin={admin} />
      <ServerNetworkDiagnostics active={active} running={available} path={config.path} admin={admin} />
    </> : available ? <SelectedServerConfiguration key={managed.key} active={active} admin={admin} />
      : <ServerUnavailable managed={managed} purpose="change its settings" onOpenConnection={onOpenConnection} />}
  </>;
}

function SelectedServerConfiguration({ active, admin }: { active: boolean; admin: ServerAdmin }) {
  const [config, setConfig] = useState<LocalServerConfig | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(() => selectedServerConfig().then(value => { setConfig(value); setError(""); }, reason => setError(String(reason))), []);
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  return <>
    {!config && !error && <p className="settingsMuted" role="status">Reading server settings…</p>}
    {error && <div className="settingsActions">
      <p className="settingsError" role="alert">{error}</p>
      <button type="button" className="uiButton" onClick={() => void refresh()}>Retry</button>
    </div>}
    {config && <>
      <ServerConfiguration config={config} onSaved={setConfig} admin={admin} />
      <ServerNetworkDiagnostics active={active} running path={config.path} admin={admin} />
    </>}
  </>;
}

function ServerConfiguration({ config, onSaved, admin }: {
  config: LocalServerConfig;
  admin: ServerAdmin;
  onSaved: (config: LocalServerConfig) => void;
}) {
  const [edits, setEdits] = useState<Partial<Pick<LocalServerConfig, "name" | "bind" | "discovery" | "p2p" | "tailcat" | "pwnat" | "publicEndpoint">>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const draft = { ...config, ...edits };
  const bind = (address: string) => address === "0.0.0.0:38147" ? "lan" : address === "127.0.0.1:38147" ? "local" : address;
  const changed = Object.keys(edits).some(key => draft[key as keyof typeof edits] !== config[key as keyof typeof edits]);
  const save = async () => {
    if (busy || !changed) return;
    setBusy(true);
    setFeedback(null);
    try {
      const change = Object.fromEntries(Object.entries(edits).filter(([key, value]) => value !== config[key as keyof typeof edits]));
      if (typeof change.publicEndpoint === "string") change.publicEndpoint = change.publicEndpoint.trim() || null;
      const saved = await admin<LocalServerConfig>({ type: "save-config", change });
      setEdits({});
      onSaved(saved);
      setFeedback({ error: false, text: saved.listening && saved.bind !== saved.listening ? "Saved. Restart the server to apply the new listen address." : "Server configuration saved." });
    } catch (reason) {
      setFeedback({ error: true, text: String(reason) });
    } finally { setBusy(false); }
  };
  return <form className="serverConfiguration" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel">Server</h2>
      <SettingRow label="Server name" help="The name other Ambra devices see when they find this server.">
        <TextField className="serverSettingsField" aria-label="Server name" value={draft.name} required disabled={busy}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, name: value })); }} />
      </SettingRow>
      <SettingRow label="Listen address" help="Use lan to share on all interfaces, local for this computer only, or enter an IP with an optional port. Changes apply after a restart.">
        <TextField className="serverSettingsField" aria-label="Listen address" value={bind(draft.bind)} required disabled={busy}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, bind: value })); }} />
      </SettingRow>
    </div>
    <div className="settingsGroup">
      <h2 className="uiSectionLabel">Network</h2>
      {networkSwitches.map(({ id, label, help }) => <SettingRow key={id} label={label} help={help}>
        <Toggle label={label} checked={draft[id]} disabled={busy} onChange={value => setEdits(current => ({ ...current, [id]: value }))} />
      </SettingRow>)}
      <SettingRow label="Public endpoint" help="Provide a public IP and port if automatic discovery needs a hint. Leave this blank to use automatic discovery.">
        <TextField className="serverSettingsField" aria-label="Public endpoint" placeholder="Automatic" value={draft.publicEndpoint ?? ""} disabled={busy}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, publicEndpoint: value || null })); }} />
      </SettingRow>
    </div>
    {(changed || feedback) && <div className="settingsGroup">
      {changed && <div className="settingsActions">
        <button type="submit" className="uiButton uiButtonPrimary" disabled={busy || !draft.name.trim() || !draft.bind.trim()}>
          {busy ? "Saving…" : "Save changes"}
        </button>
        <button type="button" className="uiButton" disabled={busy} onClick={() => { setEdits({}); setFeedback(null); }}>Discard changes</button>
      </div>}
      {feedback && <p className={feedback.error ? "settingsError" : "settingsMuted"} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    </div>}
  </form>;
}

function ServerNetworkDiagnostics({ active, running, path, admin }: { active: boolean; running: boolean; path: string; admin: ServerAdmin }) {
  const [open, setOpen] = useState(false);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [identity, setIdentity] = useState("");
  const [error, setError] = useState("");
  const [copy, setCopy] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!active || !open || !running) {
      setNetwork(null);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const value = await admin<NetworkStatus>({ type: "network" });
        if (!disposed) { setNetwork(value); setError(""); }
      } catch (reason) {
        if (!disposed) setError(String(reason));
      } finally {
        if (!disposed) timer = setTimeout(refresh, 4000);
      }
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, open, running, admin]);
  const showIdentity = async () => {
    setLoading(true);
    setError("");
    try { setIdentity(await admin<string>({ type: "identity" })); }
    catch (reason) { setError(String(reason)); }
    finally { setLoading(false); }
  };
  const key = network?.publicKey ?? identity;
  return <div className="settingsGroup"><ServerDisclosure title="Diagnostics" onOpenChange={setOpen}>
    <SettingRow label="Settings file" hint={<code>{path}</code>}>{null}</SettingRow>
    {!running && <p className="settingsMuted">Start the server to see its listeners and network status.</p>}
    {running && !network && !error && <p className="settingsMuted" role="status">Reading network status…</p>}
    {(key || !running) && <SettingRow label="Public server identity" hint={key && <code>{key}</code>}>
      {key ? <button type="button" className="uiButton" onClick={() => {
        void navigator.clipboard.writeText(key).then(() => setCopy(true)).catch(() => setError("Could not copy the identity. Select the identity to copy it manually."));
      }}>{copy ? "Copied" : "Copy identity"}</button> : <button type="button" className="uiButton" onClick={() => void showIdentity()} disabled={loading}>
        {loading ? "Reading…" : "Show identity"}
      </button>}
    </SettingRow>}
    {network && <>
      <SettingRow label="HTTP listener" hint={network.listening ?? "Unavailable"}>{null}</SettingRow>
      <SettingRow label="Encrypted listener" hint={network.secureListening ?? "Unavailable"}>{null}</SettingRow>
      <SettingRow label="Connected devices" hint={`${network.authenticatedConnectedDevices} active`}>{null}</SettingRow>
      {(network.lanError || network.discoveryError) && <p className="settingsError" role="alert">{[network.lanError, network.discoveryError].filter(Boolean).join(" · ")}</p>}
      <ServerDisclosure title="Technical details" className="serverSettingsTechnical">
        <pre>{JSON.stringify(network, null, 2)}</pre>
      </ServerDisclosure>
    </>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </ServerDisclosure></div>;
}
