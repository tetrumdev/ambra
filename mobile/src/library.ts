import { useSyncExternalStore } from "react";
import type { AlbumInfo, CatalogAlbum, CatalogArtist, RemoteTrack, ServiceAuthStatus } from "../../desktop/src/api/server";
import type { ServicePlaylist } from "../../desktop/src/api/playlists";
import type { Playlist, Track } from "../../desktop/src/types/music";
import type { ListeningEntry } from "../../desktop/src/utils/listeningStats";
import { remoteTrack } from "../../desktop/src/utils/remoteTrack";
import { mergeVisibleTrackOrder } from "../../desktop/src/utils/trackCollectionOrder";
import { applyServerLibraryDelta } from "../../desktop/src/utils/trackReconcile";
import { phoneMediaUrl, rebased, request, serverAddress, serverUrl } from "./client";
import { normalizePackages } from "./queueModel";
import { editState, readState, stateValue } from "./sharedState";
import { providerCan } from "../../desktop/src/utils/providers";
import { refreshServerProviders } from "./providers";
import type { Service } from "./servicePreferences";
import { entranceOver } from "./shell/arrivalOrder";

/**
 * The library as desktop shows it (`desktop/src/hooks/useMusicLibrary.ts`, `usePlaylists.ts`):
 * the server's saved songs in the saved order without removed ones, AMBRA playlists from
 * shared state, and each signed-in service's own playlists.
 */

const PLAYLISTS_KEY = "ambra.playlists.v1";
const ORDER_KEY = "ambra.library-order.v1";
/** Desktop's sidebar order: AMBRA playlist IDs, and `service:<provider>:<id>` for a service's. */
const PLAYLIST_ORDER_KEY = "ambra.playlist-order.v1";
const REMOVED_KEY = "ambra.removed-library-tracks.v1";
const HISTORY_KEY = "ambra.listening-history.v1";
/** MEGA keeps its fixed ID on every device. */
export const MEGA_PLAYLIST_ID = "1255df67-7977-4f0e-8e69-23420d41c563";

/** A service that was never signed in has no entry. */
export type ServicePlaylists = Partial<Record<Service, ServicePlaylist[]>>;
export type HistoryEntry = ListeningEntry;
export type LibrarySnapshot = {
  tracks: Track[];
  playlists: Playlist[];
  /** Songs saved with AMBRA playlists, by ID, including ones no longer in the library. */
  playlistTracks: ReadonlyMap<string, Track>;
  servicePlaylists: ServicePlaylists;
  connected: ServiceAuthStatus | null;
  history: HistoryEntry[];
  loading: boolean;
  error: string | null;
  loadedAt: number;
};

