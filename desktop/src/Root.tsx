import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useSustained } from "./hooks/useSustained";
import App from "./App";
import { AudioSettingsProvider } from "./hooks/AudioSettingsContext";
import { ClientConnectionContext, type NetworkStatus } from "./hooks/ClientConnectionContext";
import { flushPersistentState, getPersistentItem, hydratePersistentStorage, setPersistentItem } from "./utils/persistentStorage";
import { connectToServer, isFriend, serverConnection, setServerOnline, subscribeServerConnection, getServerConnection, serverBaseUrl } from "./api/serverConnection";
import { flushServerState, hydrateServerState, installServerStateLifecycle, serverStateStatus, subscribeServerState, reloadServerState } from "./utils/serverState";
import { mark } from "./utils/perf";
import { useStartupWindow } from "./hooks/useStartupWindow";
import { refreshServiceAvailability } from "./hooks/useServiceAvailability";
import { InviteDialogs } from "./components/InviteDialogs";
import { StartupSplash, useStartupReveal } from "./components/StartupSplash";
import { coreHandOver, type LocalPlayback } from "./api/core";

import { sharedPlaybackKey } from "./utils/sharedPlaybackKey";
/** How long a connection attempt may take before the server is shown as disconnected. */
const SETTLE_MS = 20_000;
/** Just opened, the app gets this long before anything says the connection or playback is down. */
const STARTUP_GRACE_MS = 8_000;

/**
 * The connection is read every few seconds and nearly always reads the same. Keeping the
 * status it already had keeps the whole app from rendering again each time.
 */
function sameStatus(current: NetworkStatus, next: NetworkStatus) {
  return current.state === next.state && (current.method ?? null) === (next.method ?? null) && (current.error ?? null) === (next.error ?? null)
    && current.tailcatPath?.kind === next.tailcatPath?.kind && current.tailcatPath?.region === next.tailcatPath?.region
    ? current : next;
}

