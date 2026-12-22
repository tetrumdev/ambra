import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { localServerAction, selectedServerAction } from "../api/localServer";
import type { ServiceAuthStatus, StreamingProvider } from "../api/server";
import { getServerConnection } from "../api/serverConnection";
import { localServiceAuth, signInService } from "../utils/serviceSignIn";
import { markServiceConnected, updateServiceAvailability, useServiceStatus } from "../hooks/useServiceAvailability";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import { SpotifyPlaybackSettings } from "./SpotifyPlaybackSettings";
import { ManagedServerHeader, ServerUnavailable, type ManagedServer } from "./settings/ManagedServer";
import { ServerActionDialog } from "./settings/ServerActionDialog";
import { SettingRow } from "./settings/SettingsControls";

const providers = ["tidal", "qobuz", "spotify"] as const;
const names = { tidal: "Tidal", qobuz: "Qobuz", spotify: "Spotify" };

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
  const [statusError, setStatusError] = useState("");
  const callback = useRef(onServiceConnected);
  callback.current = onServiceConnected;
  const [busy, setBusy] = useState<StreamingProvider | null>(null);
  const [signingOut, setSigningOut] = useState<StreamingProvider | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState<StreamingProvider | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [manualSubmit, setManualSubmit] = useState<((url: string) => Promise<void>) | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const accountServer = manageLocal ? config?.id : selected?.id;
  useEffect(() => {
    pending.current?.abort(); pending.current = null;
    setBusy(null); setError(""); setMessage(""); setManualSubmit(null); setCallbackUrl(""); setSubmitting(false); setConfirmSignOut(null);
    return () => { pending.current?.abort(); };
  }, [active, accountsAvailable, accountServer, manageLocal]);

  useEffect(() => {
    if (!active || !localRunning) {
      setLocalStatus(null);
      setStatusError("");
      return;
    }
    if (busy || signingOut) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const value = await localServerAction<ServiceAuthStatus>({ type: "service-status" });
        if (!disposed) { setLocalStatus(value); setStatusError(""); }
      } catch (reason) { if (!disposed) setStatusError(String(reason)); }
      finally { if (!disposed) timer = setTimeout(load, 5000); }
    };
    void load();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, localRunning, config?.id, busy, signingOut]);

  const cancel = () => {
    pending.current?.abort(); pending.current = null;
    setBusy(null); setManualSubmit(null); setCallbackUrl(""); setSubmitting(false); setMessage("Sign-in cancelled.");
  };
  const signIn = async (provider: StreamingProvider) => {
    if (pending.current || signingOut) return;
    const controller = new AbortController(); pending.current = controller;
    setBusy(provider); setError(""); setMessage(""); setCallbackUrl(""); setSubmitting(false);
    try {
      await signInService(provider, controller.signal, submit => {
        if (pending.current === controller) setManualSubmit(() => submit);
      }, manageLocal ? localServiceAuth : undefined);
      if (pending.current !== controller || controller.signal.aborted) return;
      if (manageLocal) setLocalStatus(current => current && { ...current, [provider]: true });
      if (!manageLocal || getServerConnection()?.server?.id === config?.id) {
        markServiceConnected(provider); callback.current();
      }
      setMessage(`${names[provider]} connected.`);
    } catch (reason) {
      if (pending.current === controller && !controller.signal.aborted) setError(String(reason));
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(null); }
    }
  };
  const signOut = async (provider: StreamingProvider) => {
    if (signingOut || pending.current) return;
    setSigningOut(provider); setError(""); setMessage("");
    try {
      const value = await (manageLocal ? localServerAction : selectedServerAction)<ServiceAuthStatus>({ type: "sign-out", provider });
      if (manageLocal) setLocalStatus(value);
      if (!manageLocal || getServerConnection()?.server?.id === config?.id) {
        updateServiceAvailability(value); callback.current();
      }
      setMessage(`Signed out of ${names[provider]}.`);
    } catch (reason) { setError(String(reason)); }
    finally { setSigningOut(null); }
  };
  const accounts = manageLocal ? localStatus : status;
  return <>
    <ManagedServerHeader title="Services" managed={managed} disabled={Boolean(busy || signingOut)} />
    {!accountsAvailable && <ServerUnavailable managed={managed} purpose="use streaming services" onOpenConnection={onOpenConnection} />}
    {accountsAvailable && <div className="settingsGroup">
      <h2 className="uiSectionLabel">Accounts</h2>
      {providers.map(provider => <SettingRow key={provider} label={names[provider]}
        hint={accounts?.[provider] ? "Connected" : !accounts ? "Checking account…" : "Signed out"}>
        {accounts?.[provider] && (manageLocal || connected)
          ? <button type="button" className="uiButton" disabled={Boolean(busy || signingOut)} aria-label={`Sign out of ${names[provider]}`}
            onClick={() => setConfirmSignOut(provider)}>{signingOut === provider ? "Signing out…" : "Sign out"}</button>
          : <button type="button" className={`uiButton${accounts?.[provider] ? "" : " uiButtonPrimary"}`}
            disabled={!accounts || !isTauri() || busy !== null || signingOut !== null || accounts[provider] === true}
            onClick={() => void signIn(provider)} aria-label={`Sign in to ${names[provider]}`}>
            {accounts?.[provider] ? "Connected" : busy === provider ? "Waiting for sign-in…" : "Sign in"}
          </button>}
      </SettingRow>)}
      {busy && <div className="settingsActions">
        <p role="status" className="settingsMuted">Finish signing in to {names[busy]} in your browser.</p>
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
        <input className="uiField" type="password" aria-label={`${names[busy]} callback URL`}
          value={callbackUrl} onChange={event => setCallbackUrl(event.currentTarget.value)} autoComplete="off" spellCheck={false} />
        <button type="submit" className="uiButton uiButtonPrimary" disabled={submitting || !callbackUrl.trim()}>Finish sign-in</button>
      </form>}
      {message && <p className="settingsMuted" role="status">{message}</p>}
      {(error || (manageLocal && statusError)) && <p className="settingsError" role="alert">{error || statusError}</p>}
    </div>}
    {accountsAvailable && <SpotifyPlaybackSettings key={managed.key} active={active} admin={managed.admin}
      spotifyConnected={Boolean(accounts?.spotify)} windows={manageLocal && Boolean(local.overview?.windows)} />}
    {active && confirmSignOut && <ServerActionDialog onDismiss={() => setConfirmSignOut(null)} confirmation={{
      title: `Sign out of ${names[confirmSignOut]}?`,
      description: `This removes the account from ${manageLocal ? "the server on this computer" : selected?.name ?? "the selected server"}. Devices using this server will lose access to the service until you sign in again.`,
      confirm: "Sign out", run: () => void signOut(confirmSignOut),
    }} />}
  </>;
}
