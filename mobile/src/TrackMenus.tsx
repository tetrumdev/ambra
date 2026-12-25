import { Image } from "expo-image";
import { useCallback } from "react";
import type { Track } from "../../desktop/src/types/music";
import { albumForTrack, artistForTrack } from "../../desktop/src/utils/browse";
import { changeQueue, offlineActive, sessionView, type QueueItem } from "./client";
import { isDownloadable, isStreaming, onPhone, onServer, removePhoneDownloads, removeServerDownloads } from "./downloads";
import { addToLibrary, inLibrary, librarySnapshot, prefetchPages } from "./library";
import { canAny } from "./providers";
import { useNavigation, useRun, type Route } from "./navigation";
import { enqueueEntries, playEntries } from "./queueModel";
import { openMenu, type Lifted, type MenuAction } from "./shell/ContextMenu";
import type { Swipes } from "./shell/SwipeRow";
import { openCredits, openDownloadSheet, openPlaylistPicker } from "./Sheets";
import type { Anchor } from "./Touchable";

export type { MenuAction };
/** Where the song is listed, for the edit menu's Remove action ("Remove from Playlist"…). */
export type RemoveAction = { label: string; run: (track: Track) => Promise<unknown> };
export type Run = (work: () => Promise<unknown>, done?: string, needsOutput?: boolean) => Promise<boolean>;

/** Desktop's playback menu (TrackPlaybackMenu): what holding a song offers. */
export function playbackActions(index: number, entries: QueueItem[], tracks: Track[], run: Run, queueEmpty: boolean): MenuAction[] {
  const track = tracks[index];
  // Like desktop, adding to an empty queue starts it.
  const enqueue = (next: boolean) => run(() => changeQueue(queue => enqueueEntries(queue, [entries[index]], [track], next), queueEmpty), next ? "Playing next" : "Added to queue");
  return [
    { label: "Play Next", icon: "playNext", run: () => enqueue(true) },
    { label: "Add to Queue", icon: "addToQueue", run: () => enqueue(false) },
    { label: "Standalone Play", icon: "play", primary: true, run: () => run(() => changeQueue(queue => playEntries(queue, [entries[index]], [track]), true)) },
  ];
}

/** The song's album page, opened at the song (desktop's revealTrack), if it has one to go to. */
export const albumRoute = (track: Track): Route | null =>
  !offlineActive() && isStreaming(track.globalId) && track.albumId ? { kind: "album", album: albumForTrack(track), revealTrack: track.globalId } : null;
export const artistRoute = (track: Track): Route | null =>
  !offlineActive() && isStreaming(track.globalId) && track.artists?.[0]?.providerId ? { kind: "artist", artist: artistForTrack(track) } : null;
/** Starts loading the song's album and artist pages, for a menu or player that can open them. */
export function prefetchTrackPages(track: Track) {
  const album = albumRoute(track);
  const artist = artistRoute(track);
  const portrait = artist?.kind === "artist" ? artist.artist.imageUrl : null;
  if (portrait) void Image.prefetch(portrait, "memory-disk").catch(() => {});
  void prefetchPages(album?.kind === "album" ? album.album : null, artist?.kind === "artist" ? artist.artist : null)?.then(profile => {
    const url = profile.artist.imageUrl;
    if (url && url !== portrait) return Image.prefetch(url, "memory-disk");
  }).catch(() => {});
}

