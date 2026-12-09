import { createContext, useContext } from "react";

export type NetworkStatus = {
  state: string;
  method?: string | null;
  error?: string | null;
  tailcatPath?: { kind: "unknown" | "direct" | "derp"; region?: number } | null;
};
export type ClientConnection = {
  connected: boolean;
  /** Just opened: connection and playback errors aren't shown yet, as they're nearly always gone a moment later. */
  starting: boolean;
  network: NetworkStatus;
  sharedPlayback: boolean;
  setSharedPlayback: (shared: boolean, remember?: boolean) => Promise<void>;
  reconnect: () => void;
};
export const ClientConnectionContext = createContext<ClientConnection>({
  connected: false, starting: false, network: { state: "Offline" }, sharedPlayback: false,
  setSharedPlayback: async () => {}, reconnect: () => {},
});
export const useClientConnection = () => useContext(ClientConnectionContext);