let snapshot: LibrarySnapshot = {
  tracks: [], playlists: [], playlistTracks: new Map(), servicePlaylists: {},
  connected: null, history: [], loading: true, error: null, loadedAt: 0,
};
const listeners = new Set<() => void>();
function publish(change: Partial<LibrarySnapshot>) {
  snapshot = { ...snapshot, ...change };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const librarySnapshot = () => snapshot;
export const useLibrary = () => useSyncExternalStore(subscribe, librarySnapshot);
/** The library has been asked for and has answered, or can't. */
export const useLibraryAnswered = () => useSyncExternalStore(subscribe, () => snapshot.loadedAt > 0 || snapshot.error !== null);

export const playableTrack = (track: RemoteTrack) => remoteTrack(track, phoneMediaUrl);

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function parsePlaylists(raw: string | null) {
  const saved = parseJson<{ playlists?: Playlist[]; tracks?: Track[] }>(raw, {});
  const playlists = (saved.playlists ?? []).filter(item => item && typeof item.id === "string" && typeof item.name === "string" && Array.isArray(item.trackIds)).map(item => {
    const stored = Array.isArray(item.packages) ? item.packages.filter(pack => Array.isArray(pack) && pack.every(id => typeof id === "string")) : [];
    const { trackIds, packages } = normalizePackages([...new Set(item.trackIds)], stored);
    return { ...item, trackIds, ...(packages.length ? { packages } : {}) };
  });
  const tracks = new Map((saved.tracks ?? []).filter(track => track && typeof track.globalId === "string").map(track => [track.globalId, track]));
  return { playlists, tracks };
}

/** The server's songs as last received, at the address their media URLs point to, with the
 * cursor that asks only for what changed since (as desktop does). Older servers send no cursor. */
let serverSongs: { address: string; cursor: string; tracks: Track[]; retry: boolean } | null = null;
type LibrarySync = { tracks: RemoteTrack[]; cursor?: string; reset?: boolean; removedTrackIds?: string[]; updatedTrackIds?: string[]; retry?: boolean };

async function librarySongs(): Promise<Track[]> {
  const address = serverAddress();
  const known = serverSongs?.address === address && !serverSongs.retry ? serverSongs : null;
  const result = await request<LibrarySync>(`/api/library?since=${encodeURIComponent(known?.cursor ?? "")}`, { timeoutMs: 60_000 });
  const loaded = result.tracks.map(playableTrack);
  const tracks = known && result.cursor && !result.reset
    ? applyServerLibraryDelta(known.tracks, loaded, result.removedTrackIds ?? [], result.updatedTrackIds)
    : loaded;
  serverSongs = result.cursor ? { address, cursor: result.cursor, tracks, retry: Boolean(result.retry) } : null;
  return tracks;
}

/** Imported music as last received, by its tag: the server sends the list again only when it changed. */
let importedSongs: { tag: string; tracks: Track[] } | null = null;

async function importedMusic(): Promise<Track[]> {
  const body = await request<Track[] | { tag: string; tracks?: Track[] }>(
    `/api/music/local/tracks?known=${encodeURIComponent(importedSongs?.tag ?? "")}`, { timeoutMs: 30_000 });
  if (Array.isArray(body)) { importedSongs = null; return body; }
  const tracks = body.tracks ?? importedSongs?.tracks ?? [];
  importedSongs = { tag: body.tag, tracks };
  return tracks;
}

/** In the shared order; ones not in it yet keep their own order after those, as on desktop. */
function ordered<T>(items: T[], order: unknown, id: (item: T) => string): T[] {
  if (!Array.isArray(order) || !order.length) return items;
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...items].sort((a, b) => (rank.get(id(a)) ?? order.length) - (rank.get(id(b)) ?? order.length));
}

// Unchanged deltas retain both input arrays. Avoid rebuilding and sorting the
// entire library on focus, background refresh, and unrelated playlist edits.
let merged: { address: string; songs: Track[]; imported: Track[]; order: string | null; removed: string | null; tracks: Track[] } | undefined;
function mergeSongs(songs: Track[], imported: Track[], order: string | null, removed: string | null) {
  const address = serverAddress();
  if (merged && merged.address === address && merged.songs === songs && merged.imported === imported
    && merged.order === order && merged.removed === removed) return merged.tracks;
  const hidden = new Set(parseJson<string[]>(removed, []));
  const positions = new Map(parseJson<string[]>(order, []).map((id, index) => [id, index]));
  const local = (JSON.parse(rebased(JSON.stringify(imported))) as Track[]).filter(track => track && typeof track.globalId === "string");
  const tracks = [...songs, ...local].filter(track => !hidden.has(track.globalId));
  if (positions.size) tracks.sort((a, b) => (positions.get(a.globalId) ?? Infinity) - (positions.get(b.globalId) ?? Infinity));
  merged = { address, songs, imported, order, removed, tracks };
  return tracks;
}

