import { forSharing, rebased, request, serverAddress } from "./client";

/**
 * The state the server keeps for every device (`server/src/user_state.rs`): playlists, the
 * library's order and removals, listening history. Desktop writes the same keys
 * (`desktop/src/utils/serverState.ts`); this phone reads a snapshot and edits one key at a time.
 */

type Snapshot = { revision: number; values: Record<string, string> };

let cached: Snapshot | null = null;
let loading: Promise<Snapshot> | null = null;
let generation = 0;
let rebasedValues = new WeakMap<Snapshot["values"], { address: string; values: Map<string, string> }>();

function assertCurrent(requestGeneration: number, signal?: AbortSignal) {
  if (requestGeneration !== generation || signal?.aborted) {
    throw Object.assign(new Error("The shared state request was superseded."), { name: "AbortError" });
  }
}

function withChanges(base: Snapshot, revision: number, changes: Record<string, string | null> = {}): Snapshot {
  const entries = Object.entries(changes);
  if (!entries.length) return revision === base.revision ? base : { revision, values: base.values };
  const values = { ...base.values };
  for (const [key, value] of entries) {
    if (value === null) delete values[key];
    else values[key] = value;
  }
  return { revision, values };
}

/** The latest state; `fresh` asks the server again instead of reusing the last answer. */
export async function readState(signal?: AbortSignal, fresh = false): Promise<Snapshot> {
  if (cached && !fresh) return cached;
  if (!signal && loading) return loading;
  const base = cached;
  const requestGeneration = generation;
  const pending = request<Snapshot>("/api/state", { signal, timeoutMs: 60_000 }).then(snapshot => {
    assertCurrent(requestGeneration, signal);
    // A slower full read must not undo a newer delta or write receipt.
    if (cached !== base && cached && cached.revision >= snapshot.revision) return cached;
    cached = snapshot;
    return snapshot;
  }).finally(() => { if (loading === pending) loading = null; });
  if (!signal) loading = pending;
  return pending;
}

/** Brings the snapshot up to date with only what changed since it was read. */
export async function refreshState(signal?: AbortSignal): Promise<Snapshot> {
  const base = cached;
  if (!base) return readState(signal);
  const requestGeneration = generation;
  try {
    const result = await request<{ revision: number; changes?: Record<string, string | null> }>(`/api/state?since=${base.revision}&without=ambra.queue.v1`, { signal, timeoutMs: 30_000 });
    assertCurrent(requestGeneration, signal);
    if (cached && cached.revision < base.revision) return cached; // A full read already loaded the replacement.
    if (cached && cached.revision >= result.revision) return cached;
    cached = withChanges(cached ?? base, result.revision, result.changes);
    return cached;
  } catch (error) {
    // The server's state was replaced: read all of it again.
    if ((error as { status?: number }).status !== 409) throw error;
    assertCurrent(requestGeneration, signal);
    return readState(signal, true);
  }
}

/** A key's value with server URLs moved onto this phone's bridge, or null. */
export function stateValue(snapshot: Snapshot, key: string): string | null {
  const value = snapshot.values[key];
  if (value === undefined) return null;
  const address = serverAddress();
  let known = rebasedValues.get(snapshot.values);
  if (!known || known.address !== address) {
    known = { address, values: new Map() };
    rebasedValues.set(snapshot.values, known);
  }
  const saved = known.values.get(key);
  if (saved !== undefined) return saved;
  const moved = rebased(value);
  known.values.set(key, moved);
  return moved;
}

export function forgetState() {
  generation++;
  cached = null;
  loading = null;
  rebasedValues = new WeakMap();
}

function writeId() {
  return Array.from({ length: 4 }, () => Math.floor(Math.random() * 2 ** 32).toString(16).padStart(8, "0")).join("");
}

/**
 * Changes one key from its latest value. When another device changed it meanwhile, the
 * change is made again on top of theirs, so neither device's edit is lost.
 */
export async function editState(key: string, change: (current: string | null) => string | null): Promise<void> {
  const requestGeneration = generation;
  let snapshot = await readState(undefined, true);
  for (let attempt = 0; attempt < 4; attempt++) {
    assertCurrent(requestGeneration);
    const next = change(stateValue(snapshot, key));
    const value = next === null ? null : forSharing(next);
    if ((snapshot.values[key] ?? null) === value) return;
    try {
      const result = await request<{ revision: number; changes?: Record<string, string | null> }>("/api/state", {
        method: "POST",
        body: JSON.stringify({ revision: snapshot.revision, writeId: writeId(), changes: { [key]: value } }),
        timeoutMs: 30_000,
      });
      assertCurrent(requestGeneration);
      if (!cached || cached.revision <= result.revision) {
        cached = withChanges(cached ?? snapshot, result.revision, { ...result.changes, [key]: value });
      }
      return;
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error;
      assertCurrent(requestGeneration);
      snapshot = await readState(undefined, true);
    }
  }
  throw new Error("This changed on another device at the same time. Please try again.");
}
