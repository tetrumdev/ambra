import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useState, type MouseEvent } from "react";
import type { LocalServerAction, ServerAdmin } from "../api/localServer";
import type { SoloistStatus } from "../api/spotifyPlayback";
import { ServerActionDialog, type ServerConfirmation } from "./settings/ServerActionDialog";
import { ServerDisclosure } from "./settings/ServerDisclosure";
import { SettingRow } from "./settings/SettingsControls";

const playbackStates: Record<SoloistStatus["state"], string> = {
  not_installed: "Soloist isn’t installed", downloading: "Downloading Soloist", unsupported_platform: "Soloist is unavailable on this platform",
  api_key_required: "Soloist needs an API key", pairing_required: "Soloist needs pairing", ready: "Soloist is ready",
  playing: "Playing", paused: "Paused", buffering: "Buffering", updating: "Updating Soloist",
  expired: "The Soloist build has expired", error: "Soloist needs attention",
};

export function SpotifyPlaybackSettings({ active, admin, spotifyConnected, windows }: {
  active: boolean;
  admin: ServerAdmin;
  spotifyConnected: boolean;
  /** The server is on this computer, running Windows, so its audio driver can be set up from here. */
  windows: boolean;
}) {
  const [status, setStatus] = useState<SoloistStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<ServerConfirmation | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [consent, setConsent] = useState(false);
  const [clientId, setClientId] = useState("");
  const [pairing, setPairing] = useState(false);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const value = await admin<SoloistStatus>({ type: "spotify-status" });
        if (!disposed) { setStatus(value); setStatusError(""); }
      } catch (reason) { if (!disposed) setStatusError(String(reason)); }
      finally { if (!disposed) timer = setTimeout(refresh, 3000); }
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, admin]);
  const openBrowserLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isTauri()) return;
    event.preventDefault();
    void openUrl(event.currentTarget.href).catch(() => setError("Couldn’t open the Spotify link in your browser."));
  };
  const work = async (progress: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(progress);
    setMessage("");
    setError("");
    try { await action(); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(""); }
  };
  const run = (action: LocalServerAction, progress: string, done: string) => void work(progress, async () => {
    setStatus(await admin<SoloistStatus>(action));
    setPairing(action.type === "soloist-pair");
    setMessage(done);
  });
  const setup = () => void work("Preparing Soloist. Installation may take a few minutes…", async () => {
    const result = await admin<SoloistStatus>({ type: "soloist-setup", apiKey: apiKey.trim() || undefined });
    setStatus(result);
    setApiKey("");
    if (!result.losslessEnabled || !result.downloadConsent) throw new Error("Lossless playback was disabled during setup. Try setup again to enable it.");
    if (!result.build || result.state === "expired") throw new Error(result.error?.message ?? "Soloist installation did not finish. Check for updates or try setup again.");
    if (!(result.paired && result.accountMatches)) {
      setStatus(await admin<SoloistStatus>({ type: "soloist-pair" }));
      setPairing(true);
    } else setMessage("Soloist is installed and paired.");
  });
  const pairHint = pairing && !(status?.paired && status.accountMatches) && !status?.error;
  const quality = status?.preferredQuality === "lossless" ? "Lossless preferred" : "High quality";
  const renderer = status?.effectiveRenderer === "soloist" ? "Soloist" : status?.effectiveRenderer === "librespot" ? "Librespot" : null;
  return <section className="settingsGroup" aria-label="Spotify playback">
    <h2 className="uiSectionLabel">Spotify playback</h2>
    {status && <SettingRow label={quality}
      hint={[playbackStates[status.state], renderer && `Current renderer: ${renderer}`].filter(Boolean).join(" · ")}>
      {status.losslessEnabled && <button type="button" className="uiButton" disabled={Boolean(busy)}
        onClick={() => run({ type: "soloist-check" }, "Checking for updates…", "Soloist update check requested.")}>Check for updates</button>}
    </SettingRow>}
    {!status && !statusError && <p className="settingsMuted" role="status">Reading playback status…</p>}
    {statusError && <p className="settingsError" role="alert">{statusError}</p>}
    <ServerDisclosure title="Lossless playback">
      <p className="settingsMuted">{spotifyConnected ? "Soloist runs on this server and pairs with the Spotify account connected to Ambra."
        : "Sign in to Spotify on this server before setting up lossless playback."}</p>
      <p className="settingsMuted"><a className="settingsLink" href="https://developer.spotify.com/dashboard/soloist" target="_blank" rel="noreferrer"
        onClick={openBrowserLink}>Get a personal API key from Spotify</a></p>
      {status?.error && <p className="settingsError" role="alert">{status.error.message}</p>}
      {status && <>
        <form onSubmit={event => { event.preventDefault(); setup(); }}>
          <SettingRow label="Soloist API key" hint="The key is stored on this server.">
            <input className="uiField serverSettingsField" type="password" aria-label="Soloist API key" autoComplete="off" spellCheck={false}
              placeholder={status.apiKeyPresent ? "Saved key" : undefined} value={apiKey} disabled={Boolean(busy) || !spotifyConnected}
              onChange={event => setApiKey(event.currentTarget.value)} />
          </SettingRow>
          {!status.downloadConsent && <label className="serverConsent">
            <input type="checkbox" checked={consent} disabled={Boolean(busy) || !spotifyConnected} onChange={event => setConsent(event.currentTarget.checked)} />
            <span>Allow Ambra to download Soloist and install automatic updates on this server.{" "}
              <a href="https://developer.spotify.com/documentation/soloist/reference/downloads-and-updates" target="_blank" rel="noreferrer"
                onClick={openBrowserLink}>Spotify’s download terms</a>
            </span>
          </label>}
          <div className="settingsActions serverSettingsFooter">
            <button type="submit" className="uiButton uiButtonPrimary" disabled={Boolean(busy) || !spotifyConnected ||
              !(status.apiKeyPresent || apiKey.trim()) || !(status.downloadConsent || consent)}>
              {status.losslessEnabled ? "Run setup again" : "Set up lossless"}
            </button>
            {status.losslessEnabled && status.build && !status.paired && <button type="button" className="uiButton" disabled={Boolean(busy) || !spotifyConnected}
              onClick={() => run({ type: "soloist-pair" }, "Starting pairing…", "Soloist pairing started.")}>Pair in Spotify</button>}
            {status.losslessEnabled && <button type="button" className="uiButton" disabled={Boolean(busy)}
              onClick={() => run({ type: "soloist-disable" }, "Disabling lossless…", "Lossless playback disabled.")}>Disable lossless</button>}
          </div>
        </form>
        {pairHint && <p className="settingsMuted" role="status">Open Spotify on the same network. In its device picker, select Ambra Soloist Pairing within five minutes.</p>}
        {(status.losslessEnabled || status.paired) && <SettingRow label="Soloist account"
          hint={status.accountMatches === false ? "Paired with a different Spotify account" : status.paired ? "Paired" : "Waiting to pair"}>
          <div className="settingsActions">
            <button type="button" className="uiButton" disabled={Boolean(busy)} onClick={() => setConfirm({
              title: "Reset Soloist pairing?", description: "Ambra will clear the saved pairing. You can pair Soloist again in Spotify.",
              confirm: "Reset pairing", run: () => run({ type: "soloist-reset" }, "Resetting pairing…", "Soloist pairing reset."),
            })}>Reset pairing</button>
            <button type="button" className="uiButton" disabled={Boolean(busy)} onClick={() => setConfirm({
              title: "Sign out of Soloist?", description: "This clears the Soloist session and disables lossless playback. Your Spotify account stays connected to Ambra.",
              confirm: "Sign out", run: () => run({ type: "soloist-sign-out" }, "Signing out of Soloist…", "Signed out of Soloist."),
            })}>Sign out of Soloist</button>
          </div>
        </SettingRow>}
        {windows && <SettingRow label="Windows audio driver" hint={status.capture.available ? "Audio capture is available" : status.capture.reason}>
          <button type="button" className="uiButton" disabled={Boolean(busy)} onClick={() => setConfirm({
            title: "Set up the Windows audio driver?",
            description: "Ambra uses the signed VB-CABLE driver for lossless Spotify capture. Setup configures the virtual cable for 44,100 Hz stereo and disables Listen monitoring. Windows may request administrator approval and a restart.",
            confirm: "Set up driver", run: () => void work("Configuring the Windows audio driver…", async () => {
              const response = await admin<{ message: string }>({ type: "soloist-driver" });
              setMessage(response.message);
            }),
          })}>Set up driver</button>
        </SettingRow>}
      </>}
    </ServerDisclosure>
    <ServerDisclosure title="Spotify Connect authorization">
      <form onSubmit={event => {
        event.preventDefault();
        void work("Finish Spotify authorization in your browser…", async () => {
          await admin({ type: "spotify-connect", clientId: clientId.trim() });
          setClientId("");
          setMessage("Spotify Connect authorization saved.");
        });
      }}>
        <SettingRow label="Spotify Developer client ID" hint={<>
          {spotifyConnected ? "Use the client ID for your Spotify Developer app." : "Sign in to Spotify to authorize your Developer app."}
          <br />
          <a className="settingsLink" href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer"
            onClick={openBrowserLink}>Open the Spotify Developer Dashboard</a>
        </>}>
          <input className="uiField serverSettingsField" aria-label="Spotify Developer client ID" value={clientId} spellCheck={false}
            disabled={Boolean(busy) || !spotifyConnected} onChange={event => setClientId(event.currentTarget.value)} />
        </SettingRow>
        <button type="submit" className="uiButton uiButtonPrimary serverSettingsFooter" disabled={Boolean(busy) || !spotifyConnected || !clientId.trim()}>Authorize Spotify Connect</button>
      </form>
    </ServerDisclosure>
    {busy && <p role="status" className="settingsMuted">{busy}</p>}
    {message && <p role="status" className="settingsMuted">{message}</p>}
    {error && <p role="alert" className="settingsError">{error}</p>}
    {confirm && active && <ServerActionDialog confirmation={confirm} onDismiss={() => setConfirm(null)} />}
  </section>;
}
