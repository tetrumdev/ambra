import { invoke, isTauri } from "@tauri-apps/api/core";
import type { MusicProvider } from "../types/music";
import { readJsonLines } from "../utils/jsonLines";
import { musicProviderName } from "../utils/musicProviderName";
import { serverBaseUrl } from "./serverConnection";

/** A service with the `connect` capability. */
export type ConnectProvider = MusicProvider;

export type RepeatMode = "off" | "context" | "track";
export type ConnectDevice = {
  id: string;
  name: string;
  local?: boolean;
  canTransfer: boolean;
  requiresActivation?: boolean;
  restricted?: boolean;
  discoveryIds?: string[];
};

export type ConnectStatus = {
  state: "signedOut" | "connecting" | "ready";
  devices: ConnectDevice[];
  activeDeviceId: string | null;
  playback: {
    title: string;
    playing: boolean;
    buffering: boolean;
    positionMs: number;
    durationMs: number;
  } | null;
  error: string | null;
  controls?: {
    volumePercent: number | null;
    supportsVolume: boolean;
    shuffle: boolean | null;
    repeat: RepeatMode | null;
    disallowed: string[];
  };
  webAuthorizationRequired?: boolean;
};

export type ConnectCommand =
  | { type: "transfer"; deviceId: string }
  | { type: "disconnect" }
  | { type: "volume"; percent: number }
  | { type: "shuffle"; enabled: boolean }
  | { type: "repeat"; mode: RepeatMode };

async function request(provider: ConnectProvider, init: RequestInit) {
  const response = await fetch(`${serverBaseUrl}/api/connect/${provider}`, init);
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(detail?.error ?? (response.status === 404
      ? `Update Ambra Server to use ${musicProviderName(provider)} Connect.`
      : `Connect request failed (HTTP ${response.status})`));
  }
  return response;
}

export async function connectStatus(provider: ConnectProvider, signal: AbortSignal): Promise<ConnectStatus> {
  return (await request(provider, { signal })).json();
}

export async function sendConnectCommand(provider: ConnectProvider, command: ConnectCommand, signal: AbortSignal) {
  await request(provider, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal,
  });
}

export async function followConnectStatus(
  provider: ConnectProvider,
  signal: AbortSignal,
  receive: (status: ConnectStatus) => void,
): Promise<boolean> {
  const stream = new AbortController();
  const abort = () => stream.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let timer: ReturnType<typeof setTimeout>;
  const heard = () => {
    clearTimeout(timer);
    timer = setTimeout(abort, 15_000);
  };
  heard();
  try {
    const response = await fetch(`${serverBaseUrl}/api/connect/${provider}/events`, {
      signal: stream.signal,
      cache: "no-store",
    });
    if (!response.ok || !response.body || !response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
      return false;
    }
    await readJsonLines<ConnectStatus>(response.body, receive, heard);
    return true;
  } finally {
    clearTimeout(timer!);
    stream.abort();
    signal.removeEventListener("abort", abort);
  }
}

export type LanReceiver = { id: string; name: string; aliasId: string | null; castKey?: string };

export function scanConnectReceivers(): Promise<LanReceiver[]> {
  return isTauri() ? invoke<LanReceiver[]>("scan_spotify_receivers") : Promise.resolve([]);
}

export function mergeConnectDevices(devices: ConnectDevice[], receivers: LanReceiver[]): ConnectDevice[] {
  const result = [...devices];
  const seen = new Set(devices.flatMap(device => [device.id, ...(device.discoveryIds ?? [])]));
  for (const receiver of receivers) {
    const identity = `lan:${receiver.id}:`;
    const id = receiver.castKey ?? identity + (receiver.aliasId ?? "");
    const castDuplicate = receiver.castKey && receivers.some(other =>
      other.id === receiver.id && other.castKey && other.castKey !== receiver.castKey);
    if (seen.has(id) || (!receiver.aliasId && !castDuplicate
      && (seen.has(receiver.id) || seen.has(identity)))) continue;
    if (receiver.aliasId && result.some(device =>
      device.name.toLowerCase() === receiver.name.toLowerCase()
      && (device.id === receiver.id || device.discoveryIds?.includes(identity)))) continue;
    seen.add(id);
    result.push({ id, name: receiver.name, canTransfer: false, requiresActivation: true });
  }
  return result;
}