let refreshing: Promise<void> | null = null;
/** Loads everything again; screens show the last snapshot meanwhile. */
export function refreshLibrary(): Promise<void> {
  refreshing ??= (async () => {
    publish({ loading: true });
    const describing = refreshServerProviders();
    try {
      const [libraryTracks, imported, state, connected] = await Promise.all([
        librarySongs(),
        // Music imported from devices into the server's own library, as desktop lists it.
        importedMusic().catch(() => [] as Track[]),
        readState(undefined, true),
        request<ServiceAuthStatus>("/api/auth/status", { timeoutMs: 10_000 }).catch(() => null),
      ]);
      const tracks = mergeSongs(libraryTracks, imported, stateValue(state, ORDER_KEY), stateValue(state, REMOVED_KEY));
      const playlistOrder = parseJson<Record<string, unknown>>(stateValue(state, PLAYLIST_ORDER_KEY), {});
      const parsed = parsePlaylists(stateValue(state, PLAYLISTS_KEY));
      const playlists = ordered(parsed.playlists, playlistOrder.ambra, playlist => playlist.id);
      const playlistTracks = parsed.tracks;
      const history = parseJson<{ entries?: HistoryEntry[] }>(stateValue(state, HISTORY_KEY), {}).entries ?? [];
      publish({ tracks, playlists, playlistTracks, connected, history, error: null, loadedAt: Date.now() });
      // Show each service as it answers. Keep the last listing through transient failures.
      if (connected) {
        // A signed-out service's playlists stay, and can only be looked at.
        publish({ servicePlaylists: Object.fromEntries(Object.entries(snapshot.servicePlaylists).map(([service, list]) =>
          [service, connected[service] ? list : list?.map(playlist => ({ ...playlist, editable: false }))])) });
      }
      await describing;
      await Promise.all(Object.keys(connected ?? {}).filter(service => connected![service] && providerCan(service, "playlists")).map(async service => {
        const fetched = await request<ServicePlaylist[]>(`/api/providers/${service}/playlists`, { timeoutMs: 60_000 }).catch(() => null);
        if (!fetched) return;
        await entranceOver();
        const editable = providerCan(service, "playlistEdit");
        const list = ordered(fetched.map(playlist => editable ? playlist : { ...playlist, editable }), playlistOrder[service], playlist => `service:${service}:${playlist.id}`);
        publish({ servicePlaylists: { ...snapshot.servicePlaylists, [service]: list } });
      }));
    } catch (reason) {
      publish({ error: reason instanceof Error ? reason.message : "Couldn't load your library." });
    } finally {
      publish({ loading: false });
      refreshing = null;
    }
  })();
  return refreshing;
}

const tracksById = new WeakMap<Track[], Map<string, Track>>();

/** Songs of an AMBRA playlist, in its order; songs that can't be found are left out. */
export function playlistSongs(playlist: Playlist, library = snapshot): Track[] {
  let inLibrary = tracksById.get(library.tracks);
  if (!inLibrary) {
    inLibrary = new Map();
    for (const track of library.tracks) inLibrary.set(track.globalId, track);
    tracksById.set(library.tracks, inLibrary);
  }
  const tracks: Track[] = [];
  for (const id of playlist.trackIds) {
    const track = inLibrary.get(id) ?? library.playlistTracks.get(id);
    if (track) tracks.push(track);
  }
  return tracks;
}

export type ServicePlaylistContents = {
  playlist: ServicePlaylist;
  entries: { id: string; trackId: string }[];
  revision: string;
  tracks: Track[];
  unavailableCount: number;
};

// Keep a small working set for instant back navigation. Always revalidate on open.
const recent = new Map<string, ServicePlaylistContents>();
const additions = new Map<string, Track[]>();
const playlistKey = (provider: Service, id: string) => JSON.stringify([serverAddress(), provider, id]);
export function cachedPlaylist(provider: Service, id: string) {
  return recent.get(playlistKey(provider, id)) ?? null;
}
export function usePendingSongs(provider: Service | undefined, id: string) {
  return useSyncExternalStore(subscribe, () => provider ? additions.get(playlistKey(provider, id)) : undefined);
}

export async function servicePlaylistContents(provider: Service, id: string, signal?: AbortSignal): Promise<ServicePlaylistContents> {
  const key = playlistKey(provider, id);
  const result = await request<Omit<ServicePlaylistContents, "tracks"> & { tracks: RemoteTrack[] }>(`/api/providers/${provider}/playlists/${encodeURIComponent(id)}`, { signal, timeoutMs: 60_000 });
  const contents = { ...result, tracks: result.tracks.map(playableTrack) };
  if (!signal?.aborted && key === playlistKey(provider, id) && !additions.has(key)) {
    recent.delete(key);
    recent.set(key, contents);
    if (recent.size > 8) recent.delete(recent.keys().next().value!);
    const list = snapshot.servicePlaylists[provider];
    if (list?.some(item => item.id === id && item.trackCount !== result.playlist.trackCount)) {
      publish({ servicePlaylists: { ...snapshot.servicePlaylists, [provider]: list.map(item => item.id === id ? result.playlist : item) } });
    }
  }
  return contents;
}

const uuid = () => "10000000-1000-4000-8000-100000000000".replace(/[018]/g, digit =>
  (Number(digit) ^ (Math.floor(Math.random() * 256) & (15 >> (Number(digit) / 4)))).toString(16));

