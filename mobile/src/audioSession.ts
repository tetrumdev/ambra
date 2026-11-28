import { setAudioModeAsync } from "expo-audio";
import { diag } from "./diagnostics";

let changes: Promise<unknown> = Promise.resolve();

/** iOS has left a change unanswered for minutes; playback mustn't wait on it. */
const CHANGE_LIMIT_MS = 3000;

/** Serialize audio-session changes when the phone gains or releases playback. */
export function configureAudioSession(local: boolean): Promise<void> {
  const applied = changes.catch(() => {}).then(() => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const change = setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: local ? "doNotMix" : "mixWithOthers",
      allowsRecording: false,
    }).then(() => diag("audio_session.set", { local, tookMs: Date.now() - started }));
    const late = new Promise<void>(resolve => { timer = setTimeout(() => { diag("audio_session.late", { local }); resolve(); }, CHANGE_LIMIT_MS); });
    return Promise.race([change, late]).finally(() => clearTimeout(timer));
  });
  changes = applied;
  return applied;
}
