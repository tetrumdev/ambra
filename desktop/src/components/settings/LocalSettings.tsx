import { invoke, isTauri } from "@tauri-apps/api/core";
import { useState } from "react";
import { SettingRow } from "./SettingsControls";

type Props = {
  onRescanLocalMusic: () => Promise<number>;
};

export function LocalSettings({ onRescanLocalMusic }: Props) {
  const [busy, setBusy] = useState<"local" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const available = isTauri();

  async function openImportFolder() {
    setBusy("local");
    setError(null);
    setMessage(null);
    try {
      await invoke("open_local_music_directory");
      setMessage("Add audio files to the Ambra folder, then choose Scan now.");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  }

  async function rescan() {
    setBusy("local");
    setError(null);
    setMessage(null);
    try {
      const count = await onRescanLocalMusic();
      setMessage(`Local library updated — ${count} ${count === 1 ? "track" : "tracks"} found.`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">Local</h1></header>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Local music</h2>
        <SettingRow label="Music folder" help="Files in Music/Ambra stay on this device and play without a server.">
          <button type="button" className="uiButton" onClick={() => void openImportFolder()} disabled={!available || busy === "local"}>
            Open folder
          </button>
        </SettingRow>
        <SettingRow label="Scan music" help="Indexes new or changed files in the music folder.">
          <button type="button" className="uiButton" onClick={() => void rescan()} disabled={!available || busy === "local"}>
            {busy === "local" ? "Working…" : "Scan now"}
          </button>
        </SettingRow>
        {!available && <p className="settingsMuted">Local imports are available in the desktop app.</p>}
        {message && <p className="settingsMuted" role="status">{message}</p>}
        {error && <p className="settingsError" role="alert">{error}</p>}
      </div>
    </>
  );
}
