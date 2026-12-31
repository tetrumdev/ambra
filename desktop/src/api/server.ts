import { invoke, isTauri } from "@tauri-apps/api/core";
import { enrichCatalogPage } from "../utils/catalogSearch";
import { suggestionSeeds, type SuggestionPage } from "../utils/playlistSuggestions";
import type {
  GlobalTrackId,
  MusicProvider,
  PlaybackKind,
  Track,
  TrackArtist,
} from "../types/music";
import { remoteTrack } from "../utils/remoteTrack";
import { fetchWhenServerReady, waitForRetry } from "../utils/serverReadiness";
import { SearchCache } from "../utils/searchCache";
import { needsLyricsRetry, parseTrackLyrics, type LyricsSource, type TrackLyrics } from "../types/lyrics";
import { fromStorage, hasServerConnection, serverBaseUrl, serverUrl, subscribeServerConnection, serverConnectionSignal } from "./serverConnection";
import { artworkPalettePath, parseArtworkPalette, type ArtworkPalette } from "../utils/artworkPalette";
import { localArtworkSource } from "../utils/localArtwork";
import { musicProviderName } from "../utils/musicProviderName";
import { artworkProvider, refreshProviders } from "../utils/providers";

export { serverBaseUrl } from "./serverConnection";

type RemoteAlbum = {
  providerId: string;
  title: string;
  version: string | null;
  artists: TrackArtist[];
  coverUrl: string | null;
  releaseDate: string | null;
  label: string | null;
  genres: string[];
  upc: string | null;
};

export type RemoteTrack = {
  id: string;
  provider: MusicProvider;
  providerTrackId: string;
  title: string;
  version: string | null;
  primaryArtist: TrackArtist;
  artists: TrackArtist[];
  album: RemoteAlbum | null;
  durationSeconds: number;
  trackNumber: number | null;
  discNumber: number | null;
  explicit: boolean;
  isrc: string | null;
  copyright: string | null;
  quality: string | null;
  maximumSamplingRateKHz: number | null;
  maximumBitDepth: number | null;
  playback: {
    kind: PlaybackKind;
    url: string;
  };
};

type LibraryResponse = {
  tracks: RemoteTrack[];
  cursor?: string;
  reset?: boolean;
  retry?: boolean;
  removedTrackIds?: GlobalTrackId[];
  updatedTrackIds?: GlobalTrackId[];
  /** Saved tracks the server could not load this time; keep cached copies. */
  unavailableTrackIds?: GlobalTrackId[];
};

export type ServerLibrary = Omit<LibraryResponse, "tracks" | "unavailableTrackIds"> & {
  tracks: Track[];
  unavailableTrackIds: Set<GlobalTrackId>;
};

/** A music service, or "all". */
export type SearchProvider = MusicProvider;

/** A music service: any provider but "local". */
export type StreamingProvider = MusicProvider;

export type ServiceAuthStatus = Record<StreamingProvider, boolean>;

export type ServiceAuthStart = {
  status: "connected" | "callbackRequired";
  loginUrl: string | null;
  attemptId?: string;
};

async function responseError(response: Response) {
  const body = await response.text();
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // Preserve non-JSON server errors.
  }
  return body || `HTTP ${response.status}`;
}

export type { LyricSegment as LyricWord, LyricLine, TrackLyrics } from "../types/lyrics";

