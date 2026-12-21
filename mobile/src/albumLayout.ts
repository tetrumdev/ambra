import type { Track } from "../../desktop/src/types/music";
import { trackArtistNames } from "../../desktop/src/utils/trackArtists";

const omitArtist = () => null;

/** Decide from the entire release, before filtering or hiding unavailable songs. */
export function albumLayout(album: { title: string; releaseType?: string | null }, tracks: Track[]) {
  if (/compilation/i.test(album.releaseType ?? "") || /\b(best[\s-]+of|greatest\s+hits|compilation)\b/i.test(album.title)) return trackArtistNames;
  const first = tracks.length ? trackArtistNames(tracks[0]) : "";
  return tracks.some(track => trackArtistNames(track) !== first) ? trackArtistNames : omitArtist;
}
