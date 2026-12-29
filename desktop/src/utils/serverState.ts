import { flushPersistentState, getPersistentItem, setPersistentItem } from "./persistentStorage";
import { subscribeLocalStorage } from "./storageEvents";
import { isFriend, serverBaseUrl, subscribeServerConnection } from "../api/serverConnection";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";


/**
 * State the server keeps for every device that uses it. Writes are per key: another
 * device's change to a different key never blocks this one, and this client follows
 * other devices' changes as they happen (`followServerState`).
 */
export const serverStateKeys = new Set([
  "ambra.playlists.v1",
  "ambra.queue.v1",
  "ambra.playback.v1",
  "ambra.listening-history.v1",
  "ambra.library-order.v1",
  "ambra.removed-library-tracks.v1",
  "ambra.playlist-order.v1",
  "ambra.ui-preferences.v1",
  "ambra.album-versions.v1",
  "ambra.lyrics-sync.v1",
  "ambra.lyrics-autosync.v2",
  "ambra.lyrics-autosync-samples.v1",
  "ambra.lyrics-autosync-noticed.v1",
  "ambra.dsp-presets.v1",
  "ambra.search-history.v1",
]);
// Settings and the playing position follow whoever changed them last. For a library or
// playlist, a change made elsewhere meanwhile is kept, and this device's is set aside.
const latestWins = new Set([
  "ambra.queue.v1",
  "ambra.playback.v1",
  "ambra.dsp-presets.v1",
  // Losing a search made on two devices at once costs less than a notice about it.
  "ambra.search-history.v1",
]);
// Seen on the other screens as they're made: lyric timing, so every device's lyrics move
// together, and settings, which other devices apply as they arrive.
const promptKeys = new Set(["ambra.lyrics-sync.v1", "ambra.ui-preferences.v1", "ambra.playlist-order.v1"]);
const PROMPT_SAVE_MS = 100;
const keyNames: Record<string, string> = {
  "ambra.playlists.v1": "Playlists",
  "ambra.listening-history.v1": "Listening history",
  "ambra.library-order.v1": "Library order",
  "ambra.playlist-order.v1": "Playlist order",
  "ambra.removed-library-tracks.v1": "The library",
};

type Snapshot = { revision: number; values: Record<string, string> };
type Changes = Record<string, string | null>;
type Patch = { revision: number; writeId: string; changes: Changes; bases: Record<string, number> };
type Status = { ready: boolean; pending: boolean; error: string | null; conflict: boolean };
const values = new Map<string, string>();
const pending = new Map<string, string | null>();
// The revision each pending key's edit started from. Other devices' changes heard meanwhile
// advance `revision`, but not what this device had seen of that key.
const pendingBase = new Map<string, number>();
const listeners = new Set<() => void>();
let revision = 0;
let status: Status = { ready: false, pending: false, error: null, conflict: false };
let timer: ReturnType<typeof setTimeout> | undefined;
let timerDue = 0;
let saving: Promise<void> | null = null;
let hydration: Promise<void> | null = null;
let attempt: Patch | null = null;
let discarding = false;
let switching = false;
// Says which of this device's changes gave way to another device's; shown for a while.
let setAsideNotice: string | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function publish(change: Partial<Status>) {
  status = { ...status, ...change, pending: pending.size > 0 };
  for (const listener of listeners) listener();
}

export const serverStateStatus = () => status;

