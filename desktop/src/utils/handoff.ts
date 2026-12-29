/**
 * Where the music goes as the listener moves between devices, the same on desktop and phone.
 *
 * Opening an app never moves anything. Play starts on the device it is pressed on, unless that
 * device was the one just controlling another output: then it's a remote, and play resumes there.
 * While music plays, moving it is offered (`handoffOffer`), never done unasked.
 */
type Output = { endpointId: string; deviceId: string; endpointName: string; deviceName: string };
export type HandoffView = {
  playing: boolean;
  output: Output | null;
  outputs?: Output[];
  outputOnline: boolean;
  spotifyConnect?: unknown;
  /** The device that controlled playback last, for a while after. Missing from older servers. */
  steeredBy?: string | null;
  /** Friends' devices among the outputs. The music plays there too, but it's never theirs. */
  friends?: string[];
  /** A device that just came online. Missing from older servers. */
  arrival?: { output: Output; atMs: number; friend?: boolean };
};

const outputsOf = (view: HandoffView) => (view.outputs ?? (view.output ? [view.output] : []))
  .filter(output => !view.friends?.includes(output.endpointId));

/** Whether play pressed on `device` starts there rather than on the output the session has now. */
export function playMovesHere(view: HandoffView | null | undefined, device: string | undefined): boolean {
  if (!view || !device || view.playing || view.spotifyConnect) return false;
  const outputs = outputsOf(view);
  if (outputs.some(output => output.endpointId === device)) return false;
  return outputs.length === 0 || !view.outputOnline || view.steeredBy !== device;
}

export type HandoffOffer<T extends Output = Output> = {
  /** `here`: music plays elsewhere and could move to this device. `there`: it plays here and could move to one that came online. */
  kind: "here" | "there";
  /** The other device. */
  name: string;
  /** What the offer is about, so each is made once. */
  key: string;
  /** Where the music plays now. */
  playing: T[];
  /** The other device is a friend's: the music can play there too, but not move there. */
  friend?: boolean;
};

/** One device isn't offered again sooner than this. */
export const OFFER_AGAIN_MS = 10 * 60_000;
/** Long enough to notice, read and reach. */
export const OFFER_SHOWN_MS = 10_000;

/** What to offer the listener at `device` now, if anything. `opened`: they just opened this app or came back to it. */
export function handoffOffer(view: HandoffView | null | undefined, device: string | undefined, opened: boolean): HandoffOffer | null {
  if (!view?.playing || !device || view.spotifyConnect) return null;
  const playing = outputsOf(view);
  if (!playing.length) return null;
  if (playing.some(output => output.endpointId === device)) {
    const arrived = view.arrival?.output;
    if (!arrived || arrived.endpointId === device || playing.some(output => output.endpointId === arrived.endpointId)) return null;
    return { kind: "there", name: arrived.endpointName, key: `there:${arrived.endpointId}`, playing, ...(view.arrival?.friend ? { friend: true } : {}) };
  }
  if (!opened || !view.outputOnline) return null;
  return { kind: "here", name: playing[0].endpointName, key: `here:${playing[0].endpointId}`, playing };
}

/** Whether an offer already shown still holds: the music plays where it did. */
export function offerStands(offer: HandoffOffer, view: HandoffView | null | undefined) {
  return !!view?.playing && !view.spotifyConnect
    && outputsOf(view).map(output => output.endpointId).join() === offer.playing.map(output => output.endpointId).join();
}
