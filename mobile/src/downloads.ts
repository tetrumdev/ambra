import { isProviderId, providerCan } from "../../desktop/src/utils/providers";
import Constants from "expo-constants";
import * as FileSystem from "expo-file-system/legacy";
import { AppState, Platform } from "react-native";
import { useSyncExternalStore } from "react";
import type { Track } from "../../desktop/src/types/music";
import { endDownloadActivity, finishDownloadActivity, showDownloadActivity, subscribeDownloadExpiry } from "../modules/ambra-activity/src";
import { networkCall, nativeNetworkAvailable } from "../modules/ambra-network/src";
import { remoteTrack } from "../../desktop/src/utils/remoteTrack";
import { Unpaired, clientId, request } from "./client";

/**
 * Downloads, as desktop offers them (`desktop/src/utils/offlineDownloads.ts`): to the server,
 * or to any open app, this phone included. This phone keeps its downloads encrypted in the
 * native bridge, which also plays them back through a loopback address without a server.
 */

/** Each service gives the best it has at or below the chosen quality. */
export type DownloadQuality = "max" | "hiRes" | "cd" | "lossy";
export const downloadQualities: { id: DownloadQuality; label: string }[] = [
  { id: "max", label: "Highest (up to 24-bit / 192 kHz)" },
  { id: "hiRes", label: "Hi-Res (up to 24-bit / 96 kHz)" },
  { id: "cd", label: "CD (16-bit / 44.1 kHz)" },
  { id: "lossy", label: "Lossy (up to 320 kbps)" },
];

export type DownloadJob = {
  id: number;
  target: "server" | "client";
  clientId: string | null;
  targetName: string;
  quality: DownloadQuality;
  total: number;
  done: number;
  failed: number;
  current: string | null;
  error: string | null;
  finished: boolean;
};
export type DownloadClient = { id: string; name: string };

/** A song downloaded to this phone, with the loopback URLs that play it and show its cover. */
export type PhoneDownload = {
  id: string;
  provider: string;
  providerTrackId: string;
  requestedQuality: DownloadQuality;
  qualityLabel: string;
  sampleRateKHz: number | null;
  bitDepth: number | null;
  sizeBytes: number;
  metadata: import("../../desktop/src/api/server").RemoteTrack;
  url: string;
  coverUrl: string | null;
};

type Downloads = {
  phone: ReadonlyMap<string, PhoneDownload>;
  server: ReadonlySet<string>;
  /** The server's downloads kept as FLAC, which the phone plays as HLS. */
  serverFlac: ReadonlySet<string>;
  jobs: DownloadJob[];
  /** What this phone is downloading right now. */
  active: ActiveDownload | null;
  /** Held where it is, until `resumeDownloads`. */
  paused: boolean;
  /** Playlists, albums and mixes downloaded here, so Downloads lists each as one, as Qobuz does. */
  collections: DownloadedCollection[];
};

/**
 * This phone's download run: `progress` is how much of the current song has arrived (0 to 1),
 * `upcoming` the songs still to come after it, this job's and those queued behind it.
 */
export type ActiveDownload = { done: number; total: number; current: string | null; progress: number; upcoming: string[] };

/** A playlist, album or mix sent to this phone, its songs in order. */
export type DownloadedCollection = { id: string; kind: "playlist" | "album" | "mix"; title: string; trackIds: string[] };

