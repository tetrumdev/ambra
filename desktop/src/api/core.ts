import { readJsonLines } from "../utils/jsonLines";
import { forStorage, fromStorage, serverBaseUrl, serverConnectionSignal, subscribeServerConnection } from "./serverConnection";
import type { QueueState } from "../utils/queueNavigation";
import { parseQueueSnapshot, queueSnapshot, resolveQueueSnapshot, type PersistedQueue } from "../utils/queueStorage";
import { localMusicTrack } from "./localMusic";
import { getServerItem } from "../utils/serverState";
import type { AudioQuality, Track } from "../types/music";
import { resetServerClock, serverNow, syncServerClock } from "./serverClock";
import { invokeOn } from "../utils/playbackTarget";
import { serverAudioSource, isDeviceTrack } from "../utils/nativeAudioSource";
import { onWindowResume } from "../utils/windowResume";
import { applyQueuePatch, queuePatchApplies, type QueuePatch } from "../utils/queuePatch";

/**
 * The server's core decides what plays for every device (server/src/session.rs). This is
 * how an app follows it and asks it for things: it never plays anything itself.
 *
 * Requests go out strictly in order, so "queue these songs" always lands before "play the
 * first one". A queue change says which queue revision it was made on; if another device
 * changed the queue meanwhile, the change is made again on the newer queue.
 */
export type CoreOutput = { endpointId: string; deviceId: string; endpointName: string; deviceName: string };
export type ListeningAlong = {
  host: string;
  hostPlaying: boolean;
  /** This device plays with them, or will once they press play. */
  listening: boolean;
  /** They'd like their music to play here. */
  asked: boolean;
  /** They may start it here without asking. */
  always: boolean;
};
export type CoreView = {
  instanceId: string;
  revision: number;
  playing: boolean;
  positionSeconds: number;
  /** When `positionSeconds` was true, on the server's clock. Missing from older servers. */
  serverTimeMs?: number;
  /** What the output was told to play, as the server sent it. Missing from older servers. */
  loadedSource?: string;
  duration: number;
  buffering: boolean;
  error: string | null;
  audioQuality: AudioQuality | null;
  output: CoreOutput | null;
  outputOnline: boolean;
  /** Missing on servers that don't support repeating Ambra's current track. */
  repeatTrack?: boolean;
  spotifyConnect?: {
    deviceId: string | null;
    deviceName: string | null;
    volumePercent: number | null;
    disallowed: string[];
  };
  /**
   * Every output playing, in step with one another: `output`, which leads, then the rest.
   * Missing from servers older than synced playback.
   */
  outputs?: CoreOutput[];
  /** The device that controlled playback last, for a while after (`utils/handoff.ts`). Missing from older servers. */
  steeredBy?: string | null;
  /** A device that just came online and plays for no session. Missing from older servers. */
  arrival?: { output: CoreOutput; atMs: number; friend?: boolean };
  /** The friends' devices among `outputs`. Missing from older servers. */
  friends?: string[];
  /** On a friend's device: whose music it is, and whether this device plays it too. */
  listeningAlong?: ListeningAlong;
  /** The session whose settings apply while following this one. Missing from older servers. */
  settingsProfile?: string;
  queueRevision: number;
  queue: PersistedQueue & { revision?: number };
};
/**
 * A view as it arrives: the queue is left out when this app already has that revision, can
 * make it from `queuePatch`, or (on the stream) is to ask for it.
 */
type ArrivingView = Omit<CoreView, "queue"> & { queue?: CoreView["queue"]; queuePatch?: QueuePatch };

const QUEUE_KEY = "ambra.queue.v1";
/** A server runs several sessions, each with its own queue and output; this app follows one. */
export type CoreSession = {
  id: string;
  name: string;
  playing: boolean;
  output: CoreOutput | null;
  outputs?: CoreOutput[];
  track: { title?: string; artist?: string; album?: string; cover?: string } | null;
  /** Named groups of outputs the session plays on together. Missing from older servers. */
  stages?: CoreStage[];
  /** The stage last chosen; none means General. Missing from older servers. */
  activeStage?: string;
  /** The session whose settings this one shares. */
  settingsFrom?: string;
};
export type CoreStage = {
  id: string;
  name: string;
  outputs: CoreOutput[];
  /** Each output's level on this stage, by `endpointId:deviceId`. */
  volumes?: Record<string, number>;
  /** The loudness songs are normalized to on this stage's computers. */
  targetLufs?: number;
};

