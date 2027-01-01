import type {
  QueueHistoryEntry,
  QueueId,
  QueueItem,
  Track,
} from "../types/music";

/** Queue IDs are positions. Include the source identity so a play or edit invalidates stale rows. */
export type QueueState = {
  history: QueueHistoryEntry[];
  current: QueueItem | null;
  upcoming: QueueItem[];
  shuffleActive?: boolean;
};

export type QueueTransition = {
  state: QueueState;
  item: QueueItem | undefined;
};

export type QueueRemovalTransition = QueueTransition & {
  currentRemoved: boolean;
};

export function refreshQueueTracks(
  state: QueueState,
  availableTracks: Track[],
): QueueState {
  const tracksById = new Map(
    availableTracks.map((track) => [track.globalId, track]),
  );
  const refresh = <Entry extends QueueItem>(entry: Entry): Entry => {
    const track = tracksById.get(entry.track.globalId);
    return track && track !== entry.track ? { ...entry, track } : entry;
  };
  const history = state.history.map(refresh);
  const current = state.current ? refresh(state.current) : null;
  const upcoming = state.upcoming.map(refresh);
  const changed =
    current !== state.current ||
    history.some((entry, index) => entry !== state.history[index]) ||
    upcoming.some((entry, index) => entry !== state.upcoming[index]);

  return changed ? { ...state, history, current, upcoming } : state;
}

export function removeQueueEntries(
  state: QueueState,
  queueIds: ReadonlySet<QueueId>,
): QueueRemovalTransition {
  if (queueIds.size === 0 || state.current === null) {
    return { state, item: state.current ?? undefined, currentRemoved: false };
  }

  const currentRemoved = queueIds.has(1);
  const upcoming = state.upcoming.filter(
    (_, index) => !queueIds.has(index + 2),
  );
  if (!currentRemoved) {
    return {
      state: { ...state, upcoming },
      item: state.current,
      currentRemoved: false,
    };
  }

  const current = upcoming[0] ?? null;
  return {
    state: {
      ...(current ? state : { history: state.history }),
      current,
      upcoming: upcoming.slice(1),
    },
    item: current ?? undefined,
    currentRemoved: true,
  };
}

const sameItem = (a: QueueItem, b: QueueItem) => a.track.globalId === b.track.globalId
  && a.source.kind === b.source.kind && a.source.id === b.source.id && a.source.entryId === b.source.entryId;

/** Takes songs just queued back out, from the end they were added at. Any already playing or played stay. */
export function withdrawQueued(state: QueueState, added: readonly QueueItem[], next: boolean): QueueState {
  const upcoming = [...state.upcoming];
  for (const item of added) {
    const same = (entry: QueueItem) => sameItem(entry, item);
    const index = next ? upcoming.findIndex(same) : upcoming.map(same).lastIndexOf(true);
    if (index >= 0) upcoming.splice(index, 1);
  }
  return upcoming.length === state.upcoming.length ? state : { ...state, upcoming };
}

/** A removed entry, and how many came after it: unlike its position, that holds as the queue plays on. */
export type RemovedEntry = { item: QueueItem; after: number };

/** Puts removed entries, in queue order, back where they were; `current` also makes the first the current one again. */
export function restoreRemoved(state: QueueState, removed: readonly RemovedEntry[], current: boolean): QueueState {
  const upcoming = [...(current && state.current ? [state.current] : []), ...state.upcoming];
  for (const { item, after } of [...removed].reverse()) upcoming.splice(Math.max(0, upcoming.length - after), 0, item);
  return current ? { ...state, current: upcoming[0] ?? null, upcoming: upcoming.slice(1) } : { ...state, upcoming };
}

export function advanceQueue(
  state: QueueState,
  archive: (item: QueueItem) => QueueHistoryEntry,
): QueueTransition {
  const nextItem = state.upcoming[0];
  if (!state.current || !nextItem) return { state, item: undefined };

  return {
    state: {
      ...state,
      history: [...state.history, archive(state.current)],
      current: nextItem,
      upcoming: state.upcoming.slice(1),
    },
    item: nextItem,
  };
}

export function completeQueueTrack(
  state: QueueState,
  archive: (item: QueueItem) => QueueHistoryEntry,
): QueueTransition {
  const advanced = advanceQueue(state, archive);
  if (advanced.item || !state.current) return advanced;

  return {
    state: {
      history: [...state.history, archive(state.current)],
      current: null,
      upcoming: [],
    },
    item: undefined,
  };
}

export function rewindQueue(state: QueueState): QueueTransition {
  const previousEntry = state.history[state.history.length - 1];
  if (!previousEntry) return { state, item: undefined };

  const previousItem = asItem(previousEntry);

  return {
    state: {
      ...state,
      history: state.history.slice(0, -1),
      current: previousItem,
      upcoming: state.current
        ? [state.current, ...state.upcoming]
        : state.upcoming,
    },
    item: previousItem,
  };
}

