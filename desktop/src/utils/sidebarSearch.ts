import type { GlobalTrackId, Track } from "../types/music";
import { fold, startsWord } from "./trackFilter";

/** A song that brought its playlist or page up, and how many others there match too. */
export type SongMatch = { track: Track; others: number };
export type FoundSongs = ReadonlyMap<GlobalTrackId, { track: Track; rank: number }>;

const names = new WeakMap<Track, string[]>();
function foldedNames(track: Track) {
  let folded = names.get(track);
  if (!folded) names.set(track, folded = [track.name, track.artist, ...track.artists.map(artist => artist.name)].map(fold));
  return folded;
}

/**
 * Songs whose title or artist has the query in it word for word, unlike the page filter's words in
 * any order. One or two letters would match nearly every playlist, so those must be the whole name.
 */
export function findSongs(query: string, tracks: readonly Track[]): FoundSongs {
  const phrase = fold(query.trim()).replace(/\s+/g, " ");
  const found = new Map<GlobalTrackId, { track: Track; rank: number }>();
  if (!phrase) return found;
  const has = (name: string) => name === phrase || (phrase.length > 2 && startsWord(name, phrase));
  for (const track of tracks) {
    const [title, ...artists] = foldedNames(track);
    const rank = title === phrase ? 0 : has(title) ? 1 : artists.some(has) ? 2 : null;
    if (rank !== null) found.set(track.globalId, { track, rank });
  }
  return found;
}

/** The best of the found songs among `ids`: one of that very name first, then a title, then an artist. */
export function songAmong(ids: readonly GlobalTrackId[], found: FoundSongs): SongMatch | null {
  if (!found.size) return null;
  let best: { track: Track; rank: number } | undefined;
  let count = 0;
  for (const id of ids) {
    const match = found.get(id);
    if (!match) continue;
    count += 1;
    if (!best || match.rank < best.rank) best = match;
  }
  return best ? { track: best.track, others: count - 1 } : null;
}