/** Every output a session plays on, the leading one first. */
export function coreOutputs(session: { output: CoreOutput | null; outputs?: CoreOutput[] } | null | undefined): CoreOutput[] {
  if (!session) return [];
  return session.outputs ?? (session.output ? [session.output] : []);
}
export const MAIN_SESSION = "main";
const SESSION_KEY = "ambra.core-session";
let session = (() => { try { return localStorage.getItem(SESSION_KEY) || MAIN_SESSION; } catch { return MAIN_SESSION; } })();
let view: CoreView | null = null;
/** When `view` arrived, so its position can be carried forward while playing. */
let viewAt = performance.now();
const listeners = new Set<() => void>();
let chain: Promise<unknown> = Promise.resolve();
let following: AbortController | null = null;
subscribeServerConnection(() => {
  following?.abort(); following = null;
  view = null; unsentQueueChange = null; askingForQueue = null;
  for (const listener of listeners) listener();
});

export const coreView = () => view;
export const coreSession = () => session;
/** Whose settings apply here now; null until a view says (or from a server without profiles). */
export const coreSettingsProfile = () => view?.settingsProfile ?? null;

/** The first session's requests name none, as servers from before sessions expect. */
function inSession(path: string) {
  return session === MAIN_SESSION ? path : `${path}${path.includes("?") ? "&" : "?"}session=${encodeURIComponent(session)}`;
}

/** Follows another of the server's sessions from now on; this device remembers the choice. */
export function setCoreSession(id: string) {
  if (id === session) return;
  session = id;
  try {
    if (id === MAIN_SESSION) localStorage.removeItem(SESSION_KEY);
    else localStorage.setItem(SESSION_KEY, id);
  } catch { /* Storage unavailable: the choice lasts until the app closes. */ }
  const wasFollowing = following !== null;
  following?.abort(); following = null;
  view = null; unsentQueueChange = null; askingForQueue = null;
  for (const listener of listeners) listener();
  if (wasFollowing) followCore();
}

async function sessionsRequest<T>(path: string, body?: unknown): Promise<T> {
  const signal = serverConnectionSignal();
  const response = await fetch(`${serverBaseUrl}${path}`, body === undefined ? { cache: "no-store", signal } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const value = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok) throw new Error(value?.error ?? `The server answered ${response.status}`);
  return JSON.parse(fromStorage(JSON.stringify(value))) as T;
}

/** The server's sessions; none from a server too old to run more than one. */
export async function coreSessions(): Promise<CoreSession[]> {
  const response = await fetch(`${serverBaseUrl}/api/sessions`, { cache: "no-store", signal: serverConnectionSignal() });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`The server answered ${response.status}`);
  return JSON.parse(fromStorage(JSON.stringify(await response.json()))) as CoreSession[];
}

export const createCoreSession = (name: string) => sessionsRequest<CoreSession>("/api/sessions", { name });
export const renameCoreSession = (id: string, name: string) => sessionsRequest<CoreSession[]>(`/api/sessions/${encodeURIComponent(id)}/rename`, { name });
export const setCoreStages = (id: string, stages: CoreStage[], active?: string) => sessionsRequest<CoreSession[]>(`/api/sessions/${encodeURIComponent(id)}/stages`, { stages, active });
/** Shares `from`'s settings from now on, or goes back to the session's own (`null`). */
export const syncCoreSettings = (id: string, from: string | null) => sessionsRequest<CoreSession[]>(`/api/sessions/${encodeURIComponent(id)}/settings`, { from });
export async function removeCoreSession(id: string) {
  const left = await sessionsRequest<CoreSession[]>(`/api/sessions/${encodeURIComponent(id)}/delete`, {});
  if (id === session) setCoreSession(MAIN_SESSION);
  return left;
}

/** Prepare where the song will play, including when this app is only a remote. */
export async function warmCoreTrack(track: Track) {
  const source = serverAudioSource(track);
  await Promise.all(coreOutputs(view).map(output => invokeOn(output, "warm_native_audio", { source })));
}