export function replayQueueHistory(state: QueueState, historyId: string): QueueTransition {
  const index = state.history.findIndex(entry => entry.historyId === historyId);
  const entry = state.history[index];
  if (!entry) return { state, item: undefined };
  const item = asItem(entry);
  return {
    state: {
      ...state,
      history: state.history.slice(0, index),
      current: item,
      upcoming: [
        ...state.history.slice(index + 1).map(asItem),
        ...(state.current ? [state.current] : []),
        ...state.upcoming,
      ],
    },
    item,
  };
}

const asItem = ({ historyId, playedAt, ...item }: QueueHistoryEntry): QueueItem => item;

/** A played entry by its history ID, an upcoming one by its queue position, or a song new to the queue. */
export type QueueEntryRef = { historyId: string } | { queueId: QueueId } | { item: QueueItem };

/**
 * Lays out history and upcoming anew around the current track. Entries may cross over:
 * an upcoming one moved behind the current track joins the history, and a played one
 * moved ahead of it is queued again. New songs can only be laid out as upcoming.
 */
export function reorderQueue(
  state: QueueState,
  historyRefs: readonly QueueEntryRef[],
  upcomingRefs: readonly QueueEntryRef[],
  archive: (item: QueueItem) => QueueHistoryEntry,
): QueueState {
  const refs = [...historyRefs, ...upcomingRefs.filter(ref => !("item" in ref))];
  const keys = refs.map(ref => "historyId" in ref ? `h:${ref.historyId}` : "queueId" in ref ? `q:${ref.queueId}` : "");
  if (refs.length !== state.history.length + state.upcoming.length || new Set(keys).size !== keys.length) return state;
  const played = new Map(state.history.map(entry => [entry.historyId, entry]));
  const resolve = (ref: QueueEntryRef) => "historyId" in ref ? played.get(ref.historyId) : "queueId" in ref ? state.upcoming[ref.queueId - 2] : undefined;
  if (refs.some(ref => !resolve(ref))) return state;
  const history = historyRefs.map(ref => "historyId" in ref ? played.get(ref.historyId)! : archive(resolve(ref)!));
  const upcoming = upcomingRefs.map(ref => "item" in ref ? ref.item : "queueId" in ref ? resolve(ref)! : asItem(played.get(ref.historyId)!));
  if (
    history.length === state.history.length
    && history.every((entry, index) => entry === state.history[index])
    && upcoming.length === state.upcoming.length
    && upcoming.every((entry, index) => entry === state.upcoming[index])
  ) return state;
  return { ...state, history, upcoming };
}

/** The queue before and after a reorder, for taking it back. */
export type QueueReorder = { before: QueueState; after: QueueState };

/**
 * Takes a reorder back, also once the queue has played on or gained songs at its end: songs played
 * since stay played. After any other change the old order no longer fits, so the queue stays as it is.
 */
export function undoReorder(state: QueueState, { before, after }: QueueReorder): QueueState {
  const idOf = (item: QueueItem | null) => item?.track.globalId;
  const laidOut = after.upcoming.map(idOf);
  let started = 0;
  while (!laidOut.slice(started).every((id, index) => id === idOf(state.upcoming[index] ?? null))) started += 1;
  if (idOf(state.current) !== (started ? laidOut[started - 1] : idOf(after.current))) return state;
  const played = laidOut.slice(0, started);
  const unplayed = (item: QueueItem) => {
    const at = played.indexOf(idOf(item));
    if (at >= 0) played.splice(at, 1);
    return at < 0;
  };
  return {
    ...state,
    upcoming: [...before.upcoming.filter(unplayed), ...state.upcoming.slice(laidOut.length - started)],
    history: [...before.history.filter(unplayed), ...state.history.slice(Math.max(0, state.history.length - started))],
  };
}

export function removeQueueHistory(state: QueueState, historyIds: ReadonlySet<string>): QueueState {
  const history = state.history.filter(entry => !historyIds.has(entry.historyId));
  return history.length === state.history.length ? state : { ...state, history };
}

export function jumpQueue(
  state: QueueState,
  upcomingIndex: number,
  archive: (item: QueueItem) => QueueHistoryEntry,
): QueueTransition {
  const item = state.upcoming[upcomingIndex];
  if (!state.current || !item || upcomingIndex < 0) {
    return { state, item: undefined };
  }

  const skipped = [state.current, ...state.upcoming.slice(0, upcomingIndex)];
  return {
    state: {
      ...state,
      history: [...state.history, ...skipped.map(archive)],
      current: item,
      upcoming: state.upcoming.slice(upcomingIndex + 1),
    },
    item,
  };
}
