import { useCallback, useEffect, useRef, useState } from "react";
import { installSelectedServerUpdate, selectedServerUpdate, selectedServerVersion, type ServerUpdateStatus } from "../../api/localServer";
import { useClientConnection } from "../../hooks/ClientConnectionContext";
import { flushServerState } from "../../utils/serverState";
import { ServerActionDialog } from "./ServerActionDialog";
import { SettingRow } from "./SettingsControls";

const RESTART_TIMEOUT_MS = 120_000;
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

/** The selected server's version and its update, which any paired device can install. */
export function ServerUpdate({ active, name }: { active: boolean; name: string }) {
  const { connected } = useClientConnection();
  const [version, setVersion] = useState<string | null>(null);
  /** Null before the first check, and for a server too old to update from here. */
  const [update, setUpdate] = useState<ServerUpdateStatus | null>(null);
  const [phase, setPhase] = useState<"checking" | "installing" | "restarting" | null>(null);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const work = useCallback(async (task: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try { await task(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { busy.current = false; setPhase(null); }
  }, []);
  const check = useCallback(async () => {
    setPhase("checking");
    setVersion(await selectedServerVersion());
    setUpdate(await selectedServerUpdate());
  }, []);
  // The restart drops the connection itself; its own check follows once the server is back.
  useEffect(() => { if (active && connected) void work(check); }, [active, connected, work, check]);

  const install = () => void work(async () => {
    setPhase("installing");
    await flushServerState();
    const target = (await installSelectedServerUpdate()).version;
    setPhase("restarting");
    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    while (alive.current && await selectedServerVersion().catch(() => null) !== target) {
      if (Date.now() > deadline) throw new Error(`${name} hasn't come back since the update. Check the computer it runs on.`);
      await pause(2000);
    }
    if (alive.current) await check();
  });

  const status = phase === "installing" ? "Downloading the update…"
    : phase === "restarting" ? "Restarting the server…"
    : error || (phase === "checking" ? "Checking for updates…"
    : !connected ? "Connect to check for updates"
    : !version ? null
    : !update ? "Too old to update from here. Run `ambra update` on its computer once."
    : !update.available ? "Up to date"
    : `${update.latest} is available${update.blocked ? `. ${update.blocked}` : ""}`);
  return <>
    <SettingRow label={version ? `Ambra Server ${version}` : "Ambra Server"} hint={status && <span role="status">{status}</span>}>
      {update?.available && !update.blocked
        ? <button type="button" className="uiButton uiButtonPrimary" disabled={!connected || phase !== null} onClick={() => setConfirming(true)}>Update server</button>
        : <button type="button" className="uiButton" disabled={!connected || phase !== null} onClick={() => void work(check)}>Check for updates</button>}
    </SettingRow>
    {confirming && active && <ServerActionDialog onDismiss={() => setConfirming(false)} confirmation={{
      title: `Update ${name}?`,
      description: `This installs Ambra Server ${update?.latest}. Shared playback stops and connected devices reconnect while the server restarts.`,
      confirm: "Update server", run: install,
    }} />}
  </>;
}
