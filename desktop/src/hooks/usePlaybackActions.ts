import { resolveTrackPlayback, type SearchProvider } from "../api/server";
import type { EntityAction } from "../components/EntityView";
import type { GlobalTrackId, QueueContext, QueueItem, Track } from "../types/music";
import { isTrackAvailable } from "./useServiceAvailability";
import type { AudioPlayer } from "./useAudioPlayer";
import { queueEntryForTrack, type QueueController } from "./useQueue";
import type { useTrackSearch } from "./useTrackSearch";
import { searchQueueContext, shuffledContextEntries } from "../utils/queueModel";
import { restoreRemoved, undoReorder, withdrawQueued, type QueueEntryRef } from "../utils/queueNavigation";
import { announceShortcut, queuedNotice } from "../utils/shortcuts";
import { useStableCallback } from "./useStableCallback";

type PlaybackActionsOptions = {
  queue: QueueController;
  player: Pick<AudioPlayer, "playTrack" | "clear">;
  activeCollectionContext: () => QueueContext;
  search: ReturnType<typeof useTrackSearch>;
  searchQuery: string;
  searchProvider: SearchProvider;
  browseContextKey: string;
  rememberTracks: (tracks: Track[]) => void;
  /** Listening along with someone else's music: a song picked joins their queue instead of replacing it. */
  friend: boolean;
};

type QueueAction = "addToQueue" | "playNext";

