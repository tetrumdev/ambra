import { ServerDisclosure } from "./ServerDisclosure";
import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadLocalServer, localServerAction, localServerOverview, selectedServerAction, selectedServerConfig, type LocalServerConfig, type LocalServerOverview } from "../../api/localServer";
import { getServerConnection } from "../../api/serverConnection";
import { flushServerState } from "../../utils/serverState";
import { ServerDeviceSettings } from "./ServerDeviceSettings";
import { ServerConfiguration, ServerNetworkDiagnostics } from "./ServerNetworkSettings";
import { ServerActionDialog, type ServerConfirmation } from "./ServerActionDialog";
import { JoinFlow } from "./ServerSettings";
import { SettingRow } from "./SettingsControls";

export function useLocalServer(active: boolean) {
  const [overview, setOverview] = useState<LocalServerOverview | null>(null);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const value = await localServerOverview();
      if (revision.current === request) { setOverview(value); setError(""); }
    } catch (reason) {
      if (revision.current === request) setError(String(reason));
    }
  }, []);
  useEffect(() => {
    if (!active || !isTauri()) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (!disposed) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { disposed = true; ++revision.current; clearTimeout(timer); };
  }, [active, refresh]);
  return {
    overview, error, refresh,
    updateConfig: (config: NonNullable<LocalServerOverview["config"]>) => {
      ++revision.current;
      setOverview(current => current && { ...current, config });
    },
  };
}

type Lifecycle = "start" | "stop" | "restart" | "download" | "update";
const working: Record<Lifecycle, string> = {
  start: "Starting the server…", stop: "Stopping the server…", restart: "Restarting the server…",
  download: "Downloading the server…", update: "Installing the server update…",
};
const completed: Record<Lifecycle, string> = {
  start: "Server started.", stop: "Server stopped.", restart: "Server restarted.",
  download: "The server is installed and ready to start.", update: "Server update installed.",
};

function pairingAddress(listening: string) {
  if (listening.startsWith("0.0.0.0:")) return listening.replace("0.0.0.0", "127.0.0.1");
  if (listening.startsWith("[::]:")) return listening.replace("[::]", "[::1]");
  return listening;
}

