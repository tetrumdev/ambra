import type { Track } from "../types/music";
import { thumbnailArtwork } from "../api/server";
import type { LibrarySection } from "../components/LibraryView";
import { trackArtistCredits } from "./trackArtists";

export const librarySections: Array<{ id: Exclude<LibrarySection, "overview">; label: string }> = [
  { id: "artists", label: "Artists" },
  { id: "albums", label: "Albums" },
  { id: "tracks", label: "Tracks" },
  { id: "downloaded", label: "Downloaded" },
  { id: "stats", label: "Listening Stats" },
];

export type LibraryArtist = {
  id: string;
  name: string;
  imageUrl: string | null;
  albumCount: number;
  trackCount: number;
};

export type LibraryAlbum = {
  id: string;
  name: string;
  artist: string;
  cover: string;
  releaseYear: string | null;
  trackCount: number;
};

function albumKey(track: Track) {
  const fallbackIdentity = `${track.artist}:${track.album}:${track.albumVersion ?? ""}`;
  return `${track.provider}:${track.albumId ?? fallbackIdentity}`;
}

export function libraryArtists(tracks: Track[]): LibraryArtist[] {
  const artists = new Map<
    string,
    Omit<LibraryArtist, "albumCount" | "trackCount"> & {
      albumIds: Set<string>;
      trackIds: Set<string>;
    }
  >();

  for (const track of tracks) {
    for (const artist of trackArtistCredits(track)) {
      const id = `${track.provider}:${artist.providerId || artist.name}`;
      const current = artists.get(id) ?? {
        id,
        name: artist.name,
        imageUrl: artist.imageUrl,
        albumIds: new Set<string>(),
        trackIds: new Set<string>(),
      };
      current.imageUrl ??= artist.imageUrl;
      current.albumIds.add(albumKey(track));
      current.trackIds.add(track.globalId);
      artists.set(id, current);
    }
  }

  return [...artists.values()]
    .map(({ albumIds, trackIds, ...artist }) => ({
      ...artist,
      albumCount: albumIds.size,
      trackCount: trackIds.size,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function libraryAlbums(tracks: Track[]): LibraryAlbum[] {
  const albums = new Map<string, LibraryAlbum>();

  for (const track of tracks) {
    const id = albumKey(track);
    const current = albums.get(id);
    if (current) {
      current.trackCount += 1;
      continue;
    }

    albums.set(id, {
      id,
      name: track.album,
      artist:
        track.albumArtists.map((artist) => artist.name).join(", ") ||
        track.artist,
      cover: thumbnailArtwork(track),
      releaseYear: track.releaseDate?.slice(0, 4) ?? null,
      trackCount: 1,
    });
  }

  return [...albums.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}