/** The recording as the server knows it, so it can analyze the vocals; null for a file only this device has. */
export function vocalTrackRef(track: Track): { provider: string; trackId: string } | null {
  if (track.provider !== "local") return { provider: track.provider, trackId: track.providerTrackId };
  const file = track.audio.match(/\/api\/music\/local\/files\/([a-f0-9]{64}\.[a-z0-9]{1,8})(?:[?#]|$)/)?.[1];
  return file ? { provider: "local", trackId: file } : null;
}

/**
 * The isolated vocals' power per lyric-sync frame, measured by the server's vocal model;
 * "pending" while it is measuring them, null when vocal timing is off or failed.
 */
export async function vocalCurve(track: Track, prefetch = false): Promise<number[] | "pending" | null> {
  const ref = vocalTrackRef(track);
  if (!ref) return null;
  const response = await fetch(`${serverBaseUrl}/api/vocal-timing/tracks/${encodeURIComponent(ref.provider)}/${encodeURIComponent(ref.trackId)}${prefetch ? "?prefetch=true" : ""}`, {
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (response.status === 202) return "pending";
  if (!response.ok) return null;
  return Array.from(new Float32Array(await response.arrayBuffer()));
}

export type VocalTimingStatus = {
  enabled: boolean;
  model:
    | { state: "off" }
    | { state: "downloading"; received: number; total: number }
    | { state: "ready" }
    | { state: "failed"; error: string };
  modelBytes: number;
  pending: number;
};

export async function vocalTimingStatus(): Promise<VocalTimingStatus> {
  const response = await fetch(`${serverBaseUrl}/api/vocal-timing`, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
  if (response.status === 404) throw new Error("Update your server to use precise lyric timing");
  if (!response.ok) throw new Error(await responseError(response));
  return await response.json() as VocalTimingStatus;
}

export async function setVocalTiming(enabled: boolean): Promise<VocalTimingStatus> {
  const response = await fetch(`${serverBaseUrl}/api/vocal-timing`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(await responseError(response));
  return await response.json() as VocalTimingStatus;
}

/** `prefetch` asks ahead of playback, so the server analyzes this song after any playing now. */
export async function trackLyrics(track: Track, signal: AbortSignal, prefetch = false, source?: LyricsSource): Promise<TrackLyrics> {
  const query = new URLSearchParams({
    trackName: track.name,
    artistName: track.artist,
    albumName: track.album,
    durationSeconds: String(track.durationSeconds),
  });
  if (track.isrc) query.set("isrc", track.isrc);
  if (track.version) query.set("version", track.version);
  // Some lyrics are filed under one service's own song ID; the server reads the ones it knows.
  if (track.provider !== "local") query.set(`${track.provider}Id`, track.providerTrackId);
  if (source) query.set("source", source);
  const ref = vocalTrackRef(track);
  if (ref) {
    query.set("provider", ref.provider);
    query.set("trackId", ref.trackId);
    if (prefetch) query.set("prefetch", "true");
  }
  let retryDelay = 1000;
  let partial: TrackLyrics | undefined;
  for (let attempt = 0; ; attempt++) {
    // Give temporary connection/upstream failures one automatic retry before
    // asking the listener to retry. Each attempt gets its own timeout.
    if (attempt > 0) await waitForRetry(retryDelay, signal);
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(`${serverBaseUrl}/api/lyrics?${query}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        cache: "no-store",
      });
    } catch (error) {
      const temporary = error instanceof TypeError
        || (error instanceof DOMException && error.name === "TimeoutError");
      if (signal.aborted || attempt > 0 || !temporary) throw error;
      continue;
    }
    if (!response.ok) {
      const message = await responseError(response);
      if (attempt === 0 && [502, 503, 504].includes(response.status)) continue;
      throw new Error(message);
    }
    const lyrics = parseTrackLyrics(await response.json());
    if (attempt === 0 && needsLyricsRetry(lyrics)) {
      // The server reports provider failures in a successful HTTP response too.
      // Allow its default five-second provider cooldown to expire before retrying.
      partial = lyrics;
      retryDelay = 5000;
      continue;
    }
    return lyrics.status === "unavailable" && partial?.status === "lyrics" ? partial : lyrics;
  }
}

/** Brings what the apps know of the server's music services up to date (utils/providers.ts). */
export function refreshServerProviders(): Promise<void> {
  const signal = AbortSignal.any([serverConnectionSignal(), AbortSignal.timeout(10_000)]);
  // An unreachable server doesn't change what is known.
  return refreshProviders(path => fetch(`${serverBaseUrl}${path}`, { signal, cache: "no-store" })).catch(() => {});
}

export async function serviceAuthStatus(): Promise<ServiceAuthStatus> {
  const response = await fetch(`${serverBaseUrl}/api/auth/status`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json() as Promise<ServiceAuthStatus>;
}

export async function startServiceAuth(
  provider: StreamingProvider,
  signal?: AbortSignal,
): Promise<ServiceAuthStart> {
  const response = await fetch(`${serverBaseUrl}/api/auth/${provider}/start?browser=true`, {
    method: "POST",
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json() as Promise<ServiceAuthStart>;
}

export async function completeServiceAuth(
  provider: StreamingProvider,
  callbackUrl: string,
  attemptId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${serverBaseUrl}/api/auth/${provider}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callbackUrl, attemptId }),
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  resetServiceCaches();
}

export async function cancelServiceAuth(provider: StreamingProvider, attemptId: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${serverBaseUrl}/api/auth/${provider}/cancel`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attemptId }), signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
}

export async function disconnectService(provider: StreamingProvider): Promise<ServiceAuthStatus> {
  const response = await fetch(`${serverBaseUrl}/api/auth/${provider}/disconnect`, { method: "POST" });
  if (!response.ok) throw new Error(await responseError(response));
  resetServiceCaches();
  return response.json() as Promise<ServiceAuthStatus>;
}

export type CatalogArtist = {
  id: string; provider: MusicProvider; name: string; imageUrl: string | null;
  /** The same artist on every service it was found on, this entry included. */
  sources?: CatalogArtist[];
};
export type CatalogAlbum = { id: string; provider: MusicProvider; title: string; artist: string; artists?: TrackArtist[]; imageUrl: string | null; upc?: string | null; releaseDate?: string | null; releaseType?: string | null; version?: string | null; explicit?: boolean | null; maximumBitDepth?: number | null; maximumSamplingRateKHz?: number | null;
  /** All editions and services consolidated into this album, including this copy. */
  versions?: CatalogAlbum[];
};
export type SearchPage = {
  artists?: CatalogArtist[];
  albums?: CatalogAlbum[];
  tracks: Track[];
  nextOffset: number | null;
};

let searchProviders: { at: number; server: string; request: Promise<StreamingProvider[]> } | null = null;

/**
 * The services search can ask. One answer serves every caller for a minute, so a search doesn't
 * wait on this round trip; `fresh` asks again, as the app does whenever a service signs in or out.
 */
export async function configuredSearchProviders(signal?: AbortSignal, fresh = false): Promise<StreamingProvider[]> {
  signal?.throwIfAborted();
  if (fresh) resetServiceCaches();
  if (fresh || !searchProviders || searchProviders.server !== serverBaseUrl || Date.now() - searchProviders.at > 60_000) {
    // Not tied to the caller's signal: other searches share it.
    const request = fetch(`${serverBaseUrl}/api/search/providers`, { signal: AbortSignal.timeout(8000) }).then(async response => {
      if (!response.ok) throw new Error("Could not load available music services");
      return (await response.json() as { providers: StreamingProvider[] }).providers;
    });
    const entry = { at: Date.now(), server: serverBaseUrl, request };
    searchProviders = entry;
    request.catch(() => { if (searchProviders === entry) searchProviders = null; });
  }
  const providers = await searchProviders.request;
  signal?.throwIfAborted();
  return providers;
}

export type ArtworkQuality = {
  provider: StreamingProvider;
  url: string;
  width: number;
  height: number;
  colors: string[];
  /** False when a failed metadata/image probe still needs another attempt. */
  complete?: boolean;
};

type TrackPlayback = {
  quality: string;
  bitrateKbps?: number | null;
  maximumSamplingRateKHz: number | null;
  maximumBitDepth: number | null;
  playback: {
    kind: PlaybackKind;
    url: string;
  };
};

const artworkQualityRequests = new Map<string, Promise<ArtworkQuality | null>>();
const artworkPaletteVersion = "thumbnail-v1";

function artworkQuery(track: Track) {
  const url = track.nativeCover;
  if (track.provider === "local" || !url?.startsWith("https://")) return null;
  return new URLSearchParams({ provider: track.provider, url }).toString();
}

export function thumbnailArtwork(track: Track) {
  const query = artworkQuery(track);
  return query ? serverUrl(`/api/artwork/thumbnail?${query}`) : track.cover;
}

// Cards and portraits must use the same persistent thumbnail cache as tracks.
export function thumbnailSource(source: string): string {
  let url: URL;
  try { url = new URL(source); } catch { return source; }
  if (url.protocol !== "https:") return source;
  const provider = artworkProvider(url)?.id;
  return provider ? serverUrl(`/api/artwork/thumbnail?${new URLSearchParams({ provider, url: source })}`) : source;
}

export type { ArtworkPalette } from "../utils/artworkPalette";

const paletteRequests = new Map<string, Promise<ArtworkPalette>>();
export function artworkPalette(track: Track): Promise<ArtworkPalette> {
  const path = artworkPalettePath(track.provider, track.nativeCover, track.cover);
  const onDevice = !path && track.provider === "local" && isTauri();
  const displayed = onDevice ? localArtworkSource(track.cover) : null;
  const original = onDevice && track.fullCover ? localArtworkSource(track.fullCover) : null;
  const localSource = displayed ?? original;
  const key = path ?? (localSource && `local:${localSource}`);
  if (!key) return Promise.resolve({ colors: [], weights: [] });
  const cached = paletteRequests.get(key);
  if (cached) {
    paletteRequests.delete(key);
    paletteRequests.set(key, cached);
    return cached;
  }
  const request = (async () => {
    if (path) {
      const response = await fetch(`${serverBaseUrl}${path}`);
      if (!response.ok) throw new Error(`Artwork palette HTTP ${response.status}`);
      const palette = parseArtworkPalette(await response.json());
      if (palette) return palette;
    } else {
      // Prefer the library thumbnail to avoid decoding a second full-size copy.
      for (const source of new Set([displayed, original])) {
        if (!source) continue;
        const palette = parseArtworkPalette(await invoke("local_artwork_palette", { source }));
        if (palette) return palette;
      }
    }
    throw new Error("Invalid artwork palette");
  })().catch(() => {
    if (paletteRequests.get(key) === request) paletteRequests.delete(key);
    return { colors: [], weights: [] };
  });
  paletteRequests.set(key, request);
  if (paletteRequests.size > 512) paletteRequests.delete(paletteRequests.keys().next().value!);
  return request;
}

export function highestQualityArtwork(
  track: Track,
): Promise<ArtworkQuality | null> {
  return highestQualityAlbumArtwork({
    provider: track.provider,
    albumId: track.albumId,
    upc: track.upc,
    coverUrl: track.nativeCover,
  });
}

/** Resolves an album's best available cover from its provider's own cover URL. */
export function highestQualityAlbumArtwork(album: {
  provider: MusicProvider;
  albumId: string | null;
  upc?: string | null;
  coverUrl: string | null;
}): Promise<ArtworkQuality | null> {
  if (
    album.provider === "local" ||
    album.albumId === null ||
    album.coverUrl === null ||
    !album.coverUrl.startsWith("https://")
  ) {
    return Promise.resolve(null);
  }

  const cacheKey = [
    artworkPaletteVersion,
    album.provider,
    album.albumId,
    album.upc ?? "",
    album.coverUrl,
  ].join(":");
  const cached = artworkQualityRequests.get(cacheKey);
  if (cached) {
    artworkQualityRequests.delete(cacheKey);
    artworkQualityRequests.set(cacheKey, cached);
    return cached;
  }

  const baseUrl = serverBaseUrl;
  const connection = serverConnectionSignal();
  const body = JSON.stringify({
    sourceProvider: album.provider,
    albumId: album.albumId,
    upc: album.upc ?? null,
    coverUrl: album.coverUrl,
  });
  const request = Promise.resolve().then(async () => {
    for (let attempt = 0; ; attempt++) {
      connection.throwIfAborted();
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/api/quality/artwork`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
          signal: AbortSignal.any([connection, AbortSignal.timeout(12_000)]),
        });
      } catch (error) {
        if (connection.aborted || attempt >= 2) throw error;
        await artworkRetryDelay(attempt, connection);
        continue;
      }
      if (!response.ok) {
        if (attempt < 2 && [408, 429, 500, 502, 503, 504].includes(response.status)) {
          await artworkRetryDelay(attempt, connection);
          continue;
        }
        throw new Error(`Artwork quality resolver returned HTTP ${response.status}`);
      }
      connection.throwIfAborted();
      const artwork = (await response.json()) as ArtworkQuality;
      // The source cover may only have won because a larger one couldn't be reached. The server
      // remembers lookups that completed, so asking again is cheap and picks up a recovery.
      const complete = artwork.complete ?? artwork.url !== album.coverUrl;
      if (!complete && artworkQualityRequests.get(cacheKey) === request)
        artworkQualityRequests.delete(cacheKey);
      return artwork;
    }
  })
    .catch((reason: unknown) => {
      if (artworkQualityRequests.get(cacheKey) === request) artworkQualityRequests.delete(cacheKey);
      if (!connection.aborted) console.warn("Could not resolve highest-quality album artwork:", reason);
      return null;
    });

  artworkQualityRequests.set(cacheKey, request);
  if (artworkQualityRequests.size > 256) {
    artworkQualityRequests.delete(artworkQualityRequests.keys().next().value!);
  }
  return request;
}

function artworkRetryDelay(attempt: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 400 * (attempt + 1));
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function playableTrack(track: RemoteTrack): Track {
  return remoteTrack(track, serverUrl);
}

async function responseTracks(response: Response): Promise<Track[]> {
  return (await libraryResponse(response)).tracks.map(playableTrack);
}

async function libraryResponse(response: Response): Promise<LibraryResponse> {
  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      const parsed = JSON.parse(body) as { error?: unknown };
      if (typeof parsed.error === "string") message = parsed.error;
    } catch {
      // Preserve non-JSON upstream errors verbatim.
    }
    throw new Error(`Ambra server returned HTTP ${response.status}: ${message}`);
  }

  return (await response.json()) as LibraryResponse;
}

export async function loadServerLibrary(signal?: AbortSignal, since?: string): Promise<ServerLibrary> {
  const query = since === undefined ? "" : `?${new URLSearchParams({ since })}`;
  const { tracks, unavailableTrackIds, ...changes } = await libraryResponse(
    await fetchWhenServerReady(`${serverBaseUrl}/api/library${query}`, signal),
  );
  signal?.throwIfAborted();
  return {
    ...changes,
    tracks: tracks.map(playableTrack),
    unavailableTrackIds: new Set(unavailableTrackIds ?? []),
  };
}

export async function removeServerTracks(
  tracks: Pick<Track, "provider" | "providerTrackId">[],
): Promise<void> {
  const response = await fetch(`${serverBaseUrl}/api/library/tracks/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tracks: tracks.map(({ provider, providerTrackId }) => ({ provider, providerTrackId })),
    }),
  });
  if (!response.ok) throw new Error(await responseError(response));
}

export async function addServerAlbum(url: string): Promise<Track[]> {
  return responseTracks(
    await fetch(`${serverBaseUrl}/api/library/albums`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    }),
  );
}

export async function addServerTrack(
  provider: SearchProvider,
  providerTrackId: string,
): Promise<Track[]> {
  return responseTracks(
    await fetch(`${serverBaseUrl}/api/library/tracks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, providerTrackId }),
    }),
  );
}

export async function searchServerTracks(
  query: string,
  provider: StreamingProvider,
  signal?: AbortSignal,
  offset = 0,
  limit = 20,
): Promise<SearchPage> {
  const parameters = new URLSearchParams({ query, provider, offset: String(offset), limit: String(limit) });
  const response = await fetch(`${serverBaseUrl}/api/search/tracks?${parameters}`, { signal });
  if (!response.ok) {
    await responseTracks(response); // Use the same structured server error handling.
    throw new Error("Search failed");
  }
  const page = await response.json() as LibraryResponse & { nextOffset: number | null };
  if (page.nextOffset !== null && (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset)) {
    throw new Error("Search returned an invalid pagination cursor. Restart the Ambra server.");
  }
  return { tracks: page.tracks.map(playableTrack), nextOffset: page.nextOffset };
}

export async function refreshTrackMetadata(
  track: Track,
  signal?: AbortSignal,
): Promise<Track> {
  if (track.provider === "local") return track;

  const response = await fetch(
    `${serverBaseUrl}/api/providers/${track.provider}/tracks/${encodeURIComponent(track.providerTrackId)}/metadata`,
    { signal },
  );
  if (!response.ok) throw new Error(await responseError(response));
  return playableTrack((await response.json()) as RemoteTrack);
}

// Search warms leading copies again on repeat visits. Keep only the
// server metadata so each caller retains its own track and current media URL.
let playbackMetadata = new SearchCache<TrackPlayback>(60_000, 100);

async function manifestPlayback(track: Track, signal?: AbortSignal): Promise<TrackPlayback> {
  signal?.throwIfAborted();
  const cache = playbackMetadata;
  const key = JSON.stringify([serverBaseUrl, track.provider, track.providerTrackId, track.durationSeconds]);
  const cached = cache.get(key);
  if (cached) return cached;
  const parameters = new URLSearchParams({
    durationSeconds: String(track.durationSeconds),
  });
  const response = await fetch(
    `${serverBaseUrl}/api/providers/${track.provider}/tracks/${encodeURIComponent(track.providerTrackId)}/playback?${parameters}`,
    { signal },
  );
  if (!response.ok) {
    throw new Error(
      `${musicProviderName(track.provider)} playback resolver returned HTTP ${response.status}`,
    );
  }
  const details = (await response.json()) as TrackPlayback;
  signal?.throwIfAborted();
  if (details.playback?.url) cache.set(key, details);
  return details;
}

/** A song played by manifest with its exact format and address, which its catalog entry leaves out. */
export async function resolveTrackPlayback(
  track: Track,
  signal?: AbortSignal,
): Promise<Track> {
  if (track.playbackKind !== "dash" || track.provider === "local") return track;
  const details = await manifestPlayback(track, signal);
  return {
    ...track,
    audio: serverUrl(details.playback.url),
    playbackKind: details.playback.kind,
    quality: details.quality,
    bitrateKbps: details.bitrateKbps ?? null,
    maximumSamplingRateKHz: details.maximumSamplingRateKHz,
    maximumBitDepth: details.maximumBitDepth,
  };
}

let catalogResponses = new SearchCache<SearchPage>();

export async function searchServerCatalog(query: string, provider: StreamingProvider, signal?: AbortSignal): Promise<SearchPage> {
  const cache = catalogResponses;
  const fetchCatalog = async (value: string, requestSignal = signal): Promise<SearchPage> => {
    requestSignal?.throwIfAborted();
    // Match the server's raw page key. Enrichment still uses the caller's spelling.
    const key = `${serverBaseUrl}:${provider}:${value.trim().toLowerCase()}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const parameters = new URLSearchParams({ query: value, provider, limit: "20" });
    const response = await fetch(`${serverBaseUrl}/api/search/catalog?${parameters}`, { signal: requestSignal });
    if (!response.ok) { await responseTracks(response); throw new Error("Catalog search failed"); }
    const page = await response.json() as { tracks: RemoteTrack[]; artists: CatalogArtist[]; albums: CatalogAlbum[] };
    requestSignal?.throwIfAborted();
    const result: SearchPage = { ...page, tracks: page.tracks.map(playableTrack), nextOffset: null };
    cache.set(key, result);
    return result;
  };
  return enrichCatalogPage(query, provider, signal, fetchCatalog);
}

export type ArtistProfile = { artist: CatalogArtist; biography: string | null; biographySource: string | null; popularTracks: Track[]; popularTracksError: string | null };
type ArtistAlbumsPage = { albums: CatalogAlbum[]; nextOffset: number | null };
const artistProfiles = new SearchCache<ArtistProfile>(600_000, 80);
const artistAlbumPages = new SearchCache<ArtistAlbumsPage>(600_000, 80);
const artistRequests = new Map<string, Promise<unknown>>();
const artistKey = (artist: CatalogArtist) => `${artist.provider}:${providerEntityId(artist.id, artist.provider)}`;

export const cachedArtistProfile = (artist: CatalogArtist) => artistProfiles.get(artistKey(artist));
export const cachedArtistAlbums = (artist: CatalogArtist) => artistAlbumPages.get(`${artistKey(artist)}:0`);

async function sharedArtistRequest<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let request = artistRequests.get(key) as Promise<T> | undefined;
  if (!request) {
    request = work().finally(() => artistRequests.delete(key));
    artistRequests.set(key, request);
  }
  // Navigation may unmount the prefetch owner. Keep shared work alive for the page.
  const value = await request;
  signal?.throwIfAborted();
  return value;
}

export async function loadArtistDetails(artist: CatalogArtist): Promise<CatalogArtist> {
  return sharedArtistRequest(`details:${artistKey(artist)}`, async () => {
    const response = await fetch(`${serverBaseUrl}/api/providers/${artist.provider}/artists/${providerEntityId(artist.id, artist.provider)}/metadata`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json() as Promise<CatalogArtist>;
  });
}

function providerEntityId(id: string, provider: MusicProvider) {
  return encodeURIComponent(id.startsWith(`${provider}:`) ? id.slice(provider.length + 1) : id);
}

const albumTracks = new SearchCache<Track[]>(600_000, 80);

export async function loadAlbumTracks(album: CatalogAlbum, signal?: AbortSignal): Promise<Track[]> {
  if (album.provider === "local") return [];
  const key = `${album.provider}:${providerEntityId(album.id, album.provider)}`;
  signal?.throwIfAborted();
  const cached = albumTracks.get(key);
  if (cached) return cached;
  // Shared and not tied to the caller's signal, so a hover prefetch or a quick
  // back-and-forward reuses one in-flight request instead of starting over.
  return sharedArtistRequest(`album:${key}`, async () => {
    const tracks = await responseTracks(await fetch(`${serverBaseUrl}/api/providers/${album.provider}/albums/${key.slice(album.provider.length + 1)}/tracks`, { signal: AbortSignal.timeout(60_000) }));
    albumTracks.set(key, tracks);
    return tracks;
  }, signal);
}

export async function loadArtistAlbums(artist: CatalogArtist, offset = 0, signal?: AbortSignal, refresh = false): Promise<ArtistAlbumsPage> {
  if (artist.provider === "local") return { albums: [], nextOffset: null };
  const key = `${artistKey(artist)}:${offset}`;
  signal?.throwIfAborted();
  const cached = !refresh && artistAlbumPages.get(key);
  if (cached) return cached;
  return sharedArtistRequest(`albums:${key}`, async () => {
    const response = await fetch(`${serverBaseUrl}/api/providers/${artist.provider}/artists/${providerEntityId(artist.id, artist.provider)}/albums?offset=${offset}&limit=30`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(await responseError(response));
    const page = await response.json() as { albums: CatalogAlbum[]; nextOffset: number | null };
    if (page.nextOffset !== null && (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset)) throw new Error("Invalid artist album pagination cursor");
    artistAlbumPages.set(key, page);
    return page;
  }, signal);
}

export async function loadArtistProfile(artist: CatalogArtist, signal?: AbortSignal, refresh = false): Promise<ArtistProfile> {
  const key = artistKey(artist);
  signal?.throwIfAborted();
  const cached = !refresh && artistProfiles.get(key);
  if (cached) return cached;
  return sharedArtistRequest(`profile:${key}`, async () => {
    const response = await fetch(`${serverBaseUrl}/api/providers/${artist.provider}/artists/${providerEntityId(artist.id, artist.provider)}`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(await responseError(response));
    const profile = await response.json() as Omit<ArtistProfile, "popularTracks"> & { popularTracks: RemoteTrack[] };
    const value = { ...profile, popularTracks: profile.popularTracks.map(playableTrack) };
    if (!value.popularTracksError) artistProfiles.set(key, value);
    return value;
  }, signal);
}

/** `artistIds` maps names to their artist page on the source catalog, when it gave one. */
export type CreditGroup = { role: string; names: string[]; artistIds?: Record<string, string> };
/** `source` is the catalog the credits came from; none when no catalog had any. */
export type TrackCredits = { source: StreamingProvider | null; credits: CreditGroup[] };
/** An empty `tracks` means the contributor is on every track. */
export type AlbumCreditGroup = { role: string; contributors: { name: string; artistId?: string; tracks: number[] }[] };
export type AlbumInfo = {
  source: StreamingProvider | null;
  description: string | null;
  descriptionSource: string | null;
  label: string | null;
  copyright: string | null;
  credits: AlbumCreditGroup[];
};
export type ArtistBiography = { biography: string | null; biographySource: string | null };

const trackCredits = new SearchCache<TrackCredits>(3_600_000, 200);
const albumInfos = new SearchCache<AlbumInfo>(3_600_000, 80);
const artistBiographies = new SearchCache<ArtistBiography>(3_600_000, 80);
const rawEntityId = (id: string, provider: MusicProvider) => decodeURIComponent(providerEntityId(id, provider));
const trackReference = (track: Track) => ({
  provider: track.provider, trackId: track.providerTrackId, isrc: track.isrc, title: track.name, artist: track.artist,
});

async function postJson<T>(path: string, body: unknown, timeoutMs = 30_000): Promise<T> {
  const response = await fetch(`${serverBaseUrl}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json() as Promise<T>;
}

/** Who made the recording, from any service with credits, whichever it plays from. Local files have none. */
export async function loadTrackCredits(track: Track, signal?: AbortSignal): Promise<TrackCredits> {
  if (track.provider === "local") return { source: null, credits: [] };
  const key = `${track.provider}:${track.providerTrackId}`;
  signal?.throwIfAborted();
  const cached = trackCredits.get(key);
  if (cached) return cached;
  return sharedArtistRequest(`credits:${key}`, async () => {
    const value = await postJson<TrackCredits>("/api/credits/track", trackReference(track));
    trackCredits.set(key, value);
    return value;
  }, signal);
}

/** The release's description and combined credits; `track` helps find it on catalogs without UPC lookup. */
export async function loadAlbumInfo(album: CatalogAlbum, track?: Track, signal?: AbortSignal): Promise<AlbumInfo> {
  if (album.provider === "local") return { source: null, description: null, descriptionSource: null, label: null, copyright: null, credits: [] };
  const key = `${album.provider}:${rawEntityId(album.id, album.provider)}`;
  signal?.throwIfAborted();
  const cached = albumInfos.get(key);
  if (cached) return cached;
  return sharedArtistRequest(`albumInfo:${key}:${track ? "track" : ""}`, async () => {
    const value = await postJson<AlbumInfo>("/api/credits/album", {
      provider: album.provider, albumId: rawEntityId(album.id, album.provider), title: album.title, upc: album.upc ?? track?.upc ?? null,
      track: track && track.provider !== "local" ? trackReference(track) : null,
    });
    // Without a recording, a catalog that needs one wasn't tried yet.
    if (value.source || track) albumInfos.set(key, value);
    return value;
  }, signal);
}

export async function loadArtistBiography(artist: CatalogArtist, signal?: AbortSignal): Promise<ArtistBiography> {
  const key = artistKey(artist);
  signal?.throwIfAborted();
  const cached = artistBiographies.get(key) ?? artistProfiles.get(key);
  if (cached) return { biography: cached.biography, biographySource: cached.biographySource };
  return sharedArtistRequest(`biography:${key}`, async () => {
    const response = await fetch(`${serverBaseUrl}/api/providers/${artist.provider}/artists/${providerEntityId(artist.id, artist.provider)}/biography`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(await responseError(response));
    const value = await response.json() as ArtistBiography;
    artistBiographies.set(key, value);
    return value;
  }, signal);
}

export type DiscoverStatus = "loading" | "ready" | "insufficientHistory" | "noProviders" | "noMatches"
  | "providerUnavailable" | "databaseUnavailable" | "stateUnavailable";
export type RecommendationMix = {
  id: string;
  title: string;
  imageUrl: string | null;
  section?: string;
  artworkFallback?: boolean;
};
/** One of Ambra's own mixes, made by the server from what is listened to most. */
export type AmbraMix = { id: string; title: string; detail: string; albumImageUrls: string[] };
export type DiscoverResponse = {
  mixes: AmbraMix[];
  status: DiscoverStatus;
  refreshAfterMs: number | null;
};

/** The last answer to each recommendation request, however old. A page returned to shows it while a
 * fresh one loads, so it has the height its scroll position needs. */
let lastAnswers = new Map<string, unknown>();

async function remembered<T>(key: string, signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  // A reset while this loads leaves the answer in the old map.
  const answers = lastAnswers;
  const value = await request();
  signal.throwIfAborted();
  answers.set(key, value);
  return value;
}

export const lastDiscover = () => lastAnswers.get("ambra") as DiscoverResponse | undefined;
export const lastProviderRecommendations = (provider: StreamingProvider) => lastAnswers.get(provider) as ProviderRecommendations | undefined;
export const lastRecommendationMix = (provider: MixSource, id: string) => lastAnswers.get(`${provider}:${id}`) as Track[] | undefined;

/** The server owns taste, ranking, rotation, caching, and provider matching. */
export function loadDiscover(signal: AbortSignal): Promise<DiscoverResponse> {
  return remembered("ambra", signal, async () => {
    const value = await mixesResponse("/api/recommendations/mixes", signal, 15_000) as DiscoverResponse;
    return { ...value, mixes: value.mixes.map(mix => ({ ...mix, albumImageUrls: mix.albumImageUrls.map(serverUrl) })) };
  });
}

/** Songs from listening history and imports are already the app's own tracks; new ones come from a catalog. */
const recommendedTrack = (track: RemoteTrack | Track) =>
  "globalId" in track ? JSON.parse(fromStorage(JSON.stringify(track))) as Track : playableTrack(track);

/** New songs that suit a playlist holding these, a page at a time (see `PlaylistSuggestions`). */
export async function loadPlaylistSuggestions(songs: Track[], page: number): Promise<SuggestionPage<Track>> {
  const found = await postJson<SuggestionPage<RemoteTrack | Track>>("/api/recommendations/playlist", { songs: suggestionSeeds(songs), page }, 55_000);
  return { songs: found.songs.map(recommendedTrack), more: found.more };
}

/** Who made a mix. */
export type MixSource = "ambra" | StreamingProvider;
export type RecommendationArtwork = { imageUrl: string | null; albumImageUrls?: string[] };
export type ProviderRecommendations = { mixes: RecommendationMix[]; albums: CatalogAlbum[] };

async function mixesResponse(path: string, signal: AbortSignal, timeoutMs = 55_000) {
  const response = await fetch(`${serverBaseUrl}${path}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), cache: "no-store",
  });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json();
}
const recommendationResponse = (provider: StreamingProvider, signal: AbortSignal, suffix = "") =>
  mixesResponse(`/api/providers/${provider}/recommendations${suffix}`, signal);

// Reuse a provider row across quick Home visits, well inside its ten-minute refresh.
// Replacing the cache also isolates any outstanding responses from the old account.
let recommendations = new SearchCache<ProviderRecommendations>(60_000, 3);

function resetServiceCaches() {
  searchProviders = null;
  playbackMetadata = new SearchCache<TrackPlayback>(60_000, 100);
  catalogResponses = new SearchCache<SearchPage>();
  recommendations = new SearchCache<ProviderRecommendations>(60_000, 3);
  lastAnswers = new Map();
}

export async function loadProviderRecommendations(provider: StreamingProvider, signal: AbortSignal): Promise<ProviderRecommendations> {
  signal.throwIfAborted();
  const cache = recommendations;
  const key = `${serverBaseUrl}:${provider}`;
  const cached = hasServerConnection() && cache.get(key);
  if (cached) return cached;
  const value = await remembered<ProviderRecommendations>(provider, signal, () => recommendationResponse(provider, signal));
  if (hasServerConnection() && (value.mixes.length || value.albums.length)) cache.set(key, value);
  return value;
}

export function loadRecommendationArtwork(provider: StreamingProvider, id: string, signal: AbortSignal): Promise<RecommendationArtwork> {
  return recommendationResponse(provider, signal, `/${encodeURIComponent(id)}/artwork`);
}

export function loadRecommendationMix(provider: MixSource, id: string, signal: AbortSignal): Promise<Track[]> {
  return remembered(`${provider}:${id}`, signal, async () => {
    if (provider === "ambra") {
      const tracks: (RemoteTrack | Track)[] = await mixesResponse(`/api/recommendations/mixes/${encodeURIComponent(id)}`, signal);
      return tracks.map(recommendedTrack);
    }
    const tracks: RemoteTrack[] = await recommendationResponse(provider, signal, `/${encodeURIComponent(id)}`);
    return tracks.filter(track => track.provider === provider).map(playableTrack);
  });
}

subscribeServerConnection(() => {
  resetServiceCaches();
  for (const cache of [artistProfiles, artistAlbumPages, albumTracks, trackCredits, albumInfos, artistBiographies]) cache.clear();
  artistRequests.clear(); artworkQualityRequests.clear(); paletteRequests.clear();
});
