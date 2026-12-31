import { expect, test } from "bun:test";
import type { PlaylistSnapshot } from "../src/utils/playlistStorage";
import { LIKED_PLAYLIST_ID, setLikedTracks } from "../src/utils/playlistStorage";
import type { Track } from "../src/types/music";

const song = (id: string) => ({ globalId: `qobuz:${id}`, provider: "qobuz", providerTrackId: id, name: id, artist: "A", album: "B" }) as unknown as Track;

test("the first like makes the playlist, later ones join its end together, and likes can be taken back", () => {
  const other = { id: "p", name: "Mine", trackIds: [] };
  const empty: PlaylistSnapshot = { version: 1, tracks: [], playlists: [other] };
  const liked = (snapshot: PlaylistSnapshot) => snapshot.playlists.find(playlist => playlist.id === LIKED_PLAYLIST_ID);
  const three = setLikedTracks(setLikedTracks(empty, [song("1")], true), [song("1"), song("2"), song("3")], true);
  expect(liked(three)).toMatchObject({ name: "Liked Songs", trackIds: ["qobuz:1", "qobuz:2", "qobuz:3"] });
  expect(liked(setLikedTracks(three, [song("1"), song("3")], false))?.trackIds).toEqual(["qobuz:2"]);
  expect(three.playlists).toContainEqual(other);
  expect(empty.playlists).toEqual([other]);
});
