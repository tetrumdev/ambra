import { TextField } from "../design-system/TextField";
import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { localServerAction, selectedServerAction } from "../api/localServer";
import { refreshServerProviders, type ServiceAuthStatus, type StreamingProvider } from "../api/server";
import { getServerConnection } from "../api/serverConnection";
import { localServiceAuth, signInService } from "../utils/serviceSignIn";
import { markServiceConnected, refreshServiceStatus, updateServiceAvailability, useProviders, useServiceStatus } from "../hooks/useServiceAvailability";
import { installedChanges, isManageable, neededChange, providerChanges, providerStateText, uninstallWarning, type ProviderChange } from "../utils/providerManagement";
import { builtInProviders, parseProviders, playbackProvider, type ProviderDescriptor } from "../utils/providers";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import { SpotifyPlaybackSettings } from "./SpotifyPlaybackSettings";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./settings/ManagedServer";
import { ServerActionDialog, type ServerConfirmation } from "./settings/ServerActionDialog";
import { ServerDisclosure } from "./settings/ServerDisclosure";
import { SettingRow } from "./settings/SettingsControls";

type Props = {
  active: boolean;
  managed: ManagedServer;
  onServiceConnected: () => void;
  onOpenConnection: () => void;
};

export function ServiceSettings({ active, managed, onServiceConnected, onOpenConnection }: Props) {
  const { connected } = useClientConnection();
  const { local, localRunning, manageLocal, selected } = managed;
  const config = local.overview?.config;
  const accountsAvailable = managed.available;
  const status = useServiceStatus(active && connected && !manageLocal);
  const [localStatus, setLocalStatus] = useState<ServiceAuthStatus | null>(null);
  const selectedProviders = useProviders();
  const [localProviders, setLocalProviders] = useState<ProviderDescriptor[]>(builtInProviders);
  const providers = manageLocal ? localProviders : selectedProviders;
  const nameOf = (id: StreamingProvider) => providers.find(provider => provider.id === id)?.name ?? id;
  const [statusError, setStatusError] = useState("");
  const callback = useRef(onServiceConnected);
  callback.current = onServiceConnected;
  const [busy, setBusy] = useState<StreamingProvider | null>(null);
  const [signingOut, setSigningOut] = useState<StreamingProvider | null>(null);
  const [changing, setChanging] = useState<{ id: StreamingProvider; change: ProviderChange } | null>(null);
  const [confirmation, setConfirmation] = useState<ServerConfirmation | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [manualSubmit, setManualSubmit] = useState<((url: string) => Promise<void>) | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const accountServer = manageLocal ? config?.id : selected?.id;
  useEffect(() => {
    pending.current?.abort(); pending.current = null;
    setBusy(null); setError(""); setMessage(""); setManualSubmit(null); setCallbackUrl(""); setSubmitting(false); setConfirmation(null);
    return () => { pending.current?.abort(); };
  }, [active, accountsAvailable, accountServer, manageLocal]);

  useEffect(() => {
    if (!active || !localRunning) {
      setLocalStatus(null);
      setStatusError("");
      return;
    }
    if (busy || signingOut || changing) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const [value, known] = await Promise.all([
          localServerAction<ServiceAuthStatus>({ type: "service-status" }),
          localServerAction<{ providers: unknown[] } | null>({ type: "providers" }),
        ]);
        // Null from a server from before services could be installed.
        if (!disposed) { setLocalStatus(value); setLocalProviders(known ? parseProviders(known.providers) : builtInProviders); setStatusError(""); }
      } catch (reason) { if (!disposed) setStatusError(String(reason)); }
      finally { if (!disposed) timer = setTimeout(load, 5000); }
    };
    void load();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, localRunning, config?.id, busy, signingOut, changing]);

  const cancel = () => {
    pending.current?.abort(); pending.current = null;
    setBusy(null); setManualSubmit(null); setCallbackUrl(""); setSubmitting(false); setMessage("Sign-in cancelled.");
  };
  const signIn = async (provider: StreamingProvider) => {
    if (pending.current || signingOut || changing) return;
    const controller = new AbortController(); pending.current = controller;
    setBusy(provider); setError(""); setMessage(""); setCallbackUrl(""); setSubmitting(false);
    try {
      await signInService(provider, controller.signal, submit => {
        if (pending.current === controller) setManualSubmit(() => submit);
      }, manageLocal ? localServiceAuth : undefined, providers.find(({ id }) => id === provider)?.login);
      if (pending.current !== controller || controller.signal.aborted) return;
      if (manageLocal) setLocalStatus(current => current && { ...current, [provider]: true });
      if (!manageLocal || getServerConnection()?.server?.id === config?.id) {
        markServiceConnected(provider); callback.current();
      }
      setMessage(`${nameOf(provider)} connected.`);
    } catch (reason) {
      if (pending.current === controller && !controller.signal.aborted) setError(String(reason));
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(null); }
    }
  };
  const signOut = async (provider: StreamingProvider) => {
    if (signingOut || changing || pending.current) return;
    setSigningOut(provider); setError(""); setMessage("");
    try {
      const value = await (manageLocal ? localServerAction : selectedServerAction)<ServiceAuthStatus>({ type: "sign-out", provider });
      if (manageLocal) setLocalStatus(value);
      if (!manageLocal || getServerConnection()?.server?.id === config?.id) {
        updateServiceAvailability(value); callback.current();
      }
      setMessage(`Signed out of ${nameOf(provider)}.`);
    } catch (reason) { setError(String(reason)); }
    finally { setSigningOut(null); }
  };
  const changeProvider = async (id: StreamingProvider, change: ProviderChange) => {
    if (changing || signingOut || pending.current) return;
    const name = nameOf(id);
    setChanging({ id, change }); setError(""); setMessage("");
    try {
      await managed.admin({ type: "manage-provider", provider: id, change });
      setMessage(providerChanges[change].done(name));
    } catch (reason) { setError(String(reason)); }
    // Read again either way: a failed update can still have changed what is installed.
    if (!manageLocal || getServerConnection()?.server?.id === config?.id) {
      await refreshServerProviders(); await refreshServiceStatus(); callback.current();
    }
    setChanging(null);
  };
  const working = Boolean(busy || signingOut || changing);
  const changeButton = (id: StreamingProvider, change: ProviderChange, primary = false, run: () => void = () => void changeProvider(id, change)) =>
    <button key={change} type="button" className={`uiButton${primary ? " uiButtonPrimary" : ""}`} disabled={working}
      aria-label={`${providerChanges[change].label} ${nameOf(id)}`} onClick={run}>
      {changing?.id === id && changing.change === change ? providerChanges[change].busy : providerChanges[change].label}</button>;
  const serverName = manageLocal ? "the server on this computer" : selected?.name ?? "the selected server";
  const accounts = manageLocal ? localStatus : status;
  const manageable = providers.filter(isManageable);
  const playback = playbackProvider(providers, accounts);
  return <>
    <ManagedServerHeader title="Services" managed={managed} disabled={working} />
    {!accountsAvailable && <ServerUnavailable managed={managed} purpose="use streaming services" onOpenConnection={onOpenConnection} />}
    {accountsAvailable && <div className="settingsGroup">
      <h2 className="uiSectionLabel">Accounts</h2>
      {providers.map(provider => {
        const { id, name } = provider;
        const needed = neededChange(provider);
        const signedIn = accounts?.[id];
        return <SettingRow key={id} label={name} hint={providerStateText(provider, accounts ? signedIn === true : undefined)}>
          {signedIn && (manageLocal || connected)
            ? <button type="button" className="uiButton" disabled={working} aria-label={`Sign out of ${name}`}
              onClick={() => setConfirmation({
                title: `Sign out of ${name}?`,
                description: `This removes the account from ${serverName}. Devices using this server will lose access to the service until you sign in again.`,
                confirm: "Sign out", run: () => void signOut(id),
              })}>{signingOut === id ? "Signing out…" : "Sign out"}</button>
            : needed ? changeButton(id, needed, true)
            : <button type="button" className={`uiButton${signedIn ? "" : " uiButtonPrimary"}`}
              disabled={!accounts || !isTauri() || working || signedIn === true}
              onClick={() => void signIn(id)} aria-label={`Sign in to ${name}`}>
              {signedIn ? "Connected" : busy === id ? "Waiting for sign-in…" : "Sign in"}
            </button>}
        </SettingRow>;
      })}
      {busy && <div className="settingsActions">
        <p role="status" className="settingsMuted">Finish signing in to {nameOf(busy)} in your browser.</p>
        <button type="button" className="uiButton" onClick={cancel}>Cancel</button>
      </div>}
      {busy && manualSubmit && <form className="settingsCallbackForm" onSubmit={event => {
        event.preventDefault();
        if (submitting || !callbackUrl.trim()) return;
        const controller = pending.current;
        setSubmitting(true); setError("");
        void manualSubmit(callbackUrl).then(() => {
          if (pending.current === controller) setCallbackUrl("");
        }).catch(reason => {
          if (pending.current === controller) setError(String(reason));
        }).finally(() => { if (pending.current === controller) setSubmitting(false); });
      }}>
        <p className="settingsMuted">If sign-in doesn’t finish automatically, paste the final URL from your browser’s address bar.</p>
        <TextField type="password" aria-label={`${nameOf(busy)} callback URL`}
          value={callbackUrl} onChange={event => setCallbackUrl(event.currentTarget.value)} autoComplete="off" spellCheck={false} />
        <button type="submit" className="uiButton uiButtonPrimary" disabled={submitting || !callbackUrl.trim()}>Finish sign-in</button>
      </form>}
      {message && <p className="settingsMuted" role="status">{message}</p>}
      {(error || (manageLocal && statusError)) && <p className="settingsError" role="alert">{error || statusError}</p>}
    </div>}
    {accountsAvailable && manageable.length > 0 && <div className="settingsGroup">
      <ServerDisclosure title="Manage services">
        {manageable.map(provider => {
          const { id, name, version, availableVersion } = provider;
          return <SettingRow key={id} label={name} hint={`Version ${version}${availableVersion ? `. ${availableVersion} is available` : ""}`}>
            {installedChanges(provider).map(change => change === "uninstall" ? changeButton(id, change, false, () => setConfirmation({
              title: `Uninstall ${name}?`, description: uninstallWarning(name, serverName),
              confirm: "Uninstall", run: () => void changeProvider(id, change),
            })) : changeButton(id, change, change === "update"))}
          </SettingRow>;
        })}
      </ServerDisclosure>
    </div>}
    {accountsAvailable && playback && <SpotifyPlaybackSettings key={managed.key} active={active} admin={managed.admin}
      spotifyConnected={Boolean(accounts?.[playback.id])} windows={manageLocal && Boolean(local.overview?.windows)} />}
    {active && confirmation && <ServerActionDialog onDismiss={() => setConfirmation(null)} confirmation={confirmation} />}
  </>;
}
