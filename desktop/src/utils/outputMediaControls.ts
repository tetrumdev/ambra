type Output = { endpointId: string } | null | undefined;

export function ownsPlaybackOutput(output: Output, clientId: string | undefined) {
  return !!clientId && output?.endpointId === clientId;
}

/** Headsets and OS media controls belong to every endpoint producing the audio, not only the one leading a synced group. */
export function playsOnOutputs(outputs: readonly Output[], clientId: string | undefined) {
  return outputs.some(output => ownsPlaybackOutput(output, clientId));
}

export function createOutputMediaControlHandler(
  clientId: string | undefined,
  currentOutputs: () => readonly Output[],
  command: (action: string) => Promise<unknown>,
) {
  return (action: string) => {
    // Read ownership on delivery: an event queued before an output switch must not
    // pause or restart playback on the device that just took over.
    if (!playsOnOutputs(currentOutputs(), clientId)) return;
    if (!["play", "pause", "toggle", "next", "previous"].includes(action)) return;
    void command(action).catch(() => {});
  };
}
