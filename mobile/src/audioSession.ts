import { setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";

let changes: Promise<unknown> = Promise.resolve();
/** The change last answered by the phone: asking for the same again only delays the song. */
let applied: boolean | null = null;

/** iOS has left a change unanswered for minutes; playback mustn't wait on it. */
const CHANGE_LIMIT_MS = 3000;

/**
 * Serialize audio-session changes when the phone gains or releases playback. `playing` also starts
 * the session, before the player: activated by a play already under way, iOS can leave it silent.
 */
export function configureAudioSession(local: boolean, playing = false): Promise<void> {
  const change = changes.catch(() => {}).then(() => {
    if (applied === local && !playing) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = (async () => {
      if (applied !== local) {
        applied = null;
        await setAudioModeAsync({
          playsInSilentMode: true,
          shouldPlayInBackground: true,
          interruptionMode: local ? "doNotMix" : "mixWithOthers",
          allowsRecording: false,
        });
        applied = local;
      }
      // Refused during a call, for one: the player's own play says so.
      if (playing) await setIsAudioActiveAsync(true).catch(() => {});
    })();
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, CHANGE_LIMIT_MS); });
    return Promise.race([answered, late]).finally(() => clearTimeout(timer));
  });
  changes = change;
  return change;
}
