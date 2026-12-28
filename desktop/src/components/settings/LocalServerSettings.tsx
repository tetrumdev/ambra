import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadLocalServer, localServerAction, localServerOverview, type LocalServerOverview } from "../../api/localServer";
import { getServerConnection } from "../../api/serverConnection";
import { useClientConnection } from "../../hooks/ClientConnectionContext";
import { flushServerState } from "../../utils/serverState";
import { ServerActionDialog, type ServerConfirmation } from "./ServerActionDialog";
import { applyConnection } from "./ServerSettings";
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
  download: "Setting up the server…", update: "Updating the server…",
};
const completed: Record<Lifecycle, string> = {
  start: "Server started.", stop: "Server stopped.", restart: "Server restarted.",
  download: "The server is installed and running.", update: "Server updated.",
};

/** Running a server on this computer, whichever one is selected. */
export function LocalServerSettings({ active, local, onConnected }: {
  active: boolean;
  local: ReturnType<typeof useLocalServer>;
  onConnected: () => void;
}) {
  const { overview, refresh } = local;
  const { setSharedPlayback } = useClientConnection();
  const config = overview?.config;
  const installation = overview?.installation;
  const running = Boolean(config?.listening);
  const [busy, setBusy] = useState<Lifecycle | "connect" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<ServerConfirmation | null>(null);
  if (!isTauri()) return null;
  const selected = getServerConnection()?.server?.id === config?.id && Boolean(config);
  const restartNeeded = running && config?.bind !== config?.listening;
  const connect = async () => {
    if (busy) return;
    setBusy("connect");
    setMessage("");
    setError("");
    try {
      await applyConnection("connect_local_desktop", setSharedPlayback);
      onConnected();
    } catch (reason) { setError(String(reason)); }
    finally { await refresh(); setBusy(null); }
  };
  // The selected server's own card updates it, unless it is too old to.
  const updatable = installation?.installed && installation.available && !(running && selected && config?.version);
  const lifecycle = async (action: Lifecycle) => {
    if (busy) return;
    setBusy(action);
    setMessage("");
    setError("");
    try {
      if (selected && running) await flushServerState();
      if (action === "download") await downloadLocalServer();
      const result = await localServerAction<unknown>({ type: action === "download" ? "start" : action });
      // Set up from here, it is the server to use, unless this desktop already has another.
      if (action === "download" && !getServerConnection()?.server) {
        await applyConnection("connect_local_desktop", setSharedPlayback);
        onConnected();
      }
      // An update says which version it installed, or that there was none to install.
      setMessage(action === "update" && typeof result === "string" ? result : completed[action]);
    } catch (reason) { setError(String(reason)); }
    finally { await refresh(); setBusy(null); }
  };
  const confirmLifecycle = (action: "stop" | "restart" | "update") => {
    const verb = { stop: "Stop", restart: "Restart", update: "Update" }[action];
    setConfirm({
      title: `${verb} the server on this computer?`,
      description: action === "stop" ? "Shared playback and connected devices will disconnect until you start the server again."
        : "Shared playback and connected devices will be interrupted while the server restarts.",
      confirm: verb, run: () => void lifecycle(action),
    });
  };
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
          : installation?.available && <button type="button" className="uiButton uiButtonPrimary" disabled={busy !== null} onClick={() => void lifecycle("download")}>Set up server</button>}
        {local.error && <button type="button" className="uiButton" onClick={() => void refresh()}>Retry</button>}
      </div>
    </SettingRow>
    {busy && busy !== "connect" && <p className="settingsMuted" role="status">{working[busy]}</p>}
    {!busy && message && <p className="settingsMuted" role="status">{message}</p>}
    {!busy && !message && restartNeeded && <p className="settingsMuted">Restart to listen on {config?.bind}.</p>}
    {overview && !installation?.available && !installation?.installed && !running && <p className="settingsMuted">A server download is unavailable for this platform.</p>}
    {(error || local.error || overview?.configurationError) && <p className="settingsError" role="alert">{error || local.error || overview?.configurationError}</p>}
    {running && !selected && <SettingRow label="Use this server for playback">
      <button type="button" className="uiButton" disabled={busy !== null} aria-busy={busy === "connect"} onClick={() => void connect()}>{busy === "connect" ? "Connecting…" : "Connect this desktop"}</button>
    </SettingRow>}
    {updatable && <SettingRow label={config?.version ? `Version ${config.version}` : "Version"} help="Installs the latest release, and restarts the server if it is running.">
      <button type="button" className="uiButton" disabled={busy !== null}
        onClick={() => running ? confirmLifecycle("update") : void lifecycle("update")}>Update server</button>
    </SettingRow>}
    {confirm && active && <ServerActionDialog confirmation={confirm} onDismiss={() => setConfirm(null)} />}
  </div>;
}