type SavedPlaylists = { version: 1; playlists: Playlist[]; tracks: Track[] };
function editPlaylists(change: (saved: SavedPlaylists) => SavedPlaylists) {
  return editState(PLAYLISTS_KEY, raw => {
    const saved = parseJson<SavedPlaylists>(raw, { version: 1, playlists: [], tracks: [] });
    return JSON.stringify(change({ version: 1, playlists: saved.playlists ?? [], tracks: saved.tracks ?? [] }));
  }).then(refreshLibrary);
}

function withTracks(saved: SavedPlaylists, tracks: Track[]) {
  const known = new Set(saved.tracks.map(track => track.globalId));
  return [...saved.tracks, ...tracks.filter(track => !known.has(track.globalId))];
}

export function addToPlaylist(playlistId: string, tracks: Track[]) {
  return editPlaylists(saved => ({
    ...saved,
    tracks: withTracks(saved, tracks),
    playlists: saved.playlists.map(playlist => playlist.id === playlistId
      ? { ...playlist, trackIds: [...new Set([...playlist.trackIds, ...tracks.map(track => track.globalId)])] }
      : playlist),
  }));
}

export function createPlaylist(name: string, tracks: Track[] = []) {
  const trimmed = name.trim();
  if (!trimmed) return Promise.reject(new Error("Give the playlist a name."));
  return editPlaylists(saved => ({
    ...saved,
    tracks: withTracks(saved, tracks),
    playlists: [...saved.playlists, { id: uuid(), name: trimmed, trackIds: [...new Set(tracks.map(track => track.globalId))] }],
  }));
}

export function renamePlaylist(playlistId: string, name: string) {
  const trimmed = name.trim();
  if (!trimmed) return Promise.reject(new Error("Give the playlist a name."));
  return editPlaylists(saved => ({ ...saved, playlists: saved.playlists.map(playlist => playlist.id === playlistId ? { ...playlist, name: trimmed } : playlist) }));
}

export function deletePlaylist(playlistId: string) {
  return editPlaylists(saved => ({ ...saved, playlists: saved.playlists.filter(playlist => playlist.id !== playlistId) }));
}

export function removeFromPlaylist(playlistId: string, trackIds: string[]) {
  const removed = new Set(trackIds);
  return editPlaylists(saved => ({
    ...saved,
    playlists: saved.playlists.map(playlist => playlist.id !== playlistId ? playlist : {
      ...playlist,
      trackIds: playlist.trackIds.filter(id => !removed.has(id)),
      ...(playlist.packages ? { packages: playlist.packages.map(pack => pack.filter(id => !removed.has(id))).filter(pack => pack.length > 1) } : {}),
    }),
  }));
}

/** An AMBRA copy of any playlist, named as desktop names duplicates. */
export function duplicatePlaylist(name: string, tracks: Track[]) {
  return createPlaylist(`${name} (Copy)`, tracks);
}

export async function addToServicePlaylist(provider: Service, playlistId: string, track: Track) {
  const key = playlistKey(provider, playlistId);
  const pending = additions.get(key) ?? [];
  if (pending.some(item => item.globalId === track.globalId)) return;
  const cached = recent.get(key);
  const known = cached?.tracks.some(item => item.globalId === track.globalId);
  const original = snapshot.servicePlaylists[provider]?.find(item => item.id === playlistId);
  const adjust = (delta: number) => {
    if (key !== playlistKey(provider, playlistId)) return;
    const list = (snapshot.servicePlaylists[provider] ?? []).map(item => item.id === playlistId && !known && original
      ? { ...item, trackCount: Math.max(0, item.trackCount + delta) } : item);
    publish({ servicePlaylists: { ...snapshot.servicePlaylists, [provider]: list } });
  };
  additions.set(key, [...pending, track]);
  adjust(1);
  let saved = false;
  try {
    await request(`/api/providers/${provider}/playlists/${encodeURIComponent(playlistId)}`, {
      method: "POST", body: JSON.stringify({ action: "add", track }), timeoutMs: 60_000,
    });
    saved = true;
    const current = recent.get(key);
    if (current && !current.tracks.some(item => item.globalId === track.globalId)) {
      recent.set(key, { ...current, tracks: [...current.tracks, track] });
    }
  } finally {
    const rest = additions.get(key)?.filter(item => item !== track);
    if (rest?.length) additions.set(key, rest);
    else additions.delete(key);
    adjust(saved ? 0 : -1);
  }
}

