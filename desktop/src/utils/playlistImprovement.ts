import { configuredSearchProviders, resolveTrackPlayback, searchServerCatalog } from "../api/server";
import type { GlobalTrackId, Track } from "../types/music";
import { copiesOf, findUpgrades, type UpgradeServices } from "./playlistUpgrades";
import { compareSoundQuality } from "./searchRanking";

export { packageCopies, unifyAlbumServices } from "./playlistUpgrades";

const desktopServices: UpgradeServices = {
  providers: signal => configuredSearchProviders(signal),
  catalog: (query, provider, signal) => searchServerCatalog(query, provider, signal).then(page => page.tracks),
  playback: (track, signal) => resolveTrackPlayback(track, signal),
};

/** Finds the copy each streamed song should be on, through this computer's server connection. */
export function findPlaylistUpgrades(
  tracks: Track[],
  onProgress: (done: number) => void,
  signal: AbortSignal,
  packages: GlobalTrackId[][] = [],
  restoreUnavailable = false,
): Promise<Map<GlobalTrackId, Track>> {
  return findUpgrades(desktopServices, tracks, onProgress, signal, packages, restoreUnavailable);
}

/** Every copy of a song's recording on the connected services, best-sounding first; the song's own copy leads its equals. */
export async function findTrackVersions(track: Track, signal: AbortSignal): Promise<Track[]> {
  const copies = await copiesOf(desktopServices, track, await desktopServices.providers(signal), signal);
  return copies.sort((a, b) => compareSoundQuality(b, a) || Number(b.globalId === track.globalId) - Number(a.globalId === track.globalId));
}
