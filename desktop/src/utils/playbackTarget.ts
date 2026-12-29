import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { serverBaseUrl, serverConnectionSignal, subscribeServerConnection, getServerConnection } from "../api/serverConnection";
import type { AudioSettings, NativeAudioDevice } from "./audioSettings";
import type { CoreOutput } from "../api/core";

/**
 * The computers using this server and their outputs. The server's core decides which output
 * plays (api/core.ts); these are for choosing one and setting it up, on any computer.
 */
/** `syncs`: the app there can play in step with other outputs (a synced group). `friend`: a friend's device, whose volume is theirs. */
export type RemoteEndpoint = { id: string; name: string; devices: NativeAudioDevice[]; availableDevices?: NativeAudioDevice[]; selectedDeviceId: string | null; syncs: boolean; friend?: boolean };
export type EndpointRef = { endpointId: string; endpointName: string };

/** This computer's current output, once it has a server to name it to. */
export function outputOnThisComputer(settings: AudioSettings | undefined): CoreOutput | null {
  const connection = getServerConnection();
  if (!connection) return null;
  const deviceId = settings?.selectedOutputId ?? "";
  const deviceName = settings?.outputs.find(output => output.id === deviceId)?.name ?? "System Output";
  return { endpointId: connection.clientId, deviceId, endpointName: connection.clientName, deviceName };
}

/** Runs one of the setup commands another computer takes (`COMMANDS` in the server's endpoints.rs). */
export async function invokeOn<T>(on: EndpointRef, command: string, args?: Record<string, unknown>): Promise<T> {
  const signal = serverConnectionSignal();
  const response = await fetch(`${serverBaseUrl}/api/endpoints/${encodeURIComponent(on.endpointId)}/command`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, args: args ?? {} }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  signal.throwIfAborted();
  if (!response.ok) throw new Error(body?.error ?? `${on.endpointName} answered ${response.status}`);
  return body as T;
}

/** The computers using this server with their outputs, while `active`; this one too unless `othersOnly`. */
export function useEndpoints(active: boolean, othersOnly = false, live = true) {
  const [endpoints, setEndpoints] = useState<RemoteEndpoint[]>([]);
  const known = useRef(new Map<string, { endpoint: RemoteEndpoint; missingSince?: number }>());
  const connection = useSyncExternalStore(subscribeServerConnection, getServerConnection);
  useEffect(() => {
    setEndpoints([]);
    known.current.clear();
  }, [active, othersOnly, connection]);
  useEffect(() => {
    if (!active || !connection?.server) return;
    let disposed = false;
    let running = false;
    const abort = new AbortController();
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const response = await fetch(`${serverBaseUrl}/api/endpoints`, { cache: "no-store", signal: AbortSignal.any([abort.signal, serverConnectionSignal(), AbortSignal.timeout(5000)]) });
        if (!response.ok) return;
        const list = await response.json() as (Omit<RemoteEndpoint, "syncs"> & { status?: { syncV1?: boolean } | null })[];
        const next: RemoteEndpoint[] = list.filter(endpoint => (endpoint.availableDevices ?? endpoint.devices).length > 0 && !(othersOnly && endpoint.id === connection.clientId))
          .map(({ id, name, devices, availableDevices, selectedDeviceId, status, friend }) => ({ id, name, devices, availableDevices, selectedDeviceId, syncs: status?.syncV1 === true, friend }));
        if (disposed) return;
        // A phone can miss a few polls while reconnecting. Explicit changes to a
        // present endpoint (including disabling an output) still apply immediately.
        const now = performance.now();
        const present = new Set(next.map(endpoint => endpoint.id));
        for (const endpoint of next) known.current.set(endpoint.id, { endpoint });
        for (const [id, entry] of known.current) {
          if (present.has(id)) continue;
          entry.missingSince ??= now;
          if (now - entry.missingSince >= 3000) known.current.delete(id);
          else next.push(entry.endpoint);
        }
        setEndpoints(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
      } catch { /* Offline: keep the last list until the server answers. */ }
      finally { running = false; }
    };
    void refresh();
    // Preload before the first open and keep the list while switching poll rates.
    const timer = setInterval(() => void refresh(), live ? 1000 : 10000);
    return () => { disposed = true; abort.abort(); clearInterval(timer); };
  }, [active, othersOnly, connection, live]);
  return endpoints;
}
