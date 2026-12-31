import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Playlist, Track } from "../types/music";
import { bindPlaylistTracks, removePlaylistTracks, reorderPlaylistTracks, restoredOrder, unbindPlaylistTracks } from "../utils/playlists";
import { addPlaylistTrack, emptyPlaylists, parsePlaylistSnapshot, PLAYLIST_STORAGE_KEY, savePlaylistSnapshot, setLikedTracks, withPackages, type PlaylistSnapshot } from "../utils/playlistStorage";
import { getPersistentItem } from "../utils/persistentStorage";
import { getServerItem, setServerItem, subscribeServerState } from "../utils/serverState";

import { subscribeLocalStorage } from "../utils/storageEvents";
import { forStorage, fromStorage } from "../api/serverConnection";
import { isDeviceTrack } from "../utils/nativeAudioSource";
import { useClientConnection } from "./ClientConnectionContext";

const storedPlaylists = () => getPersistentItem(PLAYLIST_STORAGE_KEY);
const serverPlaylists = () => fromStorage(getServerItem(PLAYLIST_STORAGE_KEY));
const writeSharedPlaylist = (key: string, value: string) => {
  const snapshot = parsePlaylistSnapshot(value);
  if (snapshot.tracks.some(isDeviceTrack)) {
    throw new Error("Private local music must be explicitly imported before adding it to a server playlist.");
  }
  setServerItem(key, forStorage(value));
};

