import { invoke } from "@tauri-apps/api/core";
import { providerChangeRequest, type ProviderChange } from "../utils/providerManagement";
import type { StreamingProvider } from "./server";
import { serverBaseUrl } from "./serverConnection";

export type LocalServerConfig = {
  /** Missing from servers that can't update themselves over `/api/local/update`. */
  version?: string;
  id: string;
  name: string;
  bind: string;
  listening: string | null;
  discovery: boolean;
  p2p: boolean;
  tailcat: boolean;
  pwnat: boolean;
  publicEndpoint: string | null;
  pairedClients: number;
  path: string;
};

export type LocalServerOverview = {
  installation: { path: string; installed: boolean; available: boolean };
  config: LocalServerConfig | null;
  configurationError: string | null;
  windows: boolean;
};

type ConfigChange = Partial<Pick<LocalServerConfig, "name" | "bind" | "discovery" | "p2p" | "tailcat" | "pwnat" | "publicEndpoint">>;
export type LocalServerAction =
  | { type: "start" | "stop" | "restart" | "update" | "network" | "identity" | "pairing" | "pairing-link" | "service-status" | "providers" | "spotify-status" }
  | { type: "save-config"; change: ConfigChange }
  | { type: "approve" | "deny"; code: string }
  | { type: "revoke"; client: string }
  | { type: "friends" }
  /** `id` shows an open invite again, with its time changed if `hours` is there. */
  | { type: "invite-friend"; invite: { id?: string; hours?: number | null; name?: string } }
  | { type: "remove-friend"; id: string }
  | { type: "sign-in" | "sign-out"; provider: StreamingProvider }
  | { type: "complete-sign-in"; provider: StreamingProvider; callbackUrl: string; attemptId: string }
  | { type: "cancel-sign-in"; provider: StreamingProvider; attemptId: string }
  | { type: "manage-provider"; provider: StreamingProvider; change: ProviderChange }
  | { type: "spotify-connect"; clientId: string }
  | { type: "soloist-setup"; apiKey?: string }
  | { type: "soloist-pair" | "soloist-check" | "soloist-reset" | "soloist-sign-out" | "soloist-disable" | "soloist-driver" };

export const localServerOverview = () => invoke<LocalServerOverview>("local_server_overview");
export const localServerAction = <T = void>(action: LocalServerAction) => invoke<T>("local_server_action", { action });
export const downloadLocalServer = () => invoke("install_server_command");

/** Runs `localServerAction` or `selectedServerAction`: settings panels work against either server. */
export type ServerAdmin = <T = void>(action: LocalServerAction) => Promise<T>;

type SelectedOnlyAction = { type: "config" | "update-status" };
type Route = [method: "GET" | "POST", path: string, body?: unknown, seconds?: number];
function selectedRoute(action: LocalServerAction | SelectedOnlyAction): Route {
  switch (action.type) {
    case "config": return ["GET", "/api/local/config"];
    case "update-status": return ["GET", "/api/local/update", undefined, 30];
    case "update": return ["POST", "/api/local/update", undefined, 360];
    case "network": case "identity": return ["GET", "/api/local/network"];
    case "pairing": return ["GET", "/api/local/pairing"];
    case "pairing-link": return ["GET", "/api/local/pairing/qr"];
    case "save-config": return ["POST", "/api/local/config", action.change];
    case "approve": case "deny": return ["POST", `/api/local/pairing/${action.type}`, { code: action.code }];
    case "revoke": return ["POST", "/api/local/pairing/revoke", { client: action.client }];
    case "friends": return ["GET", "/api/local/friends"];
    case "invite-friend": return ["POST", "/api/local/friends/invite", action.invite, 30];
    case "remove-friend": return ["POST", "/api/local/friends/remove", { id: action.id }];
    case "service-status": return ["GET", "/api/auth/status"];
    case "providers": return ["GET", "/api/providers"];
    case "manage-provider": {
      const { path, body } = providerChangeRequest(action.provider, action.change);
      return ["POST", path, body, 360];
    }
    case "sign-in": return ["POST", `/api/auth/${action.provider}/start?browser=true`, undefined, 30];
    case "complete-sign-in": return ["POST", `/api/auth/${action.provider}/complete`, { callbackUrl: action.callbackUrl, attemptId: action.attemptId }, 45];
    case "cancel-sign-in": return ["POST", `/api/auth/${action.provider}/cancel`, { attemptId: action.attemptId }];
    case "sign-out": return ["POST", `/api/auth/${action.provider}/disconnect`, undefined, 30];
    case "spotify-connect": return ["POST", "/api/local/spotify/connect/authorize", { clientId: action.clientId }, 180];
    case "spotify-status": return ["GET", "/api/spotify/playback/status"];
    case "soloist-setup": return ["POST", "/api/local/spotify/playback?waitForInstall=true", { losslessEnabled: true, downloadConsent: true, apiKey: action.apiKey }, 360];
    case "soloist-disable": return ["POST", "/api/local/spotify/playback", { losslessEnabled: false, downloadConsent: false }, 30];
    case "soloist-driver": return ["POST", "/api/local/spotify/soloist/driver", undefined, 360];
    case "soloist-pair": case "soloist-check": case "soloist-reset": case "soloist-sign-out":
      return ["POST", `/api/local/spotify/soloist/${action.type.slice("soloist-".length)}`, undefined, 30];
    case "start": case "stop": case "restart":
      throw new Error("Start, stop and restart the server on the computer running it.");
  }
}

async function selectedServerRequest<T>(action: LocalServerAction | SelectedOnlyAction): Promise<T> {
  const [method, path, body, seconds = 10] = selectedRoute(action);
  const response = await fetch(`${serverBaseUrl}${path}`, {
    method, signal: AbortSignal.timeout(seconds * 1000),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value: unknown = null;
  try { value = text ? JSON.parse(text) : null; } catch { /* keep the raw text for the error */ }
  if (response.status === 404 && action.type === "update-status") return null as T;
  if (!response.ok) {
    const message = (value as { error?: unknown } | null)?.error;
    throw new Error(typeof message === "string" ? message
      : response.status === 404 ? "This server does not support that control. Update it to the latest build." : text || `HTTP ${response.status}`);
  }
  return (action.type === "identity" ? (value as { publicKey: string }).publicKey : value) as T;
}

/** The same controls as `localServerAction`, sent to the selected server over the paired connection. */
export const selectedServerAction: ServerAdmin = action => selectedServerRequest(action);
export const selectedServerConfig = () => selectedServerRequest<LocalServerConfig>({ type: "config" });

/** `blocked` says why this server can't install the update itself. */
export type ServerUpdateStatus = { version: string; latest: string; available: boolean; blocked: string | null };
/** Null from a server too old to update itself for a paired device. */
export const selectedServerUpdate = () => selectedServerRequest<ServerUpdateStatus | null>({ type: "update-status" });
/** Resolves with the installed version once it is in place; the server restarts into it a moment later. */
export const installSelectedServerUpdate = () => selectedServerRequest<{ version: string }>({ type: "update" });
export async function selectedServerVersion() {
  const response = await fetch(`${serverBaseUrl}/api/server/info`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return ((await response.json()) as { version: string }).version;
}
