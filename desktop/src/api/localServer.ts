import { invoke } from "@tauri-apps/api/core";
import type { StreamingProvider } from "./server";

export type LocalServerConfig = {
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
  | { type: "start" | "stop" | "restart" | "network" | "identity" | "pairing" | "pairing-link" | "service-status" | "spotify-status" }
  | { type: "save-config"; change: ConfigChange }
  | { type: "approve" | "deny"; code: string }
  | { type: "revoke"; client: string }
  | { type: "sign-in" | "sign-out"; provider: StreamingProvider }
  | { type: "complete-sign-in"; provider: StreamingProvider; callbackUrl: string; attemptId: string }
  | { type: "cancel-sign-in"; provider: StreamingProvider; attemptId: string }
  | { type: "spotify-connect"; clientId: string }
  | { type: "soloist-setup"; apiKey?: string }
  | { type: "soloist-pair" | "soloist-check" | "soloist-reset" | "soloist-sign-out" | "soloist-disable" | "soloist-driver" };

export const localServerOverview = () => invoke<LocalServerOverview>("local_server_overview");
export const localServerAction = <T = void>(action: LocalServerAction) => invoke<T>("local_server_action", { action });
export const downloadLocalServer = () => invoke("install_server_command");