/** Local hydration and playback never wait for discovery, authentication, or server state. */
export function Root() {
  const connection = useSyncExternalStore(subscribeServerConnection, getServerConnection);
  const [networkServer, setNetworkServer] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [network, setNetworkStatus] = useState<NetworkStatus>({ state: "Offline" });
  const setNetwork = useCallback((next: NetworkStatus) => setNetworkStatus(current => sameStatus(current, next)), []);
  const [sharedPlayback, setShared] = useState(false);
  const [preferSharedPlayback, setPreferSharedPlayback] = useState(true);
  const [playerGeneration, setPlayerGeneration] = useState(0);
  const playbackMode = useRef(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const changingMode = useRef(Promise.resolve());
  const releasePlayer = useRef<() => Promise<void>>(async () => {});
  const registerPlaybackRelease = useCallback((release: () => Promise<void>) => { releasePlayer.current = release; }, []);
  /** What this computer is playing by itself, taken just before it hands over to the server; null when it isn't. */
  const takeLocalPlayback = useRef<() => LocalPlayback | null>(() => null);
  const registerPlaybackHandOver = useCallback((take: () => LocalPlayback | null) => { takeLocalPlayback.current = take; }, []);
  const connected = networkServer === connection?.baseUrl && network.state.startsWith("Connected");
  // The server that last failed to connect, or took too long to. A server on its way isn't
  // called disconnected: like any app's own server, it's just connecting.
  const [failedServer, setFailedServer] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setStarting(false), STARTUP_GRACE_MS);
    return () => clearTimeout(timer);
  }, []);
  const prolongedLoss = useSustained(!!connection?.server && !connected);
  const settling = !!connection?.server && !connected && failedServer !== connection.baseUrl;
  useEffect(() => {
    if (!settling || !connection) return;
    const server = connection.baseUrl;
    const timer = setTimeout(() => setFailedServer(server), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling, connection]);
  // Transport availability does not change the selected playback owner. Remounting
  // App on each failed retry resets navigation, layout and open controls. Only an
  // explicit mode or server change should hand an established shared player back.
  // Held until the server connects again: while it's down, every retry swings the status
  // between connecting and a failed attempt, which would hand playback back and forth each time.
  const terminalFailure = failedServer === connection?.baseUrl;
  const recoveringSharedPlayback = sharedPlayback && !!connection?.server
    && networkServer === connection.baseUrl && !terminalFailure;
  // Keep the selected server's cached UI through outages. Requests still use the
  // actual reachability below, so unavailable remote tracks cannot start playing.
  const reachable = connected || settling;
  // A friend reaches the server only by listening along; apart from that, this computer is on its own.
  const alone = connection?.server?.friend === true && !sharedPlayback;
  const showServerLibrary = !alone && (reachable || recoveringSharedPlayback);
  // After render: telling subscribed lists during it would update them mid-render.
  useLayoutEffect(() => setServerOnline(reachable && !alone));
  // Shown at once on the startup splash, which App's restored UI fades in under. Where the splash
  // can't show, the window waits for that UI, so it never opens on an empty player.
  useStartupWindow(useStartupReveal());

  const applySharedPlayback = useCallback((shared: boolean) => {
    const change = changingMode.current.then(async () => {
      if (playbackMode.current === shared) return;
      window.dispatchEvent(new Event("ambra:save-session"));
      // Playing here as the server comes back: the server takes on this song, rather than this
      // computer stopping for whatever the server last had (unless another output plays it now).
      const local = shared && !isFriend() ? takeLocalPlayback.current() : null;
      await releasePlayer.current();
      if (isTauri()) {
        // Stop the previous owner before mounting another controller of the same audio engine.
        await invoke("set_shared_output", { enabled: false });
        await invoke("pause_native_audio");
        if (shared) await invoke("set_shared_output", { enabled: true });
      }
      if (local) {
        const at = performance.now();
        await coreHandOver(local.queue, local.output, () => ({ positionSeconds: local.positionSeconds + (performance.now() - at) / 1000, playing: true }))
          .catch(error => console.warn("Could not hand playback to the server:", error));
      }
      setModeError(null);
      playbackMode.current = shared;
      setShared(shared);
    });
    changingMode.current = change.catch(async error => {
      if (isTauri()) await invoke("set_shared_output", { enabled: false }).catch(() => {});
      playbackMode.current = false;
      setShared(false);
      setPlayerGeneration(value => value + 1);
      setModeError(String(error));
    });
    return change;
  }, []);

  const setSharedPlayback = useCallback(async (shared: boolean, remember = true) => {
    await applySharedPlayback(shared);
    // An unremembered change only hands playback over, as a server change does; the choice
    // stands, so shared playback comes back once the new connection is up.
    if (!remember) return;
    setPreferSharedPlayback(shared);
    setPersistentItem(sharedPlaybackKey, String(shared));
    await flushPersistentState();
  }, [applySharedPlayback]);

  const noteOutcome = useCallback((status: NetworkStatus) => {
    if (status.state.startsWith("Connected")) setFailedServer(null);
    else if (status.state === "Failed" || (status.state === "Offline" && status.error)) setFailedServer(serverConnection?.baseUrl ?? null);
  }, []);

  const reconnect = useCallback(() => {
    if (!serverConnection?.server) return;
    const base = serverBaseUrl;
    void invoke<NetworkStatus>("network_connection_status").then(status => {
      if (base !== serverBaseUrl) return;
      setNetworkServer(serverConnection?.baseUrl ?? null); setNetwork(status); noteOutcome(status);
    }).catch(() => { if (base === serverBaseUrl) setNetwork({ state: "Offline" }); });
    void hydrateServerState().catch(() => {});
  }, [setNetwork, noteOutcome]);

  useEffect(() => {
    let disposed = false;
    // The selected server is known before the app first draws, so it opens with that server's
    // cached library rather than switching to it a moment later.
    void connectToServer().catch(() => {}).then(hydratePersistentStorage).finally(() => {
      if (!disposed) {
        setPreferSharedPlayback(getPersistentItem(sharedPlaybackKey) !== "false");
        setReady(true);
        mark("state-hydrated");
      }
    });
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    // The status last heard. Given it, the desktop app answers as soon as the status changes
    // (or after a few seconds), so a new connection shows the moment it's made.
    let known: NetworkStatus | null = null;
    const check = async () => {
      let next = 3000;
      try {
        await connectToServer();
        if (disposed) return;
        if (!serverConnection?.server) { known = null; setNetwork({ state: "Offline" }); setNetworkServer(null); return; }
        const selected = serverConnection;
        const asked = Date.now();
        const status = await invoke<NetworkStatus>("network_connection_status", { known, waitMs: 3000 });
        if (disposed || selected !== serverConnection) { known = null; return; }
        // A change is followed at once; an unchanged answer has already waited its turn.
        const unchanged = known !== null && JSON.stringify(known) === JSON.stringify(status);
        next = unchanged ? Math.max(250, 3000 - (Date.now() - asked)) : 0;
        known = status;
        setNetworkServer(serverConnection?.baseUrl ?? null);
        setNetwork(status);
        noteOutcome(status);
        if (status.state.startsWith("Connected")) void hydrateServerState().catch(() => {});
      } catch { known = null; if (!disposed) setNetwork({ state: "Offline" }); }
      finally { if (!disposed) timer = setTimeout(() => void check(), next); }
    };
    void check();
    return () => { disposed = true; clearTimeout(timer); };
  }, [ready, connection, setNetwork, noteOutcome]);
  useEffect(installServerStateLifecycle, []);
  // Asked for while the server was still on its way, the services' sign-in state may not have
  // arrived; ask again now that it answers.
  useEffect(() => { if (connected) void refreshServiceAvailability(); }, [connected]);
  useEffect(() => {
    if (ready) void applySharedPlayback((connected || recoveringSharedPlayback) && preferSharedPlayback).catch(() => {});
  }, [ready, connected, recoveringSharedPlayback, preferSharedPlayback, applySharedPlayback]);

  const saveState = useSyncExternalStore(subscribeServerState, serverStateStatus);
  const client = useMemo(() => ({ connected, starting, network, sharedPlayback, setSharedPlayback, reconnect }),
    [connected, starting, network, sharedPlayback, setSharedPlayback, reconnect]);

  // Kept at the same place in both trees, so the splash isn't remounted when the app arrives.
  const splash = <StartupSplash />;
  if (!ready) return <><main className="stateStartup" aria-busy="true"><div data-window-drag-region className="stateTitlebar" /><h1>Loading local music…</h1></main>{splash}</>;
  return <><ClientConnectionContext.Provider value={client}>
    <div className="appViewport"><AudioSettingsProvider>
      <App key={`${sharedPlayback ? "shared" : "local"}:${playerGeneration}`} localOnly={!showServerLibrary} sharedPlayback={sharedPlayback}
        awaitingSharedPlayback={!sharedPlayback && reachable && preferSharedPlayback && !modeError} onPlaybackRelease={registerPlaybackRelease} onPlaybackHandOver={registerPlaybackHandOver} />
    </AudioSettingsProvider></div>
    <StatusNotice notices={[
      ...(serverConnection?.server && prolongedLoss && !settling && !starting
        ? [{ text: `Can't reach ${serverConnection.server.name}. Music on this computer still plays.`, action: { label: "Reconnect", run: reconnect } }] : []),
      ...(modeError ? [{ text: modeError }] : []),
      ...(saveState.error ? [{ text: saveState.error, action: saveState.conflict
        ? { label: "Reload", run: reloadServerState }
        : { label: "Retry", run: () => void flushServerState().catch(() => {}) } }] : []),
    ]} />
    <InviteDialogs />
  </ClientConnectionContext.Provider>{splash}</>;
}