export async function removeFromServicePlaylist(provider: Service, playlistId: string, entryIds: string[], revision: string) {
  await request(`/api/providers/${provider}/playlists/${encodeURIComponent(playlistId)}`, {
    method: "POST", body: JSON.stringify({ action: "remove", trackIds: entryIds, revision }), timeoutMs: 60_000,
  });
}

/**
 * Sets a service playlist's cover from a Base64 JPEG or PNG, or with `null` puts the service's own
 * back: on the service itself where it keeps covers, otherwise kept by the server.
 */
export async function setServicePlaylistCover(provider: Service, playlistId: string, base64: string | null) {
  await request(`/api/providers/${provider}/playlists/${encodeURIComponent(playlistId)}/cover`, base64
    ? { method: "PUT", body: JSON.stringify({ image: base64 }), timeoutMs: 60_000 }
    : { method: "DELETE", timeoutMs: 60_000 });
  await refreshLibrary();
}

export async function renameServicePlaylist(provider: Service, playlistId: string, name: string) {
  await request(`/api/providers/${provider}/playlists/${encodeURIComponent(playlistId)}`, {
    method: "POST", body: JSON.stringify({ action: "rename", name: name.trim() }), timeoutMs: 60_000,
  });
  await refreshLibrary();
}

export async function deleteServicePlaylist(provider: Service, playlistId: string) {
  await request(`/api/providers/${provider}/playlists/${encodeURIComponent(playlistId)}`, { method: "DELETE", timeoutMs: 60_000 });
  await refreshLibrary();
}

/** Saves songs to the server's library, in order, after everything already in it. */
export async function addToLibrary(added: Track | Track[]) {
  const tracks = Array.isArray(added) ? added : [added];
  for (const track of tracks) {
    await request(`/api/library/tracks`, { method: "POST", body: JSON.stringify({ provider: track.provider, providerTrackId: track.providerTrackId }), timeoutMs: 60_000 });
  }
  const ids = new Set(tracks.map(track => track.globalId));
  await editState(REMOVED_KEY, raw => {
    const removed = parseJson<string[]>(raw, []);
    return removed.some(id => ids.has(id)) ? JSON.stringify(removed.filter(id => !ids.has(id))) : raw;
  });
  await editState(ORDER_KEY, raw => {
    const order = parseJson<string[]>(raw, []);
    return JSON.stringify([...order.filter(id => !ids.has(id)), ...ids]);
  });
  await refreshLibrary();
}

export async function removeFromLibrary(tracks: Track[]) {
  const ids = new Set(tracks.map(track => track.globalId));
  // As desktop does: hidden at once by a shared tombstone, then forgotten by the server.
  await editState(REMOVED_KEY, raw => JSON.stringify([...new Set([...parseJson<string[]>(raw, []), ...ids])]));
  publish({ tracks: snapshot.tracks.filter(track => !ids.has(track.globalId)) });
  const streaming = tracks.filter(track => track.provider !== "local");
  if (streaming.length) {
    await request(`/api/library/tracks/remove`, {
      method: "POST",
      body: JSON.stringify({ tracks: streaming.map(({ provider, providerTrackId }) => ({ provider, providerTrackId })) }),
      timeoutMs: 30_000,
    }).catch(() => {});
  }
}

export const inLibrary = (id: string) => snapshot.tracks.some(track => track.globalId === id);

// Catalog pages, as desktop's artist and album views load them (desktop/src/api/server.ts).

function entityId(id: string, provider: string) {
  return encodeURIComponent(id.startsWith(`${provider}:`) ? id.slice(provider.length + 1) : id);
}

/** Catalog pages, kept for the session: going back to one, or to one asked for ahead (see prefetchPages), shows at once. */
const catalogPages = new Map<string, Promise<unknown>>();
function catalogPage<T>(path: string, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  let page = catalogPages.get(path) as Promise<T> | undefined;
  if (!page) {
    // Not the caller's signal: another page (or a prefetch) may be waiting on the same answer.
    page = request<T>(path, { timeoutMs });
    catalogPages.set(path, page);
    page.catch(() => catalogPages.delete(path));
    // shortcut: oldest page dropped past 100, by insertion order; switch to LRU if pages get re-fetched often.
    if (catalogPages.size > 100) catalogPages.delete(catalogPages.keys().next().value!);
  }
  if (!signal) return page;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    page.then(resolve, reject);
  });
}