/**
 * Seconds since `view`'s position was true: from when the server took it, where this app
 * knows the server's clock, so the trip here doesn't leave it behind; else from its arrival.
 */
export function coreViewAge() {
  const now = serverNow();
  const age = now !== null && view?.serverTimeMs !== undefined ? (now - view.serverTimeMs) / 1000 : null;
  // A clock estimate from before a sleep or a server restart can be far off; arrival is safe.
  const arrived = (performance.now() - viewAt) / 1000;
  return age !== null && age >= 0 && age <= arrived + 1 ? age : arrived;
}
export function subscribeCore(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function accept(next: ArrivingView, signal = serverConnectionSignal()) {
  if (signal.aborted) return;
  if (view && next.instanceId === view.instanceId && next.revision < view.revision) return;
  if (view && next.instanceId !== view.instanceId) resetServerClock();
  const { queue: arrived, queuePatch: patch, ...rest } = next;
  let queue: CoreView["queue"];
  if (arrived === undefined) {
    // Left out as already known; a restarted or different server's queue can't be assumed to match.
    const known = view && view.instanceId === next.instanceId ? view : null;
    if (known && known.queueRevision === next.queueRevision) queue = known.queue;
    else if (known && queuePatchApplies(patch, known.queueRevision, next.queueRevision)) queue = applyQueuePatch(known.queue, patch);
    else { askForQueue(signal); return; }
  } else {
    queue = JSON.parse(fromStorage(JSON.stringify(arrived))) as CoreView["queue"];
    if (queue.tracks) queue.tracks = queue.tracks.map(track => track.provider === "local" ? localMusicTrack(track) : track);
  }
  const parsed = JSON.parse(fromStorage(JSON.stringify(rest))) as Omit<CoreView, "queue">;
  viewAt = performance.now();
  // The stream sends the position up to four times a second. A view that differs only there
  // updates the current one in place: readers that sample the position (positionOf) see it,
  // but nothing rerenders, so the whole app doesn't repaint mid-animation several times a second.
  if (view && queue === view.queue && sameApartFromPosition(view, parsed)) {
    view.revision = parsed.revision;
    view.positionSeconds = parsed.positionSeconds;
    view.serverTimeMs = parsed.serverTimeMs;
    return;
  }
  view = { ...parsed, queue };
  for (const listener of listeners) listener();
}

/** The connection a whole view is being asked for on, so the views arriving meanwhile don't each ask again. */
let askingForQueue: AbortSignal | null = null;

/** Asks for the session with its whole queue: this app has none, or one it can't patch. */
function askForQueue(signal: AbortSignal) {
  if (askingForQueue === signal) return;
  askingForQueue = signal;
  void request<ArrivingView>("/api/session", undefined, signal)
    .then(next => accept(next, signal))
    .catch(() => {})
    // A failed request is made again by the next view to arrive.
    .finally(() => { if (askingForQueue === signal) askingForQueue = null; });
}

const POSITION_FIELDS = new Set(["revision", "positionSeconds", "serverTimeMs", "queue"]);
function sameApartFromPosition(current: CoreView, next: Omit<CoreView, "queue">) {
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  for (const key of keys) {
    if (POSITION_FIELDS.has(key)) continue;
    const left = (current as Record<string, unknown>)[key];
    const right = (next as Record<string, unknown>)[key];
    if (left !== right && JSON.stringify(left) !== JSON.stringify(right)) return false;
  }
  return true;
}

/**
 * Tells the server which queue this app has, so an unchanged one isn't sent again, and that
 * a step through it can come as a patch. Older servers ignore `patches` and send the queue.
 */
const knownQueue = () => view ? `queue=${view.queueRevision}&patches=1` : "patches=1";

async function request<T>(path: string, body?: unknown, signal = serverConnectionSignal()): Promise<T> {
  const asked = session;
  const response = await fetch(`${serverBaseUrl}${inSession(path)}`, body === undefined ? { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]) } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  const value = await response.json().catch(() => null) as (T & { error?: string }) | null;
  signal.throwIfAborted();
  // An answer about the session this app just left.
  if (asked !== session) throw new DOMException("The session changed", "AbortError");
  // The session was removed on another device: back to the first one.
  if (response.status === 404 && asked !== MAIN_SESSION) setCoreSession(MAIN_SESSION);
  if (!response.ok) throw Object.assign(new Error(value?.error ?? `The server answered ${response.status}`), { status: response.status, body: value });
  return value as T;
}