function usePlaylistStore(remote: boolean) {
  const raw = useSyncExternalStore(remote ? subscribeServerState : subscribeLocalStorage, remote ? serverPlaylists : storedPlaylists);
  const loaded = useMemo(() => {
    try {
      return { snapshot: parsePlaylistSnapshot(raw), error: null };
    } catch {
      return { snapshot: emptyPlaylists(), error: "Saved playlists could not be loaded. The stored data has been left untouched." };
    }
  }, [raw]);
  const snapshot = loaded.snapshot;
  const current = useRef(snapshot);
  current.current = snapshot;
  const [error, setError] = useState<string | null>(null);

  function commit(next: PlaylistSnapshot): boolean {
    if (loaded.error) return false;
    try {
      // Save the complete membership + metadata change before confirming it in the UI.
      const saved = savePlaylistSnapshot(next, remote ? writeSharedPlaylist : undefined);
      current.current = saved;
      setError(null);
      return true;
    } catch {
      setError("Could not save playlists. Your previous playlists are unchanged; free some storage and try again.");
      return false;
    }
  }

  function create(name = "New Playlist", track?: Track) {
    if (!name.trim()) return null;
    const playlist = { id: crypto.randomUUID(), name: name.trim(), trackIds: [] as string[] };
    let next = { ...current.current, playlists: [...current.current.playlists, playlist] };
    if (track) next = addPlaylistTrack(next, playlist.id, track);
    return commit(next) ? playlist.id : null;
  }

  /** A new AMBRA playlist with the same name and songs, from any playlist including a service's. */
  function duplicate(name: string, tracks: Track[]) {
    if (!name.trim()) return null;
    const playlist = { id: crypto.randomUUID(), name: name.trim(), trackIds: [...new Set(tracks.map(track => track.globalId))] };
    const saved = new Map(current.current.tracks.map(track => [track.globalId, track]));
    for (const track of tracks) saved.set(track.globalId, track);
    return commit({ ...current.current, playlists: [...current.current.playlists, playlist], tracks: [...saved.values()] }) ? playlist.id : null;
  }

  /** Swaps songs for other copies in place, keeping their order; a copy already present is not repeated. */
  function replaceTracks(id: string, replacements: Map<string, Track>) {
    if (!current.current.playlists.some(playlist => playlist.id === id)) return false;
    const saved = new Map(current.current.tracks.map(track => [track.globalId, track]));
    for (const track of replacements.values()) saved.set(track.globalId, track);
    return commit({
      ...current.current,
      tracks: [...saved.values()],
      playlists: current.current.playlists.map(playlist => playlist.id === id
        ? withPackages(
          { ...playlist, trackIds: [...new Set(playlist.trackIds.map(trackId => replacements.get(trackId)?.globalId ?? trackId))] },
          playlist.packages?.map(pack => pack.map(trackId => replacements.get(trackId)?.globalId ?? trackId)),
        )
        : playlist),
    });
  }

  return {
    playlists: snapshot.playlists,
    tracks: snapshot.tracks,
    error: loaded.error ?? error,
    create,
    duplicate,
    replaceTracks,
    rename: (id: string, name: string) => Boolean(name.trim()) && current.current.playlists.some(playlist => playlist.id === id) && commit({
      ...current.current,
      playlists: current.current.playlists.map(playlist => playlist.id === id ? { ...playlist, name: name.trim() } : playlist),
    }),
    deletePlaylist: (id: string) => current.current.playlists.some(playlist => playlist.id === id) && commit({
      ...current.current,
      playlists: current.current.playlists.filter(playlist => playlist.id !== id),
    }),
    addTrack: (id: string, track: Track) => current.current.playlists.some(playlist => playlist.id === id) && commit(addPlaylistTrack(current.current, id, track)),
    setLiked: (tracks: Track[], like: boolean) => commit(setLikedTracks(current.current, tracks, like)),
    updateTrack: (track: Track) => {
      if (!current.current.tracks.some(item => item.globalId === track.globalId)) return false;
      return commit({
        ...current.current,
        tracks: current.current.tracks.map(item => item.globalId === track.globalId ? track : item),
      });
    },
    removeTracks: (id: string, ids: string[]) => commit({ ...current.current, playlists: removePlaylistTracks(current.current.playlists, id, ids) }),
    /** Puts removed songs back where `before` had them, among whatever the playlist holds by now. */
    restoreTracks: (id: string, before: Playlist, removed: Track[]) => {
      const now = current.current.playlists.find(playlist => playlist.id === id);
      if (!now) return false;
      const trackIds = restoredOrder(now.trackIds, before.trackIds, removed.map(track => track.globalId));
      const same = trackIds.join("\n") === before.trackIds.join("\n");
      const saved = new Set(current.current.tracks.map(track => track.globalId));
      return commit({
        ...current.current,
        tracks: [...current.current.tracks, ...removed.filter(track => !saved.has(track.globalId))],
        playlists: current.current.playlists.map(playlist => playlist === now ? withPackages({ ...now, trackIds }, same ? before.packages : now.packages) : playlist),
      });
    },
    bindTracks: (id: string, ids: string[]) => ids.length >= 2 && commit({ ...current.current, playlists: bindPlaylistTracks(current.current.playlists, id, ids) }),
    unbindTracks: (id: string, ids: string[]) => commit({ ...current.current, playlists: unbindPlaylistTracks(current.current.playlists, id, ids) }),
    /** A cover for the playlist (a data URL from coverDataUrl), or `null` to go back to its songs' covers. */
    setCover: (id: string, cover: string | null) => commit({
      ...current.current,
      playlists: current.current.playlists.map(playlist => {
        if (playlist.id !== id) return playlist;
        const { artwork: _previous, ...rest } = playlist;
        return cover ? { ...rest, artwork: [cover] } : rest;
      }),
    }),
    reorderTracks: (id: string, orderedTrackIds: string[]) => commit({
      ...current.current,
      playlists: reorderPlaylistTracks(
        current.current.playlists,
        id,
        orderedTrackIds,
      ),
    }),
  };
}

/** One playlist collection, independent of which device handles playback. */
export function usePlaylists() {
  const { connected } = useClientConnection();
  const standalone = usePlaylistStore(false);
  const library = usePlaylistStore(true);
  // A connected library uses its authoritative collection for reads and every edit.
  // Standalone use keeps working without replacing or uploading existing device data.
  return connected ? library : standalone;
}
