import type { ProviderDescriptor } from "./providers";

/** What an admin can do with a service on the server, as desktop's and the phone's settings offer it. */
export type ProviderChange = "install" | "enable" | "disable" | "update" | "rollback" | "restart" | "uninstall";

export const providerChanges: Record<ProviderChange, { label: string; busy: string; done: (name: string) => string }> = {
  install: { label: "Install", busy: "Installing…", done: name => `${name} installed.` },
  enable: { label: "Turn on", busy: "Turning on…", done: name => `${name} turned on.` },
  disable: { label: "Turn off", busy: "Turning off…", done: name => `${name} turned off.` },
  update: { label: "Update", busy: "Updating…", done: name => `${name} updated.` },
  rollback: { label: "Roll back", busy: "Rolling back…", done: name => `${name} is back on its previous version.` },
  restart: { label: "Restart", busy: "Restarting…", done: name => `${name} restarted.` },
  uninstall: { label: "Uninstall", busy: "Uninstalling…", done: name => `${name} uninstalled.` },
};

/** The request that makes a change; the server answers once it is done. */
export function providerChangeRequest(id: string, change: ProviderChange): { path: string; body?: { id: string } } {
  return change === "install" ? { path: "/api/local/providers/install", body: { id } } : { path: `/api/local/providers/${id}/${change}` };
}

/** The changes open to an installed service, in the order to list them. */
export function installedChanges({ state, availableVersion, previousVersion }: ProviderDescriptor): ProviderChange[] {
  return [...(availableVersion ? ["update" as const] : []), ...(previousVersion ? ["rollback" as const] : []),
    ...(state === "disabled" ? ["enable" as const] : ["restart" as const, "disable" as const]), "uninstall"];
}

/** Whether its version can be managed; a server from before services could be installed gives none. */
export const isManageable = ({ version, state }: ProviderDescriptor) => version !== "" && state !== "notInstalled";

/** What gets a service that isn't working going again, instead of signing in to it. */
export function neededChange({ state, availableVersion }: ProviderDescriptor): ProviderChange | null {
  switch (state) {
    case "notInstalled": return "install";
    case "disabled": return "enable";
    case "incompatible": return availableVersion ? "update" : "restart";
    case "failed": case "backingOff": return "restart";
    default: return null;
  }
}

export const uninstallWarning = (name: string, server: string) => `This removes ${name} and its account from ${server}. Your library, playlists, favourites and history are kept, but its songs can’t play until you install it again.`;

/** A service's state in a few words; `signedIn` is undefined until the accounts are known. */
export function providerStateText(provider: ProviderDescriptor, signedIn: boolean | undefined) {
  if (provider.installing !== null) return `Installing… ${Math.round(provider.installing * 100)}%`;
  if (signedIn) return "Connected";
  switch (provider.state) {
    case "notInstalled": return "Not installed";
    case "disabled": return "Turned off";
    case "starting": return "Starting…";
    case "backingOff": return "Stopped working. Restarting…";
    case "failed": return provider.error ? `Stopped working. ${provider.error}` : "Stopped working";
    case "incompatible": return provider.error ?? "Needs an update to work with this server";
    default: return signedIn === undefined ? "Checking account…" : "Signed out";
  }
}