/** Keeps `view` current for as long as the app runs; a few seconds' wait also corrects the position. */
export function followCore() {
  following?.abort();
  const controller = new AbortController();
  following = controller;
  const signal = AbortSignal.any([controller.signal, serverConnectionSignal()]);
  const stopClock = syncServerClock(signal);
  let poll: AbortController | null = null;
  let retry: (() => void) | null = null;
  let refreshPending = false;
  // A poll or its timeout may have been suspended while hidden or asleep. Replace it
  // with an immediate snapshot, including the position even if the revision is unchanged.
  const refresh = () => {
    refreshPending = true;
    poll?.abort();
    retry?.();
  };
  const stopResume = onWindowResume(refresh);
  const cleanup = () => {
    poll?.abort(); retry?.(); stopClock();
    stopResume();
    window.removeEventListener("online", refresh);
    if (following === controller) following = null;
  };
  window.addEventListener("online", refresh);
  signal.addEventListener("abort", cleanup, { once: true });
  void (async () => {
    // Servers that stream the session send every change and position as it happens; older
    // ones are polled instead.
    let streams = true;
    while (!signal.aborted) {
      const immediate = refreshPending;
      refreshPending = false;
      const current = new AbortController();
      poll = current;
      const requestSignal = AbortSignal.any([signal, current.signal]);
      let failed = false;
      try {
        if (streams) {
          streams = await followStream(requestSignal, signal);
          if (streams && !requestSignal.aborted) failed = true;
        } else {
          const since = view && !immediate ? `?since=${view.revision}&wait=5&${knownQueue()}` : `?${knownQueue()}`;
          const next = await request<ArrivingView>(`/api/session${since}`, undefined, requestSignal);
          if (!requestSignal.aborted) accept(next, signal);
        }
      } catch {
        if (signal.aborted) break;
        failed = true;
      } finally {
        poll = null;
      }
      if (failed && !refreshPending && !signal.aborted) await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); retry = null; resolve(); };
        const timer = setTimeout(done, 2000);
        retry = done;
      });
    }
  })();
  // The session can change meanwhile, which follows it anew (setCoreSession).
  return () => following?.abort();
}

/** A stream that sends nothing for this long has stalled on the way and is opened again. */
const STREAM_SILENCE_MS = 15_000;

/**
 * Follows the session stream until it ends; false when this server has none. Every line is
 * a whole view: the first is the session as it is, the rest arrive as it changes.
 */
async function followStream(requestSignal: AbortSignal, signal: AbortSignal): Promise<boolean> {
  const silence = new AbortController();
  let timer = setTimeout(() => silence.abort(), STREAM_SILENCE_MS);
  const heard = () => { clearTimeout(timer); timer = setTimeout(() => silence.abort(), STREAM_SILENCE_MS); };
  try {
    const asked = session;
    const response = await fetch(`${serverBaseUrl}${inSession(`/api/session/stream?${knownQueue()}`)}`, {
      cache: "no-store", signal: AbortSignal.any([requestSignal, silence.signal]),
    });
    if (response.status === 404 && asked !== MAIN_SESSION) { setCoreSession(MAIN_SESSION); return true; }
    if (response.status === 404) return false;
    if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);
    await readJsonLines<ArrivingView>(response.body, view => {
      if (!requestSignal.aborted) accept(view, signal);
    }, heard);
    return true;
  } catch (error) {
    // Gone quiet: it is opened again, like one the server ended.
    if (silence.signal.aborted && !requestSignal.aborted) return true;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function inOrder<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = serverConnectionSignal();
  const run = () => { signal.throwIfAborted(); return work(signal); };
  const result = chain.then(run, run);
  chain = result.catch(() => {});
  return result;
}

// A queue change that hasn't gone out yet. "Play this song" right after it travels with it,
// so the server loads the song once, already playing.
let unsentQueueChange: { playTrackId?: string; moveTo?: CoreOutput; done: Promise<void> } | null = null;

