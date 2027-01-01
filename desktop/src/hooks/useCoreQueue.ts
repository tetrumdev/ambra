import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { GlobalTrackId, QueueContext, QueueItem, QueueId, Track } from "../types/music";
import { coreChangeQueue, coreCommand, coreQueue, coreView, subscribeCore } from "../api/core";
import { contextEntriesFrom, shuffledContextEntries } from "../utils/queueModel";
import { changeQueueShuffle } from "../utils/queueShuffle";
import {
  advanceQueue,
  jumpQueue,
  removeQueueEntries,
  removeQueueHistory,
  reorderQueue,
  replayQueueHistory,
  rewindQueue,
  type QueueEntryRef,
  type QueueState,
  type QueueTransition,
} from "../utils/queueNavigation";
import type { QueueController } from "./useQueue";

let historySequence = 0;
function historyEntry(item: QueueItem) {
  historySequence += 1;
  return { ...item, historyId: `${Date.now()}-${historySequence}`, playedAt: new Date().toISOString() };
}

function replaceActiveQueue(state: QueueState, entries: QueueItem[]): QueueState {
  return {
    history: state.current ? [...state.history, historyEntry(state.current)] : state.history,
    current: entries[0] ?? null,
    upcoming: entries.slice(1),
  };
}


/**
 * The server's queue, which every device shares. Changes are shown at once and confirmed by
 * the server; moving through it (next, previous, a song ending) is the server's to do.
 */