export function LocalServerSettings({ active, local, onConnected, connectionOnly = false }: {
  active: boolean;
  local: ReturnType<typeof useLocalServer>;
  onConnected: () => void;
  connectionOnly?: boolean;
}) {
  const { overview, refresh, updateConfig } = local;
  const config = overview?.config;
  const installation = overview?.installation;
  const running = Boolean(config?.listening);
  const [busy, setBusy] = useState<Lifecycle | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<ServerConfirmation | null>(null);
  const [joining, setJoining] = useState(false);
  if (!isTauri()) return null;
  const selected = getServerConnection()?.server?.id === config?.id && Boolean(config);
  const restartNeeded = running && config?.bind !== config?.listening;
  const lifecycle = async (action: Lifecycle) => {
    if (busy) return;
    setBusy(action);
    setMessage("");
    setError("");
    try {
      if (action === "download" || action === "update") await downloadLocalServer();
      else {
        if (selected && action !== "start") await flushServerState();
        await localServerAction({ type: action });
      }
      setMessage(action === "update" && running ? "Server update installed. Restart to use it." : completed[action]);
    } catch (reason) { setError(String(reason)); }
    finally { await refresh(); setBusy(null); }
  };
  const confirmLifecycle = (action: "stop" | "restart") => {
    const verb = action === "stop" ? "Stop" : "Restart";
    setConfirm({
      title: `${verb} the local server?`,
      description: action === "stop" ? "Shared playback and connected devices will disconnect until you start the server again."
        : "Shared playback and connected devices will be interrupted while the server restarts.",
      confirm: verb, run: () => void lifecycle(action),
    });
  };
  const updateControl = installation?.installed && installation.available && <SettingRow label="Server executable" hint={<code>{installation.path}</code>}
    help="Installs the server build that matches this version of Ambra.">
    <button type="button" className="uiButton" disabled={busy !== null} onClick={() => void lifecycle("update")}>Install update</button>
  </SettingRow>;
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Server on this computer</h2>
    <SettingRow label={config?.name ?? "Ambra Server"} hint={running ? `Running · ${config?.listening}`
      : overview ? installation?.installed ? "Stopped" : "Not installed" : local.error ? "Status unavailable" : "Checking status…"}>
      <div className="settingsActions">
        {running ? <>
          <button type="button" className="uiButton" disabled={busy !== null} onClick={() => confirmLifecycle("stop")}>Stop</button>
          {installation?.installed && <button type="button" className={`uiButton${restartNeeded ? " uiButtonPrimary" : ""}`} disabled={busy !== null}
            onClick={() => confirmLifecycle("restart")}>Restart</button>}
        </> : installation?.installed
          ? <button type="button" className="uiButton uiButtonPrimary" disabled={busy !== null} onClick={() => void lifecycle("start")}>Start server</button>
          : installation?.available && <button type="button" className="uiButton uiButtonPrimary" disabled={busy !== null} onClick={() => void lifecycle("download")}>Download server</button>}
        {local.error && <button type="button" className="uiButton" onClick={() => void refresh()}>Retry</button>}
      </div>
    </SettingRow>
    {busy && <p className="settingsMuted" role="status">{working[busy]}</p>}
    {!busy && message && <p className="settingsMuted" role="status">{message}</p>}
    {!busy && !message && restartNeeded && <p className="settingsMuted">Restart to listen on {config?.bind}.</p>}
    {overview && !installation?.available && !installation?.installed && !running && <p className="settingsMuted">A server download is unavailable for this platform.</p>}
    {(error || local.error || overview?.configurationError) && <p className="settingsError" role="alert">{error || local.error || overview?.configurationError}</p>}
    {running && !selected && config?.listening && <SettingRow label="Use this server for playback" hint="Pair this desktop with the server on this computer.">
      <button type="button" className="uiButton" disabled={joining || busy !== null} onClick={() => setJoining(true)}>Connect this desktop</button>
    </SettingRow>}
    {active && joining && running && !selected && config?.listening && <JoinFlow server={{ name: config.name, address: pairingAddress(config.listening) }}
      approveLocally onCancel={() => setJoining(false)} onConnected={() => { setJoining(false); onConnected(); }} />}
    {!connectionOnly && <>
      {config ? <ServerConfiguration key={`config-${config.id}`} config={config} disabled={busy !== null} onSaved={updateConfig}>
        {updateControl}
      </ServerConfiguration> : updateControl && <ServerDisclosure title="Installation">
        {updateControl}
      </ServerDisclosure>}
      {running && config && <ServerDeviceSettings key={`devices-${config.id}`} active={active} disabled={busy !== null} pairedClients={config.pairedClients} onChanged={() => void refresh()} />}
      {(running || installation?.installed) && <ServerNetworkDiagnostics active={active} running={running} />}
    </>}
    {confirm && active && <ServerActionDialog confirmation={confirm} onDismiss={() => setConfirm(null)} />}
  </div>;
}

/** The selected server's configuration, devices and network, managed from this desktop over its paired connection. */
export function SelectedServerSettings({ active, name }: { active: boolean; name: string }) {
  const [config, setConfig] = useState<LocalServerConfig | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(() => selectedServerConfig().then(value => { setConfig(value); setError(""); }, reason => setError(String(reason))), []);
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">{config?.name ?? name}</h2>
    {!config && !error && <p className="settingsMuted" role="status">Reading server settings…</p>}
    {error && <div className="settingsActions">
      <p className="settingsError" role="alert">{error}</p>
      <button type="button" className="uiButton" onClick={() => void refresh()}>Retry</button>
    </div>}
    {config && <>
      <ServerConfiguration key={`config-${config.id}`} config={config} disabled={false} onSaved={setConfig} admin={selectedServerAction} />
      <ServerDeviceSettings key={`devices-${config.id}`} active={active} disabled={false} pairedClients={config.pairedClients}
        onChanged={() => void refresh()} admin={selectedServerAction} />
      <ServerNetworkDiagnostics active={active} running admin={selectedServerAction} />
    </>}
  </div>;
}