export async function albumTracks(album: CatalogAlbum, signal?: AbortSignal): Promise<Track[]> {
  if (album.provider === "local") return [];
  const page = await catalogPage<{ tracks: RemoteTrack[] }>(`/api/providers/${album.provider}/albums/${entityId(album.id, album.provider)}/tracks`, 60_000, signal);
  return page.tracks.map(playableTrack);
}

export type ArtistProfile = { artist: CatalogArtist; biography: string | null; biographySource: string | null; popularTracks: Track[]; popularTracksError: string | null };
const artistPath = (artist: CatalogArtist) => `/api/providers/${artist.provider}/artists/${entityId(artist.id, artist.provider)}`;
// Keep the resolved profile only as long as its catalog request is cached.
const profiles = new WeakMap<Promise<unknown>, ArtistProfile>();
export function cachedArtistProfile(artist: CatalogArtist) {
  const page = catalogPages.get(artistPath(artist));
  return page && profiles.get(page);
}
export async function artistProfile(artist: CatalogArtist, signal?: AbortSignal): Promise<ArtistProfile> {
  const path = artistPath(artist);
  const request = catalogPage<Omit<ArtistProfile, "popularTracks"> & { popularTracks: RemoteTrack[] }>(path, 30_000, signal);
  const page = catalogPages.get(path)!;
  const profile = await request;
  const result = profiles.get(page) ?? { ...profile, popularTracks: profile.popularTracks.map(playableTrack) };
  profiles.set(page, result);
  return result;
}

export async function artistAlbums(artist: CatalogArtist, offset = 0, signal?: AbortSignal) {
  return catalogPage<{ albums: CatalogAlbum[]; nextOffset: number | null }>(`/api/providers/${artist.provider}/artists/${entityId(artist.id, artist.provider)}/albums?offset=${offset}&limit=30`, 30_000, signal);
}

/** Asks for the pages a song's Go to Album and Go to Artist open, so they're in by the time one is tapped. */
export function prefetchPages(album: CatalogAlbum | null, artist: CatalogArtist | null) {
  if (album) void albumTracks(album).catch(() => {});
  if (artist) {
    const profile = artistProfile(artist);
    void artistAlbums(artist).catch(() => {});
    return profile;
  }
}

export type CatalogPage = { tracks: Track[]; artists: CatalogArtist[]; albums: CatalogAlbum[] };
export async function catalogSearch(query: string, provider: Service, signal?: AbortSignal): Promise<CatalogPage> {
  const parameters = new URLSearchParams({ query, provider, limit: "20" });
  const page = await request<{ tracks: RemoteTrack[]; artists?: CatalogArtist[]; albums?: CatalogAlbum[] }>(`/api/search/catalog?${parameters}`, { signal, timeoutMs: 25_000 });
  return { tracks: page.tracks.map(playableTrack), artists: page.artists ?? [], albums: page.albums ?? [] };
}

export type MixSource = import("../../desktop/src/api/server").MixSource;
export type Discover = import("../../desktop/src/api/server").DiscoverResponse;
/** Ambra's own mixes, which the server makes from what is listened to most. */
export async function discover(signal?: AbortSignal): Promise<Discover> {
  const value = await request<Discover>("/api/recommendations/mixes", { signal, timeoutMs: 15_000 });
  return { ...value, mixes: value.mixes.map(mix => ({ ...mix, albumImageUrls: mix.albumImageUrls.map(serverUrl) })) };
}