const remoteListeners = new Set<(keys: Set<string>) => void>();
/** Hears which keys another device changed; this device's own writes aren't reported. */
export function subscribeRemoteChanges(listener: (keys: Set<string>) => void) {
  remoteListeners.add(listener);
  return () => { remoteListeners.delete(listener); };
}
export function subscribeServerState(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

class StateRequestError extends Error {
  constructor(message: string, readonly conflict = false, readonly body: Record<string, unknown> | null = null) { super(message); }
}

async function request(init?: RequestInit & { query?: string; timeoutMs?: number }) {
  const { query, timeoutMs, ...rest } = init ?? {};
  const response = await fetch(`${serverBaseUrl}/api/state${query ?? ""}`, {
    ...rest,
    cache: "no-store",
    signal: AbortSignal.any([stateSession.signal, AbortSignal.timeout(timeoutMs ?? 10_000)]),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new StateRequestError(body?.error ?? `Could not access server state (HTTP ${response.status}).`, response.status === 409, body);
  }
  return response;
}

function validRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

async function load(): Promise<Snapshot> {
  const saved = await (await request()).json() as Snapshot;
  if (!validRevision(saved.revision) || !saved.values || typeof saved.values !== "object" || Array.isArray(saved.values)
    || Object.values(saved.values).some(value => typeof value !== "string")) {
    throw new Error("Server returned invalid listening state.");
  }
  // A newer server may keep keys this version doesn't know; leave them to it.
  return { revision: saved.revision, values: Object.fromEntries(Object.entries(saved.values).filter(([key]) => serverStateKeys.has(key))) };
}

/**
 * How the server's own change to a key is made from the value this app has, sent in place of
 * the whole value (server/src/user_state.rs `KeyPatch`). `null` when it can't be made here.
 */
export function patchedValue(key: string, current: string | undefined, patch: unknown): string | null {
  try {
    // A play: its entry goes first in the history, in place of any entry for the same song.
    const entry = (patch as { play?: { track?: { globalId?: unknown } } } | null)?.play;
    if (key !== "ambra.listening-history.v1" || !entry || typeof entry.track?.globalId !== "string" || current === undefined) return null;
    const history = JSON.parse(current) as { version?: unknown; entries?: { track?: { globalId?: unknown } }[] };
    if (history.version !== 1 || !Array.isArray(history.entries)) return null;
    const id = entry.track.globalId;
    return JSON.stringify({ ...history, entries: [entry, ...history.entries.filter(other => other?.track?.globalId !== id)] });
  } catch { return null; }
}

/**
 * Takes other devices' changes, except to keys this device is about to overwrite anyway.
 * False when a patch couldn't be applied: nothing was taken, and the values are asked for.
 */
function applyChanges(changes: unknown, atRevision: unknown, patches?: unknown) {
  if (!changes || typeof changes !== "object" || !validRevision(atRevision)) return true;
  const whole = { ...(changes as Changes) };
  if (patches && typeof patches === "object") {
    for (const [key, patch] of Object.entries(patches as Record<string, unknown>)) {
      if (!serverStateKeys.has(key) || pending.has(key) || (attempt && key in attempt.changes)) continue;
      const value = patchedValue(key, values.get(key), patch);
      if (value === null) return false;
      whole[key] = value;
    }
  }
  const changed = new Set<string>();
  for (const [key, value] of Object.entries(whole)) {
    if (!serverStateKeys.has(key) || pending.has(key) || (attempt && key in attempt.changes)) continue;
    if (value !== null && typeof value !== "string") continue;
    if ((values.get(key) ?? null) === value) continue;
    if (value === null) values.delete(key);
    else values.set(key, value);
    changed.add(key);
  }
  revision = Math.max(revision, atRevision);
  if (changed.size) {
    publish({});
    for (const listener of remoteListeners) listener(changed);
  }
  return true;
}

// Shared state is loaded only after optional connection succeeds. Only lyric timing and the
// settings phones read go up from this device (shareLyricTiming).
export function hydrateServerState(): Promise<void> {
  // A friend's device shares nothing with the server it listens to.
  if (isFriend()) return Promise.resolve();
  const session = stateSession.signal;
  hydration ??= (async () => {
    const saved = await load();
    session.throwIfAborted();
    values.clear();
    for (const [key, value] of Object.entries(saved.values)) values.set(key, value);
    revision = saved.revision;
    publish({ ready: true, error: null, conflict: false });
    shareLyricTiming();
    if (pending.size > 0) scheduleSave(0);
    followServerState();
  })().catch(error => {
    if (session.aborted) throw error;
    hydration = null;
    publish({ error: `Could not load listening state. ${String(error)}` });
    throw error;
  });
  return hydration;
}

let stateSession = new AbortController();
subscribeServerConnection(resetServerState);

// Lyric timing lives in this device's storage and is shared through the server, so phones time
// each song as this app does (mobile/src/lyricSync.ts). Each value is a record per song.
const sharedSongKeys = ["ambra.lyrics-sync.v1", "ambra.lyrics-autosync.v2", "ambra.lyrics-autosync-samples.v1"];
// Phones read the lyric offset and auto-sync setting from here; settings only go out, so another
// device never replaces this one's.
const sharedSettingsKey = "ambra.ui-preferences.v1";

function shareLocal(key: string) {
  const value = getPersistentItem(key);
  if (value === null || !status.ready || status.conflict || switching) return;
  try { setServerItem(key, value); } catch { /* Shared again with the next change or connection. */ }
}

function songRecord(text: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/** Joins this device's lyric timing with what other devices shared; this device's wins per song. */
function shareLyricTiming() {
  for (const key of sharedSongKeys) {
    const local = getPersistentItem(key);
    const shared = getServerItem(key);
    if (local === null && shared === null) continue;
    const merged = JSON.stringify({ ...songRecord(shared), ...songRecord(local) });
    if (merged !== local) setPersistentItem(key, merged);
    shareLocal(key);
  }
  shareLocal(sharedSettingsKey);
}

subscribeLocalStorage(key => { if (sharedSongKeys.includes(key) || key === sharedSettingsKey) shareLocal(key); });
// Another device's edit was made on top of what this one shared, so it is taken whole.
subscribeRemoteChanges(keys => {
  for (const key of sharedSongKeys) {
    const value = getServerItem(key);
    if (keys.has(key) && value !== null) setPersistentItem(key, value);
  }
});

/** End this server's polling and revisions before exposing another server's state. */
export function resetServerState() {
  stateSession.abort();
  stateSession = new AbortController();
  clearTimeout(timer); timer = undefined;
  clearTimeout(noticeTimer); setAsideNotice = null;
  values.clear(); pending.clear(); pendingBase.clear();
  revision = 0; attempt = null; saving = null; hydration = null;
  publish({ ready: false, error: null, conflict: false });
}

let following: AbortSignal | null = null;
/** Hears other devices' changes as they're saved, for as long as the app is open. */
function followServerState() {
  const session = stateSession.signal;
  if (following === session) return;
  following = session;
  void (async () => {
    while (!session.aborted && !discarding && !status.conflict) {
      try {
        // The queue changes with every song and reaches this app with the session (api/core.ts),
        // patched rather than whole; newer servers leave it out of this channel when asked.
        // A play changes one entry of a history of every song ever played: newer servers
        // send that entry (`patches`) rather than the history.
        const since = revision;
        const response = await request({ query: `?since=${since}&wait=25&without=ambra.queue.v1&patches=1`, timeoutMs: 35_000 });
        const news = await response.json() as { revision?: unknown; changes?: unknown; patches?: unknown };
        if (session.aborted) break;
        // An older server answers with the whole state at once and can't be followed.
        if (news.changes === undefined) break;
        if (!applyChanges(news.changes, news.revision, news.patches)) {
          // A patch for a value this app doesn't hold as the server had it: take the values whole.
          const whole = await (await request({ query: `?since=${since}&without=ambra.queue.v1` })).json() as { revision?: unknown; changes?: unknown };
          if (session.aborted) break;
          applyChanges(whole.changes, whole.revision);
        }
      } catch (error) {
        if (session.aborted) break;
        if (error instanceof StateRequestError && error.conflict) {
          publish({ error: "The server's listening state was replaced. Reload to continue.", conflict: true });
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
    if (following === session) following = null;
  })();
}

export function getServerItem(key: string) {
  return status.ready ? values.get(key) ?? null : null;
}

export function reloadServerState() {
  if (pending.size || saving) {
    publish({ error: "Save pending changes before reloading server state." });
    return;
  }
  resetServerState();
  void hydrateServerState().catch(() => {});
}

function scheduleSave(delay = 750) {
  if (status.conflict) return;
  // A sooner save replaces a later one; the later one would only send the same keys.
  if (timer !== undefined) {
    if (performance.now() + delay >= timerDue) return;
    clearTimeout(timer);
  }
  timerDue = performance.now() + delay;
  timer = setTimeout(() => {
    timer = undefined;
    void flushServerState().catch(() => { /* Status exposes failures to the UI. */ });
  }, delay);
}

/** Flush the old destination and block edits until the new connection is visible. */
export async function withServerStateTransition(change: () => Promise<void>) {
  if (switching) throw new Error("Server connection is changing. Try again.");
  switching = true;
  try {
    await flushServerState();
    await change();
  } finally { switching = false; }
}

export function setServerItem(key: string, value: string | null) {
  if (switching) throw new Error("Server connection is changing. Try again.");
  if (!status.ready) throw new Error("Connect to the server before editing shared data.");
  if (!serverStateKeys.has(key)) throw new Error("Unsupported server state key.");
  if (status.conflict) throw new Error(status.error ?? "Reload server state before editing.");
  if ((values.get(key) ?? null) === value) return;
  if (value === null) values.delete(key);
  else values.set(key, value);
  if (!pendingBase.has(key)) pendingBase.set(key, revision);
  pending.set(key, value);
  publish({});
  scheduleSave(promptKeys.has(key) ? PROMPT_SAVE_MS : undefined);
}

/**
 * Another device changed some of the keys this one was saving. The latest change wins for
 * settings and playback; for a library or playlist, the other device's version is kept.
 */
function resolveConflict(patch: Patch, body: Record<string, unknown> | null) {
  const keys = Array.isArray(body?.keys) ? body.keys.filter((key): key is string => typeof key === "string") : [];
  if (!keys.length || !validRevision(body?.revision)) return false;
  attempt = null;
  const setAside: string[] = [];
  for (const key of keys) {
    // This device has now seen the other change and overwrites it on purpose.
    if (latestWins.has(key)) { pendingBase.set(key, body!.revision as number); continue; }
    if (pending.get(key) === patch.changes[key]) { pending.delete(key); pendingBase.delete(key); }
    setAside.push(keyNames[key] ?? key);
  }
  applyChanges(body.changes, body.revision);
  if (setAside.length) {
    setAsideNotice = `${setAside.join(" and ")} changed on another device at the same time, so your latest change there wasn't saved.`;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      if (status.error === setAsideNotice) publish({ error: null });
      setAsideNotice = null;
    }, 10_000);
  }
  publish({ error: setAsideNotice });
  return true;
}

/** Serialize writes; keep changed keys pending until the server acknowledges them. */
export function flushServerState(keepalive = false): Promise<void> {
  clearTimeout(timer);
  timer = undefined;
  if (saving) return saving.then(() => flushServerState(keepalive));
  if (status.conflict) return Promise.reject(new Error(status.error ?? "Server state conflict."));
  if (!status.ready || pending.size === 0) return Promise.resolve();
  attempt ??= {
    revision, writeId: crypto.randomUUID(), changes: Object.fromEntries(pending),
    bases: Object.fromEntries([...pending.keys()].map(key => [key, pendingBase.get(key) ?? revision])),
  };
  const patch = attempt;
  const session = stateSession.signal;
  saving = (async () => {
    const response = await request({
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch), keepalive,
    });
    const result = await response.json() as { revision: number; changes?: unknown };
    session.throwIfAborted();
    if (!validRevision(result.revision) || result.revision < patch.revision) throw new Error("Server returned an invalid revision.");
    attempt = null;
    for (const [key, value] of Object.entries(patch.changes)) {
      if (pending.get(key) === value) { pending.delete(key); pendingBase.delete(key); }
      // Edited again while saving: what's left builds on this write.
      else if (pending.has(key)) pendingBase.set(key, result.revision);
    }
    applyChanges(result.changes ?? {}, result.revision);
    publish({ error: setAsideNotice });
  })().catch(error => {
    if (session.aborted) throw error;
    if (error instanceof StateRequestError && error.conflict && resolveConflict(patch, error.body)) {
      // Retry at once with what's left, now on top of the other device's changes.
      return;
    }
    const replaced = error instanceof StateRequestError && error.conflict;
    const disconnected = error instanceof TypeError
      || (error instanceof DOMException && error.name === "TimeoutError");
    publish({
      error: disconnected ? null : replaced ? error.message
        : "Listening state has not saved. Keep Ambra open; reconnect to the server to retry.",
      conflict: replaced,
    });
    if (!replaced) scheduleSave(5000);
    throw error;
  }).finally(() => {
    if (session.aborted) return;
    saving = null;
    if (pending.size > 0 && !status.conflict) scheduleSave();
  });
  return saving.then(() => {
    session.throwIfAborted();
    if (pending.size > 0) return flushServerState(keepalive);
  });
}

export function installServerStateLifecycle() {
  const saveLatest = () => window.dispatchEvent(new Event("ambra:save-session"));
  const flush = () => {
    if (discarding) return;
    saveLatest();
    void flushServerState(true).catch(() => {});
  };
  const beforeUnload = (event: BeforeUnloadEvent) => {
    flush();
    if (!isTauri() && !discarding && pending.size > 0) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", beforeUnload);
  const visibility = () => {
    if (document.visibilityState !== "hidden") return;
    saveLatest();
    void flushServerState().catch(() => {});
  };
  document.addEventListener("visibilitychange", visibility);
  const online = () => { void flushServerState().catch(() => {}); };
  window.addEventListener("online", online);

  let disposed = false;
  let closing = false;
  let saveFailed = false;
  let unlisten: (() => void) | undefined;
  void (async () => {
    if (!isTauri() || disposed) return;
    const appWindow = getCurrentWindow();
    const stop = await appWindow.onCloseRequested(async event => {
      event.preventDefault();
      // Closing again while the save is stuck, or after it failed, closes regardless: a save
      // that can't finish must never trap the window. The keepalive write still goes out.
      if (closing || saveFailed) {
        void flushServerState(true).catch(() => {});
        await appWindow.destroy();
        return;
      }
      closing = true;
      saveLatest();
      try {
        await flushPersistentState();
        await flushServerState();
        await appWindow.destroy();
      } catch {
        // Leave the window open with the save error visible; the next close request closes it.
        saveFailed = true;
      } finally { closing = false; }
    });
    if (disposed) stop();
    else unlisten = stop;
  })().catch(error => publish({ error: `Could not protect unsaved state on close. ${String(error)}` }));

  return () => {
    disposed = true;
    unlisten?.();
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("beforeunload", beforeUnload);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("online", online);
  };
}
