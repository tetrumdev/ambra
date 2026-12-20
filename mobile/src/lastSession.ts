import * as FileSystem from "expo-file-system/legacy";
import { AppState } from "react-native";
import { rememberedView, sessionView, sessionViewAge, setRememberedView, subscribe, type SessionView } from "./client";

/** What the session last showed, kept across launches so the app opens on the song it left. */
const file = () => FileSystem.documentDirectory ? `${FileSystem.documentDirectory}last-session.json` : null;

/** Shows the session saved at the last launch, paused and on no output, until the server's arrives. */
export async function restoreLastSession() {
  const path = file();
  if (!path) return;
  try {
    const saved = JSON.parse(await FileSystem.readAsStringAsync(path)) as SessionView;
    if (!saved?.queue?.current) return;
    setRememberedView({ ...saved, playing: false, buffering: false, error: null, output: null, outputs: [], outputOnline: false, spotifyConnect: undefined });
  } catch {
    // None saved yet, or unreadable: the app opens as before.
  }
}

/** Saves what the session shows a moment after it changes, and as the app leaves the screen (for the position). */
export function keepLastSession() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    const current = sessionView();
    const path = file();
    if (!path || !current?.queue.current || current === rememberedView()) return;
    const { queue } = current;
    // shortcut: keeps 200 upcoming and 50 played songs, so the file stays small; save the rest if longer queues must survive a cold offline start.
    const upcoming = queue.upcoming.slice(0, 200);
    const history = (queue.history ?? []).slice(-50);
    const ids = new Set([queue.current, ...upcoming, ...history].map(item => item!.globalTrackId));
    const saved: SessionView = {
      ...current,
      positionSeconds: current.positionSeconds + (current.playing ? sessionViewAge() : 0),
      queue: { ...queue, upcoming, history, tracks: queue.tracks?.filter(track => ids.has(track.globalId)) },
    };
    void FileSystem.writeAsStringAsync(path, JSON.stringify(saved)).catch(() => {});
  };
  const stop = subscribe(() => { clearTimeout(timer); timer = setTimeout(save, 3000); });
  const state = AppState.addEventListener("change", next => { if (next !== "active") save(); });
  return () => { clearTimeout(timer); stop(); state.remove(); };
}
