import type { GlobalTrackId, Playlist, Track } from "../types/music";
import { mergeVisibleTrackOrder } from "./trackCollectionOrder";
import { bindPackage, unbindPackages } from "./playlistPackages";
import { withPackages } from "./playlistStorage";

export function playlistTracks(playlist: Playlist, availableTracks: Track[]): Track[] {
  const byId = new Map(availableTracks.map(track => [track.globalId, track]));
  return playlist.trackIds.flatMap(id => {
    const track = byId.get(id);
    return track ? [track] : [];
  });
}

export function removePlaylistTracks(playlists: Playlist[], playlistId: string, trackIds: GlobalTrackId[]): Playlist[] {
  const removed = new Set(trackIds);
  return playlists.map(playlist => playlist.id === playlistId
    ? withPackages({ ...playlist, trackIds: playlist.trackIds.filter(id => !removed.has(id)) })
    : playlist);
}

/** Puts removed songs back into `now`, each after the nearest song still there that it followed in `before`; songs added since stay. */
export function restoredOrder(now: readonly GlobalTrackId[], before: readonly GlobalTrackId[], removed: readonly GlobalTrackId[]): GlobalTrackId[] {
  const missing = new Set(removed.filter(id => !now.includes(id)));
  const order = [...now];
  before.forEach((id, index) => {
    if (!missing.has(id)) return;
    const previous = before.slice(0, index).reverse().find(other => order.includes(other));
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

export function bindPlaylistTracks(playlists: Playlist[], playlistId: string, trackIds: GlobalTrackId[]): Playlist[] {
  return playlists.map(playlist => playlist.id === playlistId
    ? withPackages(playlist, bindPackage(playlist.trackIds, playlist.packages ?? [], trackIds).packages)
    : playlist);
}

export function unbindPlaylistTracks(playlists: Playlist[], playlistId: string, trackIds: GlobalTrackId[]): Playlist[] {
  return playlists.map(playlist => playlist.id === playlistId
    ? withPackages(playlist, unbindPackages(playlist.trackIds, playlist.packages ?? [], trackIds).packages)
    : playlist);
}

export function reorderPlaylistTracks(
  playlists: Playlist[],
  playlistId: string,
  orderedVisibleIds: GlobalTrackId[],
): Playlist[] {
  return playlists.map((playlist) =>
    playlist.id === playlistId
      ? withPackages({
          ...playlist,
          trackIds: mergeVisibleTrackOrder(
            playlist.trackIds,
            orderedVisibleIds.filter((id) => playlist.trackIds.includes(id)),
          ),
        })
      : playlist,
  );
}
