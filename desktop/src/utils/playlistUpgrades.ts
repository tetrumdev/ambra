import type { StreamingProvider } from "../api/server";
import type { GlobalTrackId, Track } from "../types/music";
import { searchTrackTitle } from "./catalogRanking";
import { providers as knownProviders } from "./providers";
import { albumTitleFamily, bestPlaylistCopy, byCodePoint, compareSoundQuality, sameAlbumFamily, sameFormat, sameRecording } from "./searchRanking";

/**
 * Improve Playlist's search for better copies, without any connection of its own, so desktop
 * and the phone app share it (`playlistImprovement.ts`, `mobile/src/improvement.ts`).
 */

const CONCURRENCY = 3;

/** How a scan reaches the music services; each app supplies its own connection. */
export type UpgradeServices = {
  /** The services this server can search. */
  providers(signal: AbortSignal): Promise<StreamingProvider[]>;
  /** Songs a catalog search for `query` finds on `provider`. */
  catalog(query: string, provider: StreamingProvider, signal: AbortSignal): Promise<Track[]>;
  /** The song with its exact format, for services whose search only names a tier. */
  playback(track: Track, signal: AbortSignal): Promise<Track>;
};

// Search results of a service that plays by manifest only name a tier; the manifest reports the real format.
async function withPlayback(services: UpgradeServices, track: Track, signal: AbortSignal) {
  return track.playbackKind === "dash" ? services.playback(track, signal).catch(() => track) : track;
}

/** The song as it is, then every other copy of its recording found on the connected services. */
export async function copiesOf(services: UpgradeServices, track: Track, providers: StreamingProvider[], signal: AbortSignal): Promise<Track[]> {
  const query = `${searchTrackTitle(track.name)} ${track.artist}`;
  const searches = providers.map(provider => ({ provider, query }));
  // A title search stops at 20 results, which a popular song's compilations can fill before its
  // album appears. The first lossless catalog is also asked for every release of that recording.
  const lossless = knownProviders().find(({ id, display }) => display.lossless && providers.includes(id));
  if (track.isrc && lossless) searches.push({ provider: lossless.id, query: track.isrc });
  // A failed search rejects the whole lookup: a partial answer could move a song to a worse service.
  const pages = await Promise.all(searches.map(search => services.catalog(search.query, search.provider, signal)));
  const seen = new Set([track.globalId]);
  const matches = pages.flat().filter(candidate => !seen.has(candidate.globalId) && seen.add(candidate.globalId)
    && candidate.provider !== "local" && candidate.explicit === track.explicit && sameRecording(track, candidate));
  return Promise.all([track, ...matches].map(copy => copy.provider !== "local" && providers.includes(copy.provider) ? withPlayback(services, copy, signal) : copy));
}

/**
 * New copies for a package's songs, or null to leave it as it is. Bound songs play gaplessly,
 * so they only move together, onto one release from one service in one format, which spares
 * the DAC a sample-rate switch between them. A package already on matching copies moves only
 * for a better-sounding set; one split across formats is reunited on the best matching set.
 */
export function packageCopies(members: Track[], copies: Track[][], restoreAvailability = false): Track[] | null {
  const sets: Track[][] = [];
  for (const lead of copies[0]) {
    const set = [lead];
    for (const [index, options] of copies.slice(1).entries()) {
      const fits = options.filter(copy => copy.provider === lead.provider && sameAlbumFamily(copy, lead) && sameFormat(copy, lead));
      if (!fits.length) break;
      // The member's own copy if it fits, then one on the lead's very release, then the lowest ID.
      const own = fits.find(copy => copy.globalId === members[index + 1].globalId);
      set.push(own ?? fits.sort((a, b) => Number(b.albumId === lead.albumId) - Number(a.albumId === lead.albumId)
        || byCodePoint(a.globalId, b.globalId))[0]);
    }
    if (set.length === members.length) sets.push(set);
  }
  if (!sets.length) return null;
  const unchanged = (set: Track[]) => set.every((copy, index) => copy.globalId === members[index].globalId);
  // The best-sounding set; among equals the current one stays, then the lead with the lowest ID,
  // so the order the services answered in doesn't matter.
  const best = sets.reduce((top, set) => {
    const quality = compareSoundQuality(set[0], top[0]);
    if (quality !== 0) return quality > 0 ? set : top;
    if (unchanged(set) !== unchanged(top)) return unchanged(set) ? set : top;
    return byCodePoint(set[0].globalId, top[0].globalId) < 0 ? set : top;
  });
  if (unchanged(best)) return null;
  const matched = members.every(member => sameFormat(member, members[0]) && member.provider === members[0].provider);
  return restoreAvailability || !matched || compareSoundQuality(best[0], members[0]) > 0 ? best : null;
}

/** Songs counted as one album: its title without edition notes, by its lead artist. */
function albumKey(track: Track) {
  const artist = (track.albumArtists[0]?.name ?? track.artist).toLowerCase().trim();
  const album = albumTitleFamily(track.album);
  return album && artist ? `${album}\n${artist}` : null;
}

