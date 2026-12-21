import type { Output } from "./client";
import { PHONE_DEVICE_ID } from "./phonePlayback";

/** `undefined` means the bridge is still trying. `null` clears a previous failure. */
export function serverConnectionNotice(status: { state: string; error?: string }, connected: boolean, noNetwork: boolean) {
  if (connected) return null;
  // A native bridge starts in Offline with no error, before it tries its first path.
  const attemptFailed = status.state === "Failed" || (status.state === "Offline" && !!status.error);
  if (!attemptFailed && !status.state.startsWith("Connected")) return undefined;
  return noNetwork ? "No network" : status.error ?? (attemptFailed ? "Couldn't connect to the server" : "The server isn't answering");
}

/** A phone's own endpoint registration can lag behind its local audio becoming available. */
export function playbackNotice(message: string | null | undefined, output: Output | null | undefined, phoneId: string | undefined) {
  if (!message || !output) return message;
  // Until the local ID loads, hold matching phone-output notices. The ID distinguishes other phones.
  if (phoneId ? output.endpointId !== phoneId : output.deviceId !== PHONE_DEVICE_ID) return message;

  const outputName = /^(?:waiting for (.+) to reconnect|(?:audio output |output )?(.+?) (?:is offline|(?:is )?not connected))[.!]?$/i.exec(message);
  const name = (outputName?.[1] ?? outputName?.[2])?.toLowerCase();
  return name === output.endpointName.toLowerCase() || name === output.deviceName.toLowerCase() ? null : message;
}