/** Desktop's edit menu (TrackCollectionMenu, with Download). */
export function editActions(track: Track, push: (route: Route) => void, run: Run, remove?: RemoveAction): MenuAction[] {
  const offline = offlineActive();
  const streaming = isStreaming(track.globalId);
  const album = albumRoute(track);
  const artist = artistRoute(track);
  prefetchTrackPages(track);
  return [
    // Shown either way, so the menu keeps the same shape wherever the song is held.
    ...(!offline && streaming ? [inLibrary(track.globalId)
      ? { label: "In Library", icon: "check" as const, disabled: true, run: () => undefined }
      : { label: "Add to Library", short: "Library", icon: "add" as const, run: () => run(() => addToLibrary(track), "Added to library", false) }] : []),
    ...(!offline ? [{ label: "Add to Playlist", short: "Playlist", icon: "playlistAdd" as const, run: () => openPlaylistPicker([track]) }] : []),
    ...(album ? [{ label: "Go to Album", icon: "album" as const, leaves: true, run: () => push(album) }] : []),
    ...(artist ? [{ label: "Go to Artist", icon: "artist" as const, leaves: true, run: () => push(artist) }] : []),
    ...(!offline && isDownloadable(track.globalId) ? [{ label: "Download", icon: "download" as const, run: () => openDownloadSheet([track], track.name) }] : []),
    ...(!offline && streaming && canAny(librarySnapshot().connected, "credits") ? [{ label: "Credits", icon: "credits" as const, run: () => openCredits(track) }] : []),
    ...(onPhone(track.globalId) ? [{ label: "Remove Download", icon: "remove" as const, destructive: true, run: () => run(() => removePhoneDownloads([track.globalId]), "Removed from this phone", false) }] : []),
    ...(!offline && onServer(track.globalId) ? [{ label: "Remove from Server Downloads", icon: "remove" as const, destructive: true, run: () => run(() => removeServerDownloads([track.globalId]), "Removed from the server", false) }] : []),
    ...(remove && !offline ? [{ label: remove.label, icon: "remove" as const, destructive: true, removes: true, run: () => run(() => remove.run(track), undefined, false) }] : []),
  ];
}

/**
 * Desktop's song menus, opened where the finger is.
 */
export function useTrackMenus(remove?: RemoveAction) {
  const { push } = useNavigation();
  const run = useRun();
  // Read when used, so the menus don't re-render with every session update.
  const queueEmpty = () => !sessionView()?.queue.current;
  const openEdit = useCallback((track: Track, anchor?: Anchor) =>
    openMenu({ anchor, track, actions: editActions(track, push, run, remove) }), [push, run, remove]);
  /**
   * The song's whole menu, wherever it's held: playback first, then editing. `lifted` is the song
   * as it floats above the dimmed screen.
   */
  const openSong = useCallback((index: number, entries: QueueItem[], tracks: Track[], lifted: Lifted) => {
    const edits = editActions(tracks[index], push, run, remove);
    openMenu({ lifted, track: tracks[index], actions: [
      ...playbackActions(index, entries, tracks, run, queueEmpty()),
      ...edits.map((action, at) => at === 0 ? { ...action, section: true } : action),
    ] });
  }, [push, run, remove]);
  /** Quick actions for a row's swipes. */
  const enqueue = useCallback((index: number, entries: QueueItem[], tracks: Track[], next: boolean) =>
    run(() => changeQueue(queue => enqueueEntries(queue, [entries[index]], [tracks[index]], next), queueEmpty()), next ? "Playing next" : "Added to queue"), [run]);
  /**
   * A song's swipes, like Qobuz: right shows Add to Queue (outermost, the full swipe) and Play
   * Next; left shows the list's own Remove (outermost) and Add to Library, which only ever takes a
   * tap: a full swipe left removes or does nothing, whatever the song or list offers.
   */
  const swipes = useCallback((index: number, entries: QueueItem[], tracks: Track[]): Swipes => {
    const track = tracks[index];
    const offline = offlineActive();
    const addable = !offline && isStreaming(track.globalId) && !inLibrary(track.globalId);
    return {
      start: [
        { icon: "addToQueue", label: "Add to Queue", tone: "primary", run: () => enqueue(index, entries, tracks, false) },
        { icon: "playNext", label: "Play Next", tone: "secondary", run: () => enqueue(index, entries, tracks, true) },
      ],
      end: [
        ...(remove && !offline ? [{ icon: "remove" as const, label: remove.label, tone: "remove" as const, run: () => run(() => remove.run(track), undefined, false) }] : []),
        ...(addable ? [{ icon: "add" as const, label: "Add to Library", tone: "secondary" as const, run: () => run(() => addToLibrary(track), "Added to library", false) }] : []),
      ],
    };
  }, [enqueue, run, remove]);
  return { openEdit, openSong, enqueue, swipes };
}