let state: Downloads = { phone: new Map(), server: new Set(), serverFlac: new Set(), jobs: [], active: null, paused: false, collections: [] };
const listeners = new Set<() => void>();
function publish(change: Partial<Downloads>) {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const downloadsSnapshot = () => state;
export const useDownloads = () => useSyncExternalStore(subscribe, downloadsSnapshot);

/** A song from a music service, rather than a file of the listener's own. */
export const isStreaming = (id: string) => id.includes(":") && isProviderId(id.split(":", 1)[0]) && !id.startsWith("local:");
export const isDownloadable = (id: string) => providerCan(id.split(":", 1)[0], "downloads");
export const onPhone = (id: string) => state.phone.has(id);
export const onServer = (id: string) => state.server.has(id);
export const flacOnServer = (id: string) => state.serverFlac.has(id);
/** How a song row marks it: downloading now, or saved here in Hi-Res or other quality (Qobuz's check). */
export type DownloadMark = "downloading" | "hiRes" | "saved" | null;
function markOf(id: string): DownloadMark {
  if (state.active?.current === id) return "downloading";
  const entry = state.phone.get(id);
  if (!entry) return null;
  // Desktop's rule (utils/audioQuality.ts): lossy files report no bit depth.
  return (entry.bitDepth ?? 0) > 16 || (entry.bitDepth != null && (entry.sampleRateKHz ?? 0) > 48) ? "hiRes" : "saved";
}
/** Re-renders only when this song's own mark changes. */
export const useDownloadMark = (id: string) => useSyncExternalStore(subscribe, () => markOf(id));

/** This phone's loopback URL for the song, when it's downloaded here. */
export const phoneDownloadUrl = (id: string) => state.phone.get(id)?.url ?? null;

/** Whether `source` is a download's own loopback address on this phone. */
export const isPhoneDownloadUrl = (source: string) => [...state.phone.values()].some(entry => entry.url === source);

/** What the player opens for a download: a FLAC one as HLS (bridge `offline.rs`), which it can seek. */
export const phonePlayableDownload = (url: string) => /\.flac$/i.test(url) ? `${url}/playlist.m3u8` : url;

export async function refreshPhoneDownloads() {
  if (!nativeNetworkAvailable) return;
  try {
    const entries = await networkCall<PhoneDownload[]>("offline_list");
    publish({ phone: new Map(entries.map(entry => [entry.id, entry])) });
  } catch { /* Downloads are unavailable on this phone; nothing plays from them. */ }
}

export async function removePhoneDownloads(ids: string[]) {
  await networkCall("offline_remove", { ids });
  await refreshPhoneDownloads();
  // A collection with none of its songs left here is gone from Downloads too.
  const kept = state.collections.filter(collection => collection.trackIds.some(id => state.phone.has(id)));
  if (kept.length !== state.collections.length) await saveCollections(kept);
}

// Kept on this phone with its downloads, as a small file; the server knows nothing of it.
const collectionsFile = () => FileSystem.documentDirectory ? `${FileSystem.documentDirectory}downloaded-collections.json` : null;
async function saveCollections(collections: DownloadedCollection[]) {
  publish({ collections });
  const file = collectionsFile();
  if (file) await FileSystem.writeAsStringAsync(file, JSON.stringify(collections)).catch(() => {});
}
async function loadCollections() {
  const file = collectionsFile();
  if (!file) return;
  try {
    if (!(await FileSystem.getInfoAsync(file)).exists) return;
    const saved = JSON.parse(await FileSystem.readAsStringAsync(file)) as unknown;
    if (!Array.isArray(saved)) return;
    publish({ collections: saved.filter((item): item is DownloadedCollection => !!item && typeof item.id === "string" && typeof item.title === "string"
      && ["playlist", "album", "mix"].includes(item.kind) && Array.isArray(item.trackIds) && item.trackIds.every((id: unknown) => typeof id === "string")) });
  } catch { /* Unreadable: its songs still show one by one. */ }
}

/** Remembers a collection sent to this phone; sent again, it takes the newer songs. */
export function rememberCollection(collection: DownloadedCollection) {
  return saveCollections([collection, ...state.collections.filter(other => !(other.id === collection.id && other.kind === collection.kind))]);
}

let jobPoll: ReturnType<typeof setTimeout> | undefined;
export async function refreshServerDownloads() {
  clearTimeout(jobPoll);
  try {
    const body = await request<{ entries: { id: string; container?: string }[]; jobs: DownloadJob[] }>("/api/downloads", { timeoutMs: 10_000 });
    publish({ server: new Set(body.entries.map(entry => entry.id)), serverFlac: new Set(body.entries.filter(entry => entry.container === "flac").map(entry => entry.id)), jobs: body.jobs });
    if (body.jobs.some(job => !job.finished)) jobPoll = setTimeout(() => void refreshServerDownloads(), 2000);
  } catch { /* Offline: keep what was last known. */ }
}

export async function removeServerDownloads(ids: string[]) {
  await request("/api/downloads/remove", { method: "POST", body: JSON.stringify({ ids }), timeoutMs: 10_000 });
  await refreshServerDownloads();
}

export const downloadClients = (signal?: AbortSignal) => request<DownloadClient[]>("/api/downloads/clients", { signal, timeoutMs: 8000 });

export type DownloadTarget = { kind: "server" } | { kind: "clients"; clientIds: string[] };
export async function requestDownloads(tracks: Pick<Track, "globalId" | "provider" | "providerTrackId">[], quality: DownloadQuality, target: DownloadTarget) {
  const chosen = tracks.filter(track => isDownloadable(track.globalId));
  if (!chosen.length) throw new Error("None of these songs can be downloaded");
  const { jobs } = await request<{ jobs: DownloadJob[] }>("/api/downloads", {
    method: "POST",
    body: JSON.stringify({
      tracks: chosen.map(({ provider, providerTrackId }) => ({ provider, providerTrackId })),
      quality,
      target: target.kind,
      clientIds: target.kind === "clients" ? target.clientIds : [],
    }),
    timeoutMs: 15_000,
  });
  void refreshServerDownloads();
  return jobs;
}

type ClientJob = { id: number; tracks: { provider: string; providerTrackId: string }[]; quality: DownloadQuality; /** Stopped here: none of its songs still to come are fetched. */ dropped?: boolean };

/** What was sent to this phone, the one under way first. */
const queue: ClientJob[] = [];
/** The song downloading now, let go of by a pause or a stop. */
let song: AbortController | null = null;
/** Lets a paused run go on. */
let wake = () => {};
/** iOS ran out of background time: the run goes on by itself once the app is back in front. */
let heldInBackground = false;

/** Holds this phone's downloads; the song under way starts over when they go on. */
export function pauseDownloads() {
  if (!state.active || state.paused) return;
  publish({ paused: true });
  song?.abort();
  void endDownloadActivity();
}
export function resumeDownloads() {
  heldInBackground = false;
  if (!state.paused) return;
  publish({ paused: false });
  wake();
}
/** Stops everything still to come to this phone. What's saved stays. */
export function stopDownloads() {
  for (const job of queue) job.dropped = true;
  song?.abort();
  heldInBackground = false;
  publish({ paused: false });
  wake();
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

const QUALITY_RANK: Record<DownloadQuality, number> = { lossy: 0, cd: 1, hiRes: 2, max: 3 };

/** Downloads one song in the native bridge and waits until it's saved or has failed; false when let go of first. */
async function downloadOne(track: ClientJob["tracks"][number], quality: DownloadQuality, signal: AbortSignal, onProgress: (fraction: number) => void) {
  const { id } = await networkCall<{ id: string }>("offline_download", { provider: track.provider, providerTrackId: track.providerTrackId, quality });
  while (!signal.aborted) {
    await pause(500, signal);
    const job = (await networkCall<Record<string, { state: string; error: string | null; received?: number; expected?: number | null }>>("offline_jobs"))[id];
    if (!job || job.state === "done") return true;
    if (job.state === "failed") throw new Error(job.error ?? "The download failed");
    // An older bridge reports no bytes: the song then simply fills when it's saved.
    if (job.expected) onProgress(Math.min(1, (job.received ?? 0) / job.expected));
  }
  await networkCall("offline_cancel", { id }).catch(() => {});
  return false;
}

/**
 * While the app is open and paired, this phone can be chosen to download to, like any
 * desktop app. Its long poll is what tells the server it's open.
 */
export function followPhoneDownloads(): () => void {
  const abort = new AbortController();
  let working = false;
  abort.signal.addEventListener("abort", () => { stopDownloads(); }, { once: true });
  const expiry = subscribeDownloadExpiry(({ resumes }) => { if (!state.active || state.paused) return; pauseDownloads(); heldInBackground = resumes; });
  const front = AppState.addEventListener("change", next => { if (next === "active" && heldInBackground) resumeDownloads(); });
  void refreshPhoneDownloads();
  void refreshServerDownloads();

  const work = async (id: string) => {
    if (working) return;
    working = true;
    /** Songs dealt with by the run's earlier jobs, and by the whole run once it's over. */
    let before = 0, ran = 0;
    try {
      while (queue.length && !abort.signal.aborted) {
        const job = queue[0];
        let done = 0, failed = 0, error: string | null = null;
        const ids = job.tracks.map(track => `${track.provider}:${track.providerTrackId}`);
        const later = () => queue.slice(1).flatMap(next => next.tracks.map(track => `${track.provider}:${track.providerTrackId}`));
        // The Dynamic Island follows the whole run; it ends once nothing is left to download.
        const showActivity = (progress: number) => { ran = before + job.tracks.length; void showDownloadActivity(before + done + failed, ran + later().length, progress); };
        const report = (current: string | null, finished: boolean) => {
          publish({ active: finished || !current ? null : { done: done + failed, total: job.tracks.length, current, progress: 0, upcoming: [...ids.slice(ids.indexOf(current) + 1), ...later()] } });
          if (!finished) showActivity(0);
          void request(`/api/downloads/clients/${id}/progress`, {
            method: "POST", body: JSON.stringify({ jobId: job.id, done, failed, current, error, finished }), timeoutMs: 10_000,
          }).catch(() => {});
        };
        for (let at = 0; at < job.tracks.length && !job.dropped;) {
          if (state.paused) { await new Promise<void>(resolve => { wake = resolve; }); continue; }
          const track = job.tracks[at];
          const id = ids[at];
          // Already here at this quality or better (a playlist sent again): never downloaded twice.
          const saved = state.phone.get(id);
          if (saved && QUALITY_RANK[saved.requestedQuality] >= QUALITY_RANK[job.quality]) { done++; at++; continue; }
          report(id, false);
          const progress = (fraction: number) => {
            if (state.paused || state.active?.current !== id) return;
            publish({ active: { ...state.active, progress: fraction } });
            showActivity(fraction);
          };
          song = new AbortController();
          try { if (await downloadOne(track, job.quality, song.signal, progress)) { done++; at++; } }
          catch (reason) { failed++; at++; error = reason instanceof Error ? reason.message : String(reason); }
          song = null;
          await refreshPhoneDownloads();
        }
        before += job.tracks.length;
        const at = queue.indexOf(job);
        if (at >= 0) queue.splice(at, 1);
        if (job.dropped) ran = 0;
        report(null, true);
      }
    } finally {
      working = false;
      if (ran) void finishDownloadActivity(ran); else void endDownloadActivity();
    }
  };

  void (async () => {
    if (!nativeNetworkAvailable) return;
    const id = await clientId();
    const name = (Constants.deviceName || (Platform.OS === "ios" ? "iPhone" : "Android phone")).slice(0, 64);
    // Jobs received, confirmed on the next poll; the server sends unconfirmed ones again.
    const seen = new Set<number>();
    let received: number[] = [];
    while (!abort.signal.aborted) {
      try {
        const jobs = await request<ClientJob[]>(`/api/downloads/clients/${id}/jobs?wait=25&ack=${received.join(",")}&name=${encodeURIComponent(name)}`, { signal: abort.signal, timeoutMs: 40_000 });
        received = jobs.map(job => job.id);
        const fresh = jobs.filter(job => !seen.has(job.id));
        for (const job of fresh) seen.add(job.id);
        if (fresh.length) { queue.push(...fresh); void work(id); }
      } catch (error) {
        if (error instanceof Unpaired || abort.signal.aborted) return;
        await pause(5000, abort.signal);
      }
    }
  })();
  return () => { abort.abort(); expiry(); front.remove(); };
}

/** Opens this phone's downloads at startup, before any server connection. */
export async function startPhoneDownloads() {
  if (!nativeNetworkAvailable) return;
  await networkCall("offline_open").catch(() => {});
  await Promise.all([refreshPhoneDownloads(), loadCollections()]);
}

/** This phone's copy of the song a server media URL plays, when it has one. */
export function phoneUrlForSource(source: string): string | null {
  const path = source.slice(Math.max(0, source.indexOf("/api/"))).split(/[?#]/)[0];
  const match = /^\/api\/providers\/([^/]+)\/tracks\/([^/]+)\//.exec(path) ?? /^\/api\/downloads\/play\/([^/]+)\/([^/]+)$/.exec(path);
  return match ? phoneDownloadUrl(`${match[1]}:${decodeURIComponent(match[2])}`) : null;
}

/** A phone download as the app shows it, with its saved cover, for use without a server. */
export function phoneTrack(entry: PhoneDownload): Track {
  const track = remoteTrack(entry.metadata, path => path);
  return {
    ...track,
    audio: entry.url,
    quality: entry.qualityLabel,
    ...(entry.coverUrl ? { cover: entry.coverUrl, nativeCover: entry.coverUrl, fullCover: entry.coverUrl } : {}),
  };
}
