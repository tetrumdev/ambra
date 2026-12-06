import { serverBaseUrl } from "./serverConnection";

export type ConnectProvider = "spotify";

export type ConnectStatus = {
  state: "signedOut" | "connecting" | "ready";
  devices: { id: string; name: string; local: boolean; canTransfer: boolean; requiresActivation?: boolean }[];
  activeDeviceId: string | null;
  playback: {
    title: string;
    playing: boolean;
    buffering: boolean;
    positionMs: number;
    durationMs: number;
  } | null;
  error: string | null;
};

export type ConnectCommand =
  | { type: "transfer"; deviceId: string }
  | { type: "play" | "pause" | "previous" | "next" }
  | { type: "seek"; positionMs: number };

async function request(provider: ConnectProvider, init: RequestInit) {
  const response = await fetch(`${serverBaseUrl}/api/connect/${provider}`, init);
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(detail?.error ?? (response.status === 404
      ? "Update Ambra Server to use Spotify Connect."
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