type Notice = { text: string; action?: { label: string; run: () => void } };

/**
 * What's wrong with the connection or saving, kept out of the way: a small dot beside the page
 * history buttons (never over the player). Clicked, it says what's going on.
 */
function StatusNotice({ notices }: { notices: Notice[] }) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const shown = notices.length > 0;
  useEffect(() => { if (!shown) setOpen(false); }, [shown]);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape" || document.activeElement?.closest("dialog, [role='dialog']")) return;
        setOpen(false);
        if (root.current?.contains(document.activeElement)) trigger.current?.focus();
      } else if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  if (!shown) return null;
  return <div ref={root} className="statusNotice">
    <button ref={trigger} type="button" className="statusNoticeDot" aria-label="Connection and sync notices"
      aria-expanded={open} aria-controls={open ? panelId : undefined} data-tooltip="Connection and sync notices"
      onClick={() => setOpen(value => !value)}><span aria-hidden="true" /></button>
    {open && <div id={panelId} className="statusNoticePanel uiMenu" data-instant="">
      {notices.map(notice => <p key={notice.text}>
        <span role="status">{notice.text}</span>
        {notice.action && <button type="button" onClick={() => { notice.action!.run(); setOpen(false); trigger.current?.focus(); }}>{notice.action.label}</button>}
      </p>)}
    </div>}
  </div>;
}