export type RecommendationMix = import("../../desktop/src/api/server").RecommendationMix;
export type ProviderRecommendations = { mixes: RecommendationMix[]; albums: CatalogAlbum[] };
/** A service's own home: its mixes by section, and albums it suggests (desktop's ProviderHome). */
export function providerRecommendations(provider: Service, signal?: AbortSignal) {
  return request<ProviderRecommendations>(`/api/providers/${provider}/recommendations`, { signal, timeoutMs: 55_000 });
}
export function recommendationArtwork(provider: Service, id: string, signal?: AbortSignal) {
  return request<{ imageUrl: string | null; albumImageUrls?: string[] }>(`/api/providers/${provider}/recommendations/${encodeURIComponent(id)}/artwork`, { signal, timeoutMs: 55_000 });
}
export async function recommendationMix(provider: MixSource, id: string, signal?: AbortSignal): Promise<Track[]> {
  if (provider === "ambra") {
    // Songs from listening history are already the app's own tracks; new ones come from a catalog.
    const mixed = await request<(RemoteTrack | Track)[]>(`/api/recommendations/mixes/${encodeURIComponent(id)}`, { signal, timeoutMs: 55_000 });
    return mixed.map(track => "globalId" in track ? JSON.parse(rebased(JSON.stringify(track))) as Track : playableTrack(track));
  }
  const tracks = await request<RemoteTrack[]>(`/api/providers/${provider}/recommendations/${encodeURIComponent(id)}`, { signal, timeoutMs: 55_000 });
  return tracks.filter(track => track.provider === provider).map(playableTrack);
}

/** Artists and albums in the library, grouped as desktop's library sections group them. */
export type LibraryArtist = CatalogArtist & { albumCount: number; trackCount: number };
export type LibraryAlbum = CatalogAlbum & { trackCount: number };

function albumKey(track: Track) {
  return `${track.provider}:${track.albumId ?? `${track.artist}:${track.album}:${track.albumVersion ?? ""}`}`;
}

export function libraryArtists(tracks: Track[]): LibraryArtist[] {
  const artists = new Map<string, LibraryArtist & { albums: Set<string> }>();
  for (const track of tracks) {
    const credited = track.artists.length ? track.artists : [{ providerId: track.artist, name: track.artist, imageUrl: null }];
    for (const artist of credited) {
      const id = `${track.provider}:${artist.providerId || artist.name}`;
      const current = artists.get(id) ?? { id, provider: track.provider, name: artist.name, imageUrl: artist.imageUrl, albumCount: 0, trackCount: 0, albums: new Set<string>() };
      current.imageUrl ??= artist.imageUrl;
      current.albums.add(albumKey(track));
      current.trackCount += 1;
      current.albumCount = current.albums.size;
      artists.set(id, current);
    }
  }
  return [...artists.values()].map(({ albums: _albums, ...artist }) => artist).sort((a, b) => a.name.localeCompare(b.name));
}

