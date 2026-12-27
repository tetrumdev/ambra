import { invoke, isTauri } from "@tauri-apps/api/core";
import { audioDir, join } from "@tauri-apps/api/path";
import { useEffect, useState } from "react";
import { SettingRow } from "./SettingsControls";

type Props = {
  onRescanLocalMusic: () => Promise<number>;
};

export function LocalSettings({ onRescanLocalMusic }: Props) {
  const [busy, setBusy] = useState<"folder" | "scan" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const available = isTauri();
  const [folder, setFolder] = useState("Music/Ambra");
  useEffect(() => {
    if (available) void audioDir().then(music => join(music, "Ambra")).then(setFolder).catch(() => {});
  }, [available]);

  async function openImportFolder() {
    setBusy("folder");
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
    setBusy("scan");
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
        <SettingRow label="Music folder" hint={folder} help="Files in Music/Ambra stay on this device and play without a server.">
          <button type="button" className="uiButton" onClick={() => void openImportFolder()} disabled={!available || busy !== null}>
            Open folder
          </button>
        </SettingRow>
        <SettingRow label="Scan music" hint={<span role="status">{busy === "scan" ? "Scanning…" : message ?? "Scanned each time Ambra opens"}</span>} help="Indexes new or changed files in the music folder.">
          <button type="button" className="uiButton" onClick={() => void rescan()} disabled={!available || busy !== null}>
            {busy === "scan" ? "Scanning…" : "Scan now"}
          </button>
        </SettingRow>
        {!available && <p className="settingsMuted">Local imports are available in the desktop app.</p>}
        {error && <p className="settingsError" role="alert">{error}</p>}
      </div>
    </>
  );
}