export function useCoreQueue(availableTracks: Track[]): QueueController {
  const raw = useSyncExternalStore(subscribeCore, coreView);
  const tracksRef = useRef(availableTracks);
  tracksRef.current = availableTracks;
  const confirmed = useMemo(() => coreQueue(availableTracks), [raw?.queue, availableTracks]);
  // A change shown before the server confirms it; dropped once the server's queue moves past it.
  const [optimistic, setOptimistic] = useState<{ state: QueueState; after: number } | null>(null);
  // Requests from this device not yet answered. While any is out, a view the server sent for an
  // earlier one (a skip among several) must not replace what this device already shows.
  const unanswered = useRef(0);
  const state = optimistic && (unanswered.current > 0 || confirmed.revision <= optimistic.after) ? optimistic.state : confirmed;
  const stateRef = useRef(state);
  stateRef.current = state;
  // The revision `stateRef` was built on. The server's next view can already be in the store
  // before this renders; a move made on the older state must not outlast that view.
  const shownRevision = useRef(confirmed.revision);
  shownRevision.current = confirmed.revision;

  // The last answer is in: the server's queue now includes every request, so it is shown.
  const settle = useCallback(() => {
    unanswered.current -= 1;
    if (unanswered.current === 0) setOptimistic(null);
  }, []);

  const change = useCallback((transform: (state: QueueState) => QueueState, playTrackId?: string) => {
    const next = transform(stateRef.current);
    if (next === stateRef.current) return next;
    stateRef.current = next;
    setOptimistic({ state: next, after: coreQueue(tracksRef.current).revision });
    unanswered.current += 1;
    void coreChangeQueue(() => tracksRef.current, transform, playTrackId)
      .catch(error => console.warn("Could not change the queue:", error))
      .finally(settle);
    return next;
  }, [settle]);

  const playFromContext = useCallback((context: QueueContext, startTrackId: GlobalTrackId) => {
    const entries = contextEntriesFrom(context, startTrackId);
    if (!entries.length) return undefined;
    change(state => replaceActiveQueue(state, entries));
    return entries[0];
  }, [change]);
  const playStandalone = useCallback((entry: QueueItem) => { change(state => replaceActiveQueue(state, [entry])); }, [change]);
  const replaceCurrent = useCallback((entry: QueueItem) => {
    change(state => ({ ...state, ...replaceActiveQueue(state, [entry, ...state.upcoming]) }));
  }, [change]);
  const addToQueue = useCallback((entry: QueueItem) => {
    change(state => state.current ? { ...state, upcoming: [...state.upcoming, entry] } : { ...state, current: entry });
  }, [change]);
  const playNext = useCallback((entry: QueueItem) => {
    change(state => state.current ? { ...state, upcoming: [entry, ...state.upcoming] } : { ...state, current: entry });
  }, [change]);
  /** Several songs, in order, straight after the current one (a whole album's Play Next). */
  const playNextAll = useCallback((entries: QueueItem[]) => {
    if (!entries.length) return;
    change(state => state.current
      ? { ...state, upcoming: [...entries, ...state.upcoming] }
      : { ...state, current: entries[0], upcoming: [...entries.slice(1), ...state.upcoming] });
  }, [change]);
  // Shuffled once here, so every retry and every device gets the same order.
  const shuffleContext = useCallback((context: QueueContext) => {
    const shuffled = shuffledContextEntries(context.entries);
    if (!shuffled.length) return undefined;
    change(state => replaceActiveQueue(state, shuffled));
    return shuffled[0];
  }, [change]);
  /** Several songs, in order, at the end of the queue, as one change. */
  const addAllToQueue = useCallback((entries: QueueItem[]) => {
    if (!entries.length) return;
    change(state => state.current === null
      ? { ...state, current: entries[0], upcoming: [...entries.slice(1), ...state.upcoming] }
      : { ...state, upcoming: [...state.upcoming, ...entries] });
  }, [change]);

  const toggleShuffle = useCallback((reshuffle: boolean) => {
    change(changeQueueShuffle(reshuffle || !stateRef.current.shuffleActive, reshuffle));
  }, [change]);

  // Moving through the queue happens on the server, which knows where playback is; the song it
  // moves to is shown at once, until the server's queue confirms it.
  const move = useCallback((transition: QueueTransition, command: "next" | "previous" | null) => {
    const moved = transition.item ? transition.state : null;
    if (moved) {
      stateRef.current = moved;
      setOptimistic({ state: moved, after: shownRevision.current });
    }
    // With nothing to ask, the server's own move replaces this one once it hears of it.
    if (command !== null) {
      unanswered.current += 1;
      void coreCommand(command).catch(() => {}).finally(settle);
    }
    return transition.item;
  }, [settle]);
  const next = useCallback((tellServer = true) => move(advanceQueue(stateRef.current, historyEntry), tellServer ? "next" : null), [move]);
  const previous = useCallback(() => move(rewindQueue(stateRef.current), "previous"), [move]);
  const completeCurrent = useCallback(() => next(), [next]);

  const jumpTo = useCallback((queueId: number) => {
    const item = stateRef.current.upcoming[queueId - 2];
    if (item) change(state => jumpQueue(state, queueId - 2, historyEntry).state);
    return item;
  }, [change]);
  const replayHistory = useCallback((historyId: string) => {
    const item = stateRef.current.history.find(entry => entry.historyId === historyId);
    if (item) change(state => replayQueueHistory(state, historyId).state);
    return item;
  }, [change]);
  const reorderEntries = useCallback((history: QueueEntryRef[], upcoming: QueueEntryRef[]) => {
    const before = stateRef.current;
    const after = change(state => reorderQueue(state, history, upcoming, historyEntry));
    return after === before ? null : { before, after };
  }, [change]);
  const removeHistoryEntries = useCallback((historyIds: string[]) => {
    change(state => removeQueueHistory(state, new Set(historyIds)));
  }, [change]);
  const removeEntries = useCallback((queueIds: QueueId[]) => {
    const transition = removeQueueEntries(stateRef.current, new Set(queueIds));
    change(state => removeQueueEntries(state, new Set(queueIds)).state);
    return { currentRemoved: transition.currentRemoved, item: transition.item };
  }, [change]);
  const peekNext = useCallback(() => stateRef.current.upcoming[0], []);

  const entries = useMemo(
    () => state.current === null ? [] : [state.current, ...state.upcoming].map((entry, index) => ({ ...entry, queueId: index + 1 })),
    [state.current, state.upcoming],
  );
  const upcomingEntries = useMemo(() => entries.slice(1), [entries]);
  return {
    historyEntries: state.history,
    entries,
    currentEntry: entries[0],
    upcomingEntries,
    isRestored: true,
    shuffleActive: Boolean(state.current && state.shuffleActive),
    toggleShuffle,
    playFromContext, playStandalone, replaceCurrent, addToQueue, playNext, playNextAll, shuffleContext, addAllToQueue,
    next, completeCurrent, previous, jumpTo, replayHistory, reorderEntries, removeHistoryEntries, removeEntries, peekNext,
    change: useCallback(transform => { const before = stateRef.current; return change(transform) !== before; }, [change]),
  };
}
