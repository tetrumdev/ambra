import { useState, useSyncExternalStore } from "react";
import { localServerAction, selectedServerAction } from "../../api/localServer";
import { getServerConnection, subscribeServerConnection } from "../../api/serverConnection";
import { Dropdown } from "../../design-system/Dropdown";
import { useClientConnection } from "../../hooks/ClientConnectionContext";
import { useLocalServer } from "./LocalServerSettings";

/** The server the Services, Devices and Configuration pages manage: the selected one, or the one on this computer. */
export function useManagedServer(active: boolean) {
  const { connected } = useClientConnection();
  const server = useSyncExternalStore(subscribeServerConnection, getServerConnection)?.server;
  // A friend's server isn't theirs to manage.
  const selected = server?.friend ? undefined : server;
  const local = useLocalServer(active);
  const [target, setTarget] = useState<"selected" | "local">("selected");
  const config = local.overview?.config;
  const localRunning = Boolean(config?.listening);
  const localSelected = Boolean(config && selected?.id === config.id);
  /** Both a selected server and another one on this computer, so the pages offer a choice. */
  const separate = Boolean(config && selected && !localSelected);
  const manageLocal = Boolean(config) && (!selected || localSelected || target === "local");
  return {
    local, localRunning, selected, separate, manageLocal, setTarget, friend: server?.friend ?? false,
    /** Changes when the pages move to another server, to start them afresh. */
    key: manageLocal ? "local" : selected?.id ?? "none",
    name: manageLocal ? config!.name : selected?.name,
    available: manageLocal ? localRunning : connected && !server?.friend,
    admin: manageLocal ? localServerAction : selectedServerAction,
  };
}

export type ManagedServer = ReturnType<typeof useManagedServer>;

/** A server page's title, with the server it is about. */
export function ManagedServerHeader({ title, managed, disabled }: { title: string; managed: ManagedServer; disabled?: boolean }) {
  return <header className="settingsPageHeader serverPageHeader">
    <h1 className="settingsTitle uiPageTitle">{title}</h1>
    {managed.separate ? <Dropdown label="Server" value={managed.manageLocal ? "local" : "selected"} disabled={disabled} onChange={managed.setTarget} options={[
      { value: "selected", label: managed.selected?.name ?? "Selected server" },
      { value: "local", label: "This computer" },
    ]} /> : managed.name && <span className="settingsChip">{managed.name}</span>}
  </header>;
}

/** Stands in for a page whose server can't be reached. */
export function ServerUnavailable({ managed, purpose, onOpenConnection }: { managed: ManagedServer; purpose: string; onOpenConnection: () => void }) {
  const installation = managed.local.overview?.installation;
  if (!managed.selected && !managed.manageLocal && installation?.available && !installation.installed) return <div className="settingsGroup">
    <p className="settingsMuted">Set up a server on this computer, or connect to another, to {purpose}.</p>
    <button type="button" className="uiButton uiButtonPrimary" onClick={onOpenConnection}>Set up a server</button>
  </div>;
  return <div className="settingsGroup">
    <p className="settingsMuted">{managed.manageLocal ? `Start the server on this computer to ${purpose}.`
      : managed.selected ? `${managed.selected.name} is offline. Reconnect to ${purpose}.` : managed.friend ? `Only the owner of the server you joined can ${purpose}.` : `Connect to a server to ${purpose}.`}</p>
    <button type="button" className="uiButton" onClick={onOpenConnection}>Open Connection</button>
  </div>;
}