export function usePlaybackActions({
  queue, player, activeCollectionContext, search, searchQuery, searchProvider, browseContextKey, rememberTracks, friend,
}: PlaybackActionsOptions) {
  // Songs added to an empty queue start playing at once, so there is nothing to take back quietly.
  const announceQueued = (entries: QueueItem[], next: boolean, started: boolean) =>
    announceShortcut(queuedNotice(entries.map(({ track }) => track), next), started ? undefined
      : () => queue.change(state => withdrawQueued(state, entries, next)));

  const playFromCollection = useStableCallback((trackId: GlobalTrackId) => {
    if (friend) return queueFromCollection(false, [trackId]);
    queue.playFromContext(activeCollectionContext(), trackId);
    player.playTrack(trackId);
  });

  const shuffleCollection = useStableCallback(() => {
    if (friend) return queueCollection(false, true);
    const first = queue.shuffleContext(activeCollectionContext());
    if (first) player.playTrack(first.track.globalId);
  });

  /** The whole page's songs after the current one or at the end, in order or shuffled; the song playing keeps playing. */
  const queueCollection = useStableCallback((next: boolean, shuffle: boolean) => {
    const { entries } = activeCollectionContext();
    const songs = shuffle ? shuffledContextEntries(entries) : entries;
    if (!songs.length) return;
    const start = queue.currentEntry === undefined;
    if (next) queue.playNextAll(songs);
    else queue.addAllToQueue(songs);
    announceQueued(songs, next, start);
    if (start) player.playTrack(songs[0].track.globalId);
  });

  const playStandaloneFromCollection = useStableCallback((trackId: GlobalTrackId) => {
    if (friend) return queueFromCollection(false, [trackId]);
    const entry = queueEntryForTrack(activeCollectionContext(), trackId);
    if (!entry) return;
    queue.playStandalone(entry);
    player.playTrack(trackId);
  });
  /** One or several of the page's songs, in the order given. */
  const queueFromCollection = (next: boolean, trackIds: GlobalTrackId[]) => {
    const context = activeCollectionContext();
    const entries = trackIds.flatMap(id => queueEntryForTrack(context, id) ?? []);
    if (!entries.length) return;
    const start = queue.currentEntry === undefined;
    if (next) queue.playNextAll(entries);
    else queue.addAllToQueue(entries);
    announceQueued(entries, next, start);
    if (start) player.playTrack(entries[0].track.globalId);
  };
  const addToQueueFromCollection = useStableCallback((ids: GlobalTrackId[]) => queueFromCollection(false, ids));
  const playNextFromCollection = useStableCallback((ids: GlobalTrackId[]) => queueFromCollection(true, ids));

  const searchContextKey = `search:${searchProvider}:${searchQuery.trim()}`;
  const resolvedSearchContext = async (trackId: GlobalTrackId) => {
    const track = await search.resolveTrack(trackId);
    return {
      context: searchQueueContext(
        search.results,
        searchContextKey,
        track,
      ),
      track,
    };
  };

  const selectedSearchTrack = (trackId: GlobalTrackId) =>
    search.candidates.find(track => track.globalId === trackId)
      ?? search.knownTracks.find(track => track.globalId === trackId);

  const visibleSearchContext = (trackId: GlobalTrackId) =>
    searchQueueContext(
      search.results,
      searchContextKey,
      selectedSearchTrack(trackId),
    );

  const startFromSearch = async (start: "playStandalone" | "replaceCurrent", trackId: GlobalTrackId) => {
    if (friend) return queueFromSearch("addToQueue", trackId);
    const { context, track } = await resolvedSearchContext(trackId);
    const entry = queueEntryForTrack(context, trackId);
    if (!entry) return;
    queue[start](entry);
    player.playTrack(trackId, track);
  };
  const playStandaloneFromSearch = useStableCallback((id: GlobalTrackId) => startFromSearch("playStandalone", id));
  /** Search results are no list to play through, so the song takes the current one's place and the queue stays. */
  const playFromSearch = useStableCallback((id: GlobalTrackId) => startFromSearch("replaceCurrent", id));

  const queueFromSearch = async (action: QueueAction, trackId: GlobalTrackId) => {
    if (queue.currentEntry) {
      const entry = queueEntryForTrack(visibleSearchContext(trackId), trackId);
      if (!entry) return;
      queue[action](entry);
      announceQueued([entry], action === "playNext", false);
      void search.resolveTrack(trackId);
      return;
    }
    const { context, track } = await resolvedSearchContext(trackId);
    const entry = queueEntryForTrack(context, trackId);
    if (!entry) return;
    queue[action](entry);
    announceQueued([entry], action === "playNext", true);
    player.playTrack(trackId, track);
  };
  const addToQueueFromSearch = useStableCallback((id: GlobalTrackId) => queueFromSearch("addToQueue", id));
  const playNextFromSearch = useStableCallback((id: GlobalTrackId) => queueFromSearch("playNext", id));

  const onEntityAction = useStableCallback(async (action: EntityAction, tracks: Track[], id?: string) => {
    if (id && !isTrackAvailable(id)) return;
    tracks = tracks.filter(track => isTrackAvailable(track));
    if (!tracks.length) return;
    const selected = tracks.find(track => track.globalId === id) ?? tracks[0];
    try {
      const track = await resolveTrackPlayback(selected, AbortSignal.timeout(8000));
      rememberTracks([track]);
      const context = searchQueueContext(tracks, browseContextKey, track);
      if (friend && action !== "next" && action !== "nextAll") {
        // A song picked from a list goes in alone; a whole album or playlist goes in whole.
        const picked = id ? queueEntryForTrack(context, track.globalId) : undefined;
        const entries = picked ? [picked] : action === "shuffle" ? shuffledContextEntries(context.entries) : context.entries;
        const start = !queue.currentEntry;
        queue.addAllToQueue(entries);
        announceQueued(entries, false, start);
        return;
      }
      if (action === "shuffle") {
        const first = queue.shuffleContext(context);
        if (first) player.playTrack(first.track.globalId, await resolveTrackPlayback(first.track, AbortSignal.timeout(8000)));
        return;
      }
      if (action === "play") { queue.playFromContext(context, track.globalId); player.playTrack(track.globalId, track); return; }
      const entry = queueEntryForTrack(context, track.globalId);
      if (!entry) return;
      if (action === "standalone") { queue.playStandalone(entry); player.playTrack(track.globalId, track); return; }
      const start = !queue.currentEntry;
      if (action === "next") queue.playNext(entry);
      else if (action === "nextAll") queue.playNextAll(context.entries);
      else queue.addAllToQueue(context.entries);
      announceQueued(action === "next" ? [entry] : context.entries, action !== "queue", start);
      if (start) player.playTrack(track.globalId, track);
    } catch (error) { console.warn("Could not play catalog tracks:", error); }
  });

  const jumpToQueueEntry = useStableCallback((queueId: number) => {
    const entry = queue.jumpTo(queueId);
    if (entry) player.playTrack(entry.track.globalId);
  });

  const replayQueueHistoryEntry = useStableCallback((historyId: string) => {
    const entry = queue.replayHistory(historyId);
    if (entry) player.playTrack(entry.track.globalId, entry.track);
  });

  const deleteQueueEntries = useStableCallback((queueIds: number[]) => {
    const total = queue.entries.length;
    const removed = queue.entries.filter(entry => queueIds.includes(entry.queueId))
      .map(({ queueId, ...item }) => ({ item, after: total - queueId }));
    const result = queue.removeEntries(queueIds);
    announceShortcut(`Removed ${queueIds.length === 1 ? "1 song" : `${queueIds.length} songs`} from the queue`, () => {
      queue.change(state => restoreRemoved(state, removed, result.currentRemoved));
      // Removing the current song moved playback off it; undoing brings it back, from its start.
      if (result.currentRemoved) player.playTrack(removed[0].item.track.globalId, removed[0].item.track);
    });
    if (!result.currentRemoved) return;
    if (result.item) player.playTrack(result.item.track.globalId);
    else player.clear();
  });

  const reorderQueueEntries = useStableCallback((history: QueueEntryRef[], upcoming: QueueEntryRef[]) => {
    const moved = queue.reorderEntries(history, upcoming);
    if (moved) announceShortcut(upcoming.some(ref => "item" in ref) ? "Added to the queue" : "Moved in the queue",
      () => queue.change(state => undoReorder(state, moved)));
  });

  return {
    onEntityAction, playFromCollection, shuffleCollection,
    playStandaloneFromCollection, addToQueueFromCollection, playNextFromCollection, queueCollection,
    playFromSearch, playStandaloneFromSearch, addToQueueFromSearch, playNextFromSearch, selectedSearchTrack,
    jumpToQueueEntry, replayQueueHistoryEntry, deleteQueueEntries, reorderQueueEntries,
  };
}