export function libraryAlbums(tracks: Track[]): LibraryAlbum[] {
  const albums = new Map<string, LibraryAlbum>();
  for (const track of tracks) {
    const id = albumKey(track);
    const current = albums.get(id);
    if (current) { current.trackCount += 1; continue; }
    albums.set(id, {
      id: track.albumId ? `${track.provider}:${track.albumId.replace(`${track.provider}:`, "")}` : id,
      provider: track.provider,
      title: track.album,
      artist: track.albumArtists.map(artist => artist.name).join(", ") || track.artist,
      artists: track.albumArtists,
      imageUrl: track.cover,
      releaseDate: track.releaseDate,
      version: track.albumVersion,
      trackCount: 1,
    });
  }
  return [...albums.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export type CreditGroup = { role: string; names: string[] };
/** Who made the recording, as desktop's Credits dialog shows it. */
export async function trackCredits(track: Track, signal?: AbortSignal): Promise<{ source: string | null; credits: CreditGroup[] }> {
  if (track.provider === "local") return { source: null, credits: [] };
  return request("/api/credits/track", {
    method: "POST", signal, timeoutMs: 30_000,
    body: JSON.stringify({ provider: track.provider, trackId: track.providerTrackId, isrc: track.isrc, title: track.name, artist: track.artist }),
  });
}

/** The album's description, label and credits, as desktop's AlbumAbout and album Credits load them. */
export async function albumInfo(album: CatalogAlbum, track?: Track, signal?: AbortSignal): Promise<AlbumInfo> {
  if (album.provider === "local") return { source: null, description: null, descriptionSource: null, label: null, copyright: null, credits: [] };
  return request("/api/credits/album", {
    method: "POST", signal, timeoutMs: 30_000,
    body: JSON.stringify({
      provider: album.provider, albumId: decodeURIComponent(entityId(album.id, album.provider)), title: album.title, upc: album.upc ?? track?.upc ?? null,
      track: track && track.provider !== "local" ? { provider: track.provider, trackId: track.providerTrackId, isrc: track.isrc, title: track.name, artist: track.artist } : null,
    }),
  });
}

/** Moves a song in an AMBRA playlist; bound songs are tidied back together as desktop does. */
export function reorderPlaylist(playlistId: string, visibleIds: string[]) {
  return editPlaylists(saved => ({
    ...saved,
    playlists: saved.playlists.map(playlist => {
      if (playlist.id !== playlistId) return playlist;
      const merged = mergeVisibleTrackOrder(playlist.trackIds, visibleIds);
      const { trackIds, packages } = normalizePackages(merged, playlist.packages ?? []);
      return { ...playlist, trackIds, ...(packages.length ? { packages } : {}) };
    }),
  }));
}

/**
 * Moves a playlist in its group's shared order (`ids` as listed, services' as `service:<name>:<id>`),
 * as dragging does in desktop's sidebar.
 */
export async function reorderPlaylists(group: "ambra" | Service, ids: string[]) {
  const rank = new Map(ids.map((id, index) => [id, index]));
  const place = <T,>(items: T[], id: (item: T) => string) => [...items].sort((a, b) => (rank.get(id(a)) ?? ids.length) - (rank.get(id(b)) ?? ids.length));
  if (group === "ambra") publish({ playlists: place(snapshot.playlists, playlist => playlist.id) });
  else publish({ servicePlaylists: { ...snapshot.servicePlaylists, [group]: place(snapshot.servicePlaylists[group] ?? [], playlist => `service:${group}:${playlist.id}`) } });
  await editState(PLAYLIST_ORDER_KEY, raw => JSON.stringify({ ...parseJson<Record<string, unknown>>(raw, {}), [group]: ids }));
}

/** Moves a song in the library's shared order, as dragging does on desktop. */
export async function reorderLibrary(visibleIds: string[]) {
  const ids = new Set(visibleIds);
  // Shown at once; the server keeps the order every device uses.
  const positions = new Map(visibleIds.map((id, index) => [id, index]));
  publish({ tracks: [...snapshot.tracks].sort((a, b) => ids.has(a.globalId) && ids.has(b.globalId) ? positions.get(a.globalId)! - positions.get(b.globalId)! : 0) });
  await editState(ORDER_KEY, raw => {
    const order = parseJson<string[]>(raw, []);
    const known = new Set(order);
    const full = [...order, ...snapshot.tracks.map(track => track.globalId).filter(id => !known.has(id))];
    return JSON.stringify(mergeVisibleTrackOrder(full, visibleIds));
  });
}

/** Swaps songs in an AMBRA playlist for better copies (Improve Playlist), keeping their places. */
export function replacePlaylistTracks(playlistId: string, replacements: Map<string, Track>) {
  const swap = (id: string) => replacements.get(id)?.globalId ?? id;
  return editPlaylists(saved => ({
    ...saved,
    tracks: withTracks(saved, [...replacements.values()]),
    playlists: saved.playlists.map(playlist => playlist.id !== playlistId ? playlist : {
      ...playlist,
      trackIds: [...new Set(playlist.trackIds.map(swap))],
      ...(playlist.packages ? { packages: playlist.packages.map(pack => pack.map(swap)) } : {}),
    }),
  }));
}

/** Search names only a tier for songs played by manifest; their playback details give the exact format. */
export async function withPlayback(track: Track, signal?: AbortSignal): Promise<Track> {
  if (track.playbackKind !== "dash" || track.provider === "local") return track;
  const details = await request<{ quality: string; maximumSamplingRateKHz: number | null; maximumBitDepth: number | null; bitrateKbps?: number | null; playback: { kind: "direct" | "dash"; url: string } }>(
    `/api/providers/${track.provider}/tracks/${encodeURIComponent(track.providerTrackId)}/playback?durationSeconds=${track.durationSeconds}`, { signal, timeoutMs: 30_000 });
  return { ...track, audio: phoneMediaUrl(details.playback.url), playbackKind: details.playback.kind, quality: details.quality,
    bitrateKbps: details.bitrateKbps ?? null, maximumSamplingRateKHz: details.maximumSamplingRateKHz, maximumBitDepth: details.maximumBitDepth };
}
