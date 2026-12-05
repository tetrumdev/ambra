import { useEffect, useState } from "react";
import { spotifyPlaybackStatus, type SoloistStatus } from "../api/spotifyPlayback";
import { Help } from "./settings/SettingsControls";

export function SpotifyPlaybackSettings({ active, connected }: { active: boolean; connected: boolean }) {
  const [status, setStatus] = useState<SoloistStatus | null>(null);
  useEffect(() => {
    if (!active || !connected) return;
    let disposed = false;
    const refresh = () => void spotifyPlaybackStatus().then(value => { if (!disposed) setStatus(value); }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { disposed = true; clearInterval(timer); };
  }, [active, connected]);
  return <section className="settingsGroup" aria-label="Spotify playback">
    <h2 className="uiSectionLabel">Spotify playback<Help topic="Spotify playback">Run <code>ambra spotify soloist setup</code> on the server to install and pair Soloist.</Help></h2>
    {connected && status && <p role="status">Preferred: {status.preferredQuality ?? status.requestedQuality}. Current renderer: {status.effectiveRenderer ?? "idle"}. {status.state.replace(/_/g, " ")}.</p>}
  </section>;
}
