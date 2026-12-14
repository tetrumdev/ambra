import { useEffect, useState, type ReactNode } from "react";
import { localServerAction, type LocalServerConfig, type ServerAdmin } from "../../api/localServer";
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

export function ServerConfiguration({ config, disabled, onSaved, children, admin = localServerAction }: {
  config: LocalServerConfig;
  admin?: ServerAdmin;
  disabled: boolean;
  onSaved: (config: LocalServerConfig) => void;
  children?: ReactNode;
}) {
  const [edits, setEdits] = useState<Partial<Pick<LocalServerConfig, "name" | "bind" | "discovery" | "p2p" | "tailcat" | "pwnat" | "publicEndpoint">>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const draft = { ...config, ...edits };
  const bind = (address: string) => address === "0.0.0.0:38147" ? "lan" : address === "127.0.0.1:38147" ? "local" : address;
  const changed = Object.keys(edits).some(key => draft[key as keyof typeof edits] !== config[key as keyof typeof edits]);
  const save = async () => {
    if (busy || disabled || !changed) return;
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
  const lock = disabled || busy;
  return <details className="serverSettingsDisclosure">
    <summary>Configuration</summary>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <SettingRow label="Server name" help="The name other Ambra devices see when they find this server.">
        <input className="uiField serverSettingsField" aria-label="Server name" value={draft.name} required disabled={lock}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, name: value })); }} />
      </SettingRow>
      <SettingRow label="Listen address" help="Use lan to share on all interfaces, local for this computer only, or enter an IP with an optional port. Changes apply after a restart.">
        <input className="uiField serverSettingsField" aria-label="Listen address" value={bind(draft.bind)} required disabled={lock}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, bind: value })); }} />
      </SettingRow>
      {networkSwitches.map(({ id, label, help }) => <SettingRow key={id} label={label} help={help}>
        <Toggle label={label} checked={draft[id]} disabled={lock} onChange={value => setEdits(current => ({ ...current, [id]: value }))} />
      </SettingRow>)}
      <SettingRow label="Public endpoint" help="Provide a public IP and port if automatic discovery needs a hint. Leave this blank to use automatic discovery.">
        <input className="uiField serverSettingsField" aria-label="Public endpoint" placeholder="Automatic" value={draft.publicEndpoint ?? ""} disabled={lock}
          onChange={event => { const value = event.currentTarget.value; setEdits(current => ({ ...current, publicEndpoint: value || null })); }} />
      </SettingRow>
      <p className="settingsMuted serverSettingsPath">Settings file <code>{config.path}</code></p>
      <div className="settingsActions serverSettingsFooter">
        <button type="submit" className="uiButton uiButtonPrimary" disabled={lock || !changed || !draft.name.trim() || !draft.bind.trim()}>
          {busy ? "Saving…" : "Save changes"}
        </button>
        {changed && <button type="button" className="uiButton" disabled={lock} onClick={() => { setEdits({}); setFeedback(null); }}>Discard changes</button>}
      </div>
      {feedback && <p className={feedback.error ? "settingsError" : "settingsMuted"} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    </form>
    {children}
  </details>;
}

export function ServerNetworkDiagnostics({ active, running, admin = localServerAction }: { active: boolean; running: boolean; admin?: ServerAdmin }) {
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
  return <details className="serverSettingsDisclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Network diagnostics</summary>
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
      <details className="serverSettingsDisclosure serverSettingsTechnical">
        <summary>Technical details</summary>
        <pre>{JSON.stringify(network, null, 2)}</pre>
      </details>
    </>}
    {error && <p className="settingsError" role="alert">{error}</p>}
  </details>;
}
