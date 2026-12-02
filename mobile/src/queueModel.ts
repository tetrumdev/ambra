import type { MobilePlaylist, QueueItem, QueueSnapshot, Track } from "./client";

/**
 * desktop/src/utils/playlistPackages.ts `normalizePackages`: keeps only songs still in the playlist,
 * drops packages left with fewer than two, and gathers each package where its first song sits.
 */
export function normalizePackages(trackIds: string[], packages: string[][] = []): { trackIds: string[]; packages: string[][] } {
  const present = new Set(trackIds);
  const claimed = new Set<string>();
  const members = packages.map(pack => {
    const owned = new Set(pack.filter(id => present.has(id) && !claimed.has(id)));
    for (const id of owned) claimed.add(id);
    return owned;
  });
  const ordered = members.map(owned => trackIds.filter(id => owned.has(id))).filter(pack => pack.length >= 2);
  const owner = new Map(ordered.flatMap((pack, index) => pack.map(id => [id, index] as const)));
  const placed = new Set<number>();
  const gathered: string[] = [];
  for (const id of trackIds) {
    const index = owner.get(id);
    if (index === undefined) gathered.push(id);
    else if (!placed.has(index)) {
      placed.add(index);
      gathered.push(...ordered[index]);
    }
  }
  return { trackIds: gathered, packages: ordered };
}

export function playlistEntries(playlist: MobilePlaylist, tracks: Track[]): QueueItem[] {
  const packages = new Map(playlist.packages?.flatMap(pack => pack.map(id => [id, `${playlist.id}:${pack[0]}`] as const)));
  return tracks.map((track, index) => ({
    globalTrackId: track.globalId,
    source: { kind: "playlist", id: playlist.id, entryId: index + 1 },
    shufflePackageId: packages.get(track.globalId) ?? null,
  }));
}

/** Bound songs remain together, in playlist order, just as on desktop. */
export function shuffledEntries(entries: QueueItem[], random = Math.random): QueueItem[] {
  const units: QueueItem[][] = [];
  const packages = new Map<string, QueueItem[]>();
  for (const entry of entries) {
    const id = entry.shufflePackageId;
    const group = id ? packages.get(id) : undefined;
    if (group) group.push(entry);
    else {
      const unit = [entry];
      units.push(unit);
      if (id) packages.set(id, unit);
    }
  }
  for (let index = units.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [units[index], units[swap]] = [units[swap], units[index]];
  }
  return units.flat();
}

function archive(queue: QueueSnapshot) {
  return [...(queue.history ?? []), ...(queue.current ? [{
    ...queue.current,
    historyId: `phone-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    playedAt: new Date().toISOString(),
  }] : [])].slice(-100);
}

export function queueTracks(queue: QueueSnapshot, tracks: Track[]): Track[] {
  return [...new Map([...(queue.tracks ?? []), ...tracks].map(track => [track.globalId, track])).values()];
}

export function playEntries(queue: QueueSnapshot, entries: QueueItem[], tracks: Track[]): QueueSnapshot {
  if (!entries.length) return queue;
  return { version: 1, history: archive(queue), current: entries[0], upcoming: entries.slice(1), tracks: queueTracks(queue, tracks) };
}

export function enqueueEntries(queue: QueueSnapshot, entries: QueueItem[], tracks: Track[], next = false): QueueSnapshot {
  if (!entries.length) return queue;
  if (!queue.current) return playEntries(queue, entries, tracks);
  return { ...queue, version: 1, history: queue.history ?? [], upcoming: next ? [...entries, ...queue.upcoming] : [...queue.upcoming, ...entries], tracks: queueTracks(queue, tracks) };
}

/** Positions are only safe against the revision the person actually saw (duplicates are valid). */
export function editUpcoming(queue: QueueSnapshot, revision: number, expected: number, index: number, action: "play" | "next" | "remove"): QueueSnapshot {
  if (revision !== expected) throw new Error("The queue changed on another device. Please try again.");
  const entry = queue.upcoming[index];
  if (!entry) throw new Error("This song is no longer in the queue.");
  if (action === "remove") return { ...queue, upcoming: queue.upcoming.filter((_, at) => at !== index) };
  if (action === "next") return { ...queue, upcoming: [entry, ...queue.upcoming.filter((_, at) => at !== index)] };
  return { ...queue, history: archive(queue), current: entry, upcoming: queue.upcoming.slice(index + 1) };
}

/**
 * Takes out the `occurrence`th upcoming copy of a song. Named by the song rather than its place, so
 * removals made in quick succession, or while the queue moves on, each take out the one meant;
 * one already gone is no change.
 */
export function removeUpcoming(queue: QueueSnapshot, globalTrackId: string, occurrence: number): QueueSnapshot {
  let seen = -1;
  const at = queue.upcoming.findIndex(entry => entry.globalTrackId === globalTrackId && ++seen === occurrence);
  return at < 0 ? queue : { ...queue, upcoming: queue.upcoming.filter((_, index) => index !== at) };
}

type Played = NonNullable<QueueSnapshot["history"]>[number];
const asItem = ({ globalTrackId, source, shufflePackageId }: Played): QueueItem => ({ globalTrackId, source, shufflePackageId });

/** desktop's replayQueueHistory: the played song plays again, and what followed it comes up next. */
export function replayHistory(queue: QueueSnapshot, historyId: string): QueueSnapshot {
  const history = queue.history ?? [];
  const index = history.findIndex(entry => entry.historyId === historyId);
  if (index < 0) throw new Error("This song is no longer in the history.");
  return {
    ...queue,
    history: history.slice(0, index),
    current: asItem(history[index]),
    upcoming: [...history.slice(index + 1).map(asItem), ...(queue.current ? [queue.current] : []), ...queue.upcoming],
  };
}

export function removeHistory(queue: QueueSnapshot, historyId: string): QueueSnapshot {
  return { ...queue, history: (queue.history ?? []).filter(entry => entry.historyId !== historyId) };
}

const entryKey = (item: QueueItem) => `${item.source?.kind ?? ""}:${item.source?.id ?? ""}:${item.source?.entryId ?? ""}:${item.globalTrackId}`;

/**
 * How the queue reached its current song, as on desktop (useQueueStep): 1 moving ahead through
 * it, -1 going back, 0 when it was replaced (something else played, a shuffle).
 */
export function queueStep(before: QueueSnapshot | null | undefined, after: QueueSnapshot | null | undefined): -1 | 0 | 1 {
  const current = after?.current;
  if (!before || !current) return 0;
  const key = entryKey(current);
  const was = before.upcoming.map(entryKey);
  const now = after.upcoming.map(entryKey);
  const ahead = was.indexOf(key);
  // Ahead: what was queued after it is still next, though more may have been added after.
  if (ahead >= 0 && was.slice(ahead + 1).every((item, index) => now[index] === item)) return 1;
  // Back: it was played before, and what was queued still comes last.
  if ((before.history ?? []).some(item => entryKey(item) === key) && was.every((item, index) => now[now.length - was.length + index] === item)) return -1;
  return 0;
}