/**
 * Moves songs that share an album onto one service, so it plays from one place in one
 * format. A song only moves to a copy that sounds at least as good as the one it would have
 * kept; the service chosen is the one the most songs can be on, then the one most are already on,
 * then by name, so the order songs were found in never decides it.
 * `chosen` is each song's copy so far and is updated in place; `copies` are every copy found.
 */
export function unifyAlbumServices(chosen: Map<GlobalTrackId, Track>, copies: Map<GlobalTrackId, Track[]>) {
  const albums = new Map<string, GlobalTrackId[]>();
  for (const [id, copy] of chosen) {
    const key = albumKey(copy);
    if (key) albums.set(key, [...albums.get(key) ?? [], id]);
  }
  for (const ids of albums.values()) {
    const providers = new Set(ids.map(id => chosen.get(id)!.provider));
    if (ids.length < 2 || providers.size < 2) continue;
    // The copy each song could have on a service: same recording, same album, never worse-sounding.
    // Among equals, the very release its album-mates there are on, then the plainest title.
    const copyOn = (id: GlobalTrackId, provider: Track["provider"]) => {
      const current = chosen.get(id)!;
      if (current.provider === provider) return current;
      const releases = new Set(ids.map(other => chosen.get(other)!).filter(copy => copy.provider === provider).map(copy => copy.albumId));
      return (copies.get(id) ?? [])
        .filter(copy => copy.provider === provider && copy.explicit === current.explicit && sameRecording(current, copy)
          && sameAlbumFamily(copy, current) && compareSoundQuality(copy, current) >= 0)
        .sort((a, b) => compareSoundQuality(b, a) || Number(releases.has(b.albumId)) - Number(releases.has(a.albumId))
          || a.name.length - b.name.length || byCodePoint(a.globalId, b.globalId))[0];
    };
    const score = (provider: Track["provider"]) => [
      ids.filter(id => copyOn(id, provider)).length,
      ids.filter(id => chosen.get(id)!.provider === provider).length,
    ];
    const target = [...providers].reduce((best, provider) => {
      const [a, b] = [score(provider), score(best)];
      const order = a[0] - b[0] || a[1] - b[1] || byCodePoint(best, provider);
      return order > 0 ? provider : best;
    });
    for (const id of ids) {
      const copy = copyOn(id, target);
      if (copy) chosen.set(id, copy);
    }
  }
}

/**
 * Finds the copy each streamed song should be on, across every connected service: a song alone
 * follows `bestPlaylistCopy`, and a package's songs move together (`packageCopies`). Songs from
 * one album then gather on one service (`unifyAlbumServices`). Songs on a service that isn't
 * connected right now move only with `restoreUnavailable`, since the server also drops a
 * service for the whole session when it can't sign in at startup.
 */
export async function findUpgrades(
  services: UpgradeServices,
  tracks: Track[],
  onProgress: (done: number) => void,
  signal: AbortSignal,
  packages: GlobalTrackId[][] = [],
  restoreUnavailable = false,
): Promise<Map<GlobalTrackId, Track>> {
  const providers = await services.providers(signal);
  const available = (track: Track) => track.provider === "local" || providers.includes(track.provider);
  const results: (Track[] | undefined)[] = [];
  let next = 0, done = 0;
  const work = async () => {
    while (next < tracks.length && !signal.aborted) {
      const index = next++;
      const track = tracks[index];
      // Local files are the user's own copies and stay as they are.
      if (track.provider !== "local" && (restoreUnavailable || available(track))) results[index] = await copiesOf(services, track, providers, signal).catch(() => [track]);
      onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  signal.throwIfAborted();
  // Kept in playlist order, not the order searches finished in, which varies run to run.
  const found = new Map<GlobalTrackId, Track[]>();
  results.forEach((copies, index) => { if (copies) found.set(tracks[index].globalId, copies); });

  const upgrades = new Map<GlobalTrackId, Track>();
  const byId = new Map(tracks.map(track => [track.globalId, track]));
  const packaged = new Set<GlobalTrackId>();
  for (const pack of packages) {
    const members = pack.flatMap(id => byId.get(id) ?? []);
    for (const member of members) packaged.add(member.globalId);
    // A package with a local file or a missing song can't move as one.
    if (members.length !== pack.length || members.some(member => !found.has(member.globalId))) continue;
    const restoreAvailability = members.some(member => !available(member));
    const moved = packageCopies(members, members.map(member => found.get(member.globalId)!.filter(available)), restoreAvailability);
    moved?.forEach((copy, index) => { if (copy.globalId !== members[index].globalId) upgrades.set(members[index].globalId, copy); });
  }
  const chosen = new Map<GlobalTrackId, Track>();
  for (const [id, [current, ...candidates]] of found) {
    if (packaged.has(id)) continue;
    const copy = bestPlaylistCopy(current, candidates.filter(available), !available(current));
    if (available(copy)) chosen.set(id, copy);
  }
  unifyAlbumServices(chosen, new Map([...found].map(([id, copies]) => [id, copies.filter(available)])));
  for (const [id, copy] of chosen) {
    if (copy.globalId !== id) upgrades.set(id, copy);
  }
  return upgrades;
}
