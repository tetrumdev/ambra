import { playableTrack, serverBaseUrl, type RemoteTrack, type StreamingProvider } from "./server";
import { serverUrl } from "./serverConnection";
import type { Track } from "../types/music";

export type ServicePlaylist = {
  id: string;
  name: string;
  editable: boolean;
  trackCount: number;
  /** The cover: one image, or up to four that tile. A path starting /api/ is a cover the server keeps. */
  artwork?: string[];
};

/** A playlist cover's address, with the server's own covers on this server. */
export const playlistArtworkUrl = (url: string) => url.startsWith("/api/") ? serverUrl(url) : url;
export type ServicePlaylistContents = {
  playlist: ServicePlaylist;
  entries: { id: string; trackId: string }[];
  revision: string;
  tracks: Track[];
  unavailableCount: number;
};

async function request(provider: StreamingProvider, id?: string, init?: RequestInit) {
  const response = await fetch(`${serverBaseUrl}/api/providers/${provider}/playlists${id ? `/${encodeURIComponent(id)}` : ""}`, {
    ...init,
    cache: "no-store",
    signal: init?.signal ?? AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `Playlist sync failed (HTTP ${response.status}).`);
  }
  return response.json();
}

export async function servicePlaylists(provider: StreamingProvider, signal?: AbortSignal): Promise<ServicePlaylist[]> {
  return request(provider, undefined, { signal });
}

export async function servicePlaylistContents(provider: StreamingProvider, id: string, signal?: AbortSignal): Promise<ServicePlaylistContents> {
  const result = await request(provider, id, { signal }) as Omit<ServicePlaylistContents, "tracks"> & { tracks: RemoteTrack[] };
  return { ...result, tracks: result.tracks.map(playableTrack) };
}

export async function changeServicePlaylist(provider: StreamingProvider, id: string, change: { action: "add"; track: Track } | { action: "remove"; trackIds: string[]; revision: string } | { action: "reorder"; trackIds: string[]; revision: string } | { action: "rename"; name: string }): Promise<void> {
  await request(provider, id, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
}

/**
 * Sets a playlist's cover from a JPEG or PNG, or with `null` puts the service's own back. Spotify
 * keeps the cover itself; for the others the server keeps it.
 */
export async function setServicePlaylistCover(provider: StreamingProvider, id: string, image: Blob | null): Promise<void> {
  let body: string | undefined;
  if (image) {
    const bytes = new Uint8Array(await image.arrayBuffer());
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    body = JSON.stringify({ image: btoa(binary) });
  }
  const response = await fetch(`${serverBaseUrl}/api/providers/${provider}/playlists/${encodeURIComponent(id)}/cover`, {
    method: image ? "PUT" : "DELETE",
    headers: image ? { "Content-Type": "application/json" } : undefined,
    body,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(failure?.error ?? `The cover couldn't be changed (HTTP ${response.status}).`);
  }
}

export async function deleteServicePlaylist(provider: StreamingProvider, id: string): Promise<void> {
  await request(provider, id, { method: "DELETE" });
}
