import { coreCommand, type CoreView } from "../api/core";
import { announceShortcut } from "./shortcuts";
import { outputOnThisComputer } from "./playbackTarget";
import type { AudioSettings } from "./audioSettings";

/** What to tell a friend who presses play while the music is paused; undefined when it just plays. */
export function waitingForHost(view: Pick<CoreView, "listeningAlong"> | null | undefined) {
  const along = view?.listeningAlong;
  return along && !along.hostPlaying ? `${along.host} is paused. It plays here once they press play.` : undefined;
}

const report = (error: unknown) => announceShortcut(error instanceof Error ? error.message : String(error));

/** On a friend's device: plays the host's music here too, on the output picked here. */
export function listenAlong(settings: AudioSettings | undefined) {
  return coreCommand("play", {}, outputOnThisComputer(settings) ?? undefined).catch(report);
}

/** On a friend's device: stops here only; the host's music plays on. */
export const stopListening = () => coreCommand("pause").catch(report);

/** On a friend's device: whether the host may start music here without asking. */
export const allowHost = (always: boolean) => coreCommand("allowHost", { always }).catch(report);
