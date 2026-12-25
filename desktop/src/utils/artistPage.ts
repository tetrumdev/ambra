import { configuredSearchProviders, loadArtistAlbums, loadArtistProfile, searchServerCatalog, type CatalogAlbum, type CatalogArtist } from "../api/server";
import { rememberArtistImage } from "./artistImages";
import { bestEditions, sameAlbum, searchText } from "./catalogRanking";
import { can, providers } from "./providers";
export { artistBiography } from "./artistBiography";
export { artistReleaseSections } from "./artistReleases";

export function prefetchArtistPage(artist: CatalogArtist) {
  if (artist.provider === "local") return;
  void loadArtistProfile(artist).then(profile => rememberArtistImage(profile.artist)).catch(() => {});
  void loadArtistAlbums(artist).catch(() => {});
}

const counterparts = new Map<string, Promise<CatalogArtist[]>>();

/**
 * The same artist on every connected service. Search already gathers the services it
 * found; elsewhere the others are looked up by name, and a service counts only when
 * exactly one of its artists has that exact name.
 */
export function artistSources(artist: CatalogArtist): Promise<CatalogArtist[]> {
  const known = artist.sources ?? [artist];
  if (artist.provider === "local") return Promise.resolve(known);
  const key = known.map(source => source.id).sort().join("|");
  const cached = counterparts.get(key);
  if (cached) return cached;
  const request = configuredSearchProviders(AbortSignal.timeout(8000)).then(async (providers): Promise<CatalogArtist[]> => {
    const found = await Promise.all(providers.filter(provider => !known.some(source => source.provider === provider)).map(async (provider): Promise<CatalogArtist | null> => {
      try {
        const page = await searchServerCatalog(artist.name, provider, AbortSignal.timeout(8000));
        const matches = new Map((page.artists ?? []).filter(candidate => searchText(candidate.name) === searchText(artist.name)).map(candidate => [candidate.id, candidate]));
        return matches.size === 1 ? { ...[...matches.values()][0], sources: undefined } : null;
      } catch {
        return null;
      }
    }));
    return [...known, ...found.filter((source): source is CatalogArtist => source !== null)];
  }).catch(() => {
    counterparts.delete(key);
    return known;
  });
  counterparts.set(key, request);
  if (counterparts.size > 200) counterparts.delete(counterparts.keys().next().value!);
  return request;
}

/**
 * Releases from every service as one discography, each album in its best available copy.
 * A same-named artist elsewhere only contributes once it shares an album with this one,
 * so a namesake's records never leak in.
 */
export function mergedArtistReleases(artist: CatalogArtist, sources: CatalogArtist[], releases: Record<string, { albums: CatalogAlbum[] }>): CatalogAlbum[] {
  return bestEditions(trustedArtistSources(artist, sources, releases).flatMap(source => releases[source.id]?.albums ?? []));
}

/** This artist and the same-named artists elsewhere that share an album with it. */
export function trustedArtistSources(artist: CatalogArtist, sources: CatalogArtist[], releases: Record<string, { albums: CatalogAlbum[] }>): CatalogArtist[] {
  const own = releases[artist.id];
  if (!own) return [];
  return sources.filter(source => source.id === artist.id || !own.albums.length
    || releases[source.id]?.albums.some(album => own.albums.some(mine => sameAlbum(mine, album))));
}

/** The services with artist biographies, best first. */
export const biographyProviders = () => providers().filter(provider => can(provider, "biography")).map(({ id }) => id);