const sendCommand = async (action: string, details: Record<string, unknown>, signal: AbortSignal) => accept(await request<ArrivingView>(`/api/session/command?${knownQueue()}`, { action, ...details }, signal), signal);

/** Plays, pauses, seeks, skips or picks the output, on the server; with `moveTo`, first moves the session there. */
export function coreCommand(action: string, details: Record<string, unknown> = {}, moveTo?: CoreOutput) {
  if (action === "playTrack" && unsentQueueChange && typeof details.trackId === "string") {
    unsentQueueChange.playTrackId = details.trackId;
    unsentQueueChange.moveTo = moveTo;
    return unsentQueueChange.done;
  }
  return inOrder(async signal => {
    if (moveTo) await sendCommand("output", { output: moveTo }, signal);
    await sendCommand(action, details, signal);
  });
}

/**
 * This computer played by itself while the server was away; back in reach, the server takes on
 * its queue, with this computer as the output, at its position and playing. Not when another
 * output is playing there: someone is listening, and the server's session stands. As mobile's
 * `handOverToServer`. True when the server took it on.
 */
/** What this computer plays by itself, for the server to take on (`coreHandOver`). */
export type LocalPlayback = { queue: QueueState; output: CoreOutput; positionSeconds: number };

export async function coreHandOver(local: QueueState, output: CoreOutput, playback: () => { positionSeconds: number; playing: boolean }) {
  const current = await request<CoreView>("/api/session");
  accept(current);
  if (current.playing && coreOutputs(current).some(other => other.endpointId !== output.endpointId)) return false;
  await coreChangeQueue(() => [], () => local);
  if (!coreOutputs(view).some(other => other.endpointId === output.endpointId)) await coreCommand("output", { output });
  // Read just before each is sent: the time to get here counts.
  await coreCommand("seek", { positionSeconds: playback().positionSeconds });
  await coreCommand(playback().playing ? "play" : "pause");
  return true;
}

/** The queue as the server has it, with this app's copies of its songs where it knows them. */
export function coreQueue(tracks: Track[]): QueueState & { revision: number } {
  // Only the first session's queue is also in the shared state.
  const snapshot = view?.queue ?? (session === MAIN_SESSION ? parseQueueSnapshot(getServerItem(QUEUE_KEY)) : null);
  const revision = (snapshot as { revision?: number } | null)?.revision ?? 0;
  return { ...(snapshot ? resolveQueueSnapshot(snapshot, tracks) : { history: [], current: null, upcoming: [] }), revision };
}

/**
 * Asks the server for the queue `change` makes of the current one, then optionally plays
 * `playTrackId`. Made again on the newer queue if another device got there first.
 */
export function coreChangeQueue(tracks: () => Track[], change: (state: QueueState) => QueueState, playTrackId?: string) {
  const job: { playTrackId?: string; moveTo?: CoreOutput; done: Promise<void> } = { playTrackId, done: Promise.resolve() };
  unsentQueueChange = job;
  job.done = inOrder(async signal => {
    if (unsentQueueChange === job) unsentQueueChange = null;
    // Before the song starts, so it's never heard on the output being left.
    if (job.moveTo) await sendCommand("output", { output: job.moveTo }, signal);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      signal.throwIfAborted();
      const current = coreQueue(tracks());
      const next = change(current);
      if ([...next.history, ...(next.current ? [next.current] : []), ...next.upcoming].some(item => isDeviceTrack(item.track))) {
        throw new Error("Private device files cannot enter the shared queue. Use local playback or explicitly import them into the server library.");
      }
      const queue = JSON.parse(forStorage(JSON.stringify(queueSnapshot(next.history, next.current, next.upcoming, next.shuffleActive))));
      try {
        accept(await request<CoreView>("/api/session/queue", { base: current.revision, queue, playTrackId: job.playTrackId }, signal), signal);
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        if ((error as { status?: number }).status !== 409) throw error;
        // Retry on the actual queue in the refusal, rather than waiting for a separate poll.
        const session = (error as { body?: { session?: CoreView } }).body?.session;
        if (session) accept(session, signal);
        else accept(await request<CoreView>("/api/session", undefined, signal), signal);
      }
    }
    throw new Error("The queue kept changing on another device; try again.");
  });
  return job.done;
}
