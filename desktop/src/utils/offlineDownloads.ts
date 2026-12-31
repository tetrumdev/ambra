import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useMemo, useSyncExternalStore } from "react";
import type { RemoteTrack } from "../api/server";
import { getServerConnection, isFriend, serverBaseUrl, serverConnectionSignal, subscribeServerConnection } from "../api/serverConnection";
import type { GlobalTrackId, Track } from "../types/music";
import { providerCan } from "./providers";
import { getPersistentItem, setPersistentItem } from "./persistentStorage";
import { remoteTrack } from "./remoteTrack";
import { announceShortcut } from "./shortcuts";

/**
 * Songs downloaded to this device (played from their encrypted copies, without a server)
 * and to the server (played from its copy, without their service). `server/src/api/downloads.rs`
 * and `src-tauri/src/downloads.rs` keep them.
 */

/** Each service gives the best it has at or below the chosen quality. */
export type DownloadQuality = "max" | "hiRes" | "cd" | "lossy";
export const downloadQualities: { id: DownloadQuality; label: string }[] = [
  { id: "max", label: "Highest (up to 24-bit / 192 kHz)" },
  { id: "hiRes", label: "Hi-Res (up to 24-bit / 96 kHz)" },
  { id: "cd", label: "CD (16-bit / 44.1 kHz)" },
  { id: "lossy", label: "Lossy (up to 320 kbps)" },
];

export type DownloadEntry = {
  id: GlobalTrackId;
  provider: string;
  providerTrackId: string;
  container: string;
  requestedQuality: DownloadQuality;
  qualityLabel: string;
  sampleRateKHz: number | null;
  bitDepth: number | null;
  sizeBytes: number;
  downloadedAt: number;
  metadata: RemoteTrack;
  /** This device's player source (`ambra-offline:…`); absent for the server's copies. */
  source?: string;
  coverPath?: string | null;
};

export type DownloadJob = {
  id: number;
  /** What was chosen, such as an album's name; absent from an older app or server. */
  title?: string | null;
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
  createdAt: number;
  /** How much of the current song has arrived, 0 to 1: known for this device's own downloads. */
  song?: number;
  /** The songs asked for: known for downloads begun in this app. */
  trackIds?: GlobalTrackId[];
};

export type DownloadClient = { id: string; name: string };

/** Where the Downloads page looks. */
export type DownloadPlace = "here" | "server";

type DownloadState = {
  local: ReadonlyMap<GlobalTrackId, DownloadEntry>;
  server: ReadonlySet<GlobalTrackId>;
  /** The server's copies, for listing them; replaced only when `server` changes. */
  serverEntries: readonly DownloadEntry[];
  jobs: DownloadJob[];
  /** The place picked on the Downloads page, kept while the app is open. */
  place: DownloadPlace | null;
};

let state: DownloadState = { local: new Map(), server: new Set(), serverEntries: [], jobs: [], place: null };
const listeners = new Set<() => void>();

function sameDownloads(previous: ReadonlySet<GlobalTrackId>, next: ReadonlySet<GlobalTrackId>) {
  if (previous.size !== next.size) return false;
  for (const id of next) if (!previous.has(id)) return false;
  return true;
}

/** This device's own download as it arrives, ahead of what the server has heard. */
let live: { jobId: number } & Pick<DownloadJob, "done" | "failed" | "current" | "error" | "finished" | "song"> | null = null;
type StartedJob = { title?: string; trackIds: GlobalTrackId[] };
const memoryKey = "ambra.started-downloads.v1";
/** Stopped or dismissed here, so not shown again even while the server still lists them. */
let forgotten = new Set<number>();
/** The downloads begun in this app. An older server doesn't name a job, and none says which songs are in it. */
let startedJobs = new Map<number, StartedJob>();
let remembered = false;

function recall() {
  if (remembered) return;
  remembered = true;
  try {
    const saved = JSON.parse(getPersistentItem(memoryKey) ?? "null") as { started: [number, StartedJob][]; forgotten: number[] } | null;
    if (!saved) return;
    startedJobs = new Map(saved.started);
    forgotten = new Set(saved.forgotten);
  } catch { /* Unreadable or no storage: start over. */ }
}

/** Kept across restarts; the server itself lists no more than its latest jobs. */
function remember() {
  startedJobs = new Map([...startedJobs].slice(-20));
  forgotten = new Set([...forgotten].slice(-200));
  try { setPersistentItem(memoryKey, JSON.stringify({ started: [...startedJobs], forgotten: [...forgotten] })); }
  catch { /* No room or no storage: kept while the app is open. */ }
}

const thisClient = () => isTauri() ? getServerConnection()?.clientId ?? null : null;

function currentJobs(jobs: DownloadJob[]) {
  recall();
  // What another device downloads for itself is shown there.
  return jobs.filter(job => !forgotten.has(job.id) && (job.target !== "client" || job.clientId === thisClient() || startedJobs.has(job.id))).map(job => {
    const begun = startedJobs.get(job.id);
    if (begun) job = { ...job, title: job.title ?? begun.title, trackIds: begun.trackIds };
    if (job.id !== live?.jobId) return job;
    const { jobId: _, ...progress } = live;
    return { ...job, ...progress };
  });
}

function publish(next: Partial<DownloadState>) {
  // Job progress can change without changing which tracks are playable.
  if (next.server && sameDownloads(state.server, next.server)) {
    next.server = state.server;
    next.serverEntries = state.serverEntries;
  }
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLocalDownloads() {
  return useSyncExternalStore(subscribe, () => state.local);
}

export function useServerDownloads() {
  return useSyncExternalStore(subscribe, () => state.server);
}

export function useDownloadJobs() {
  return useSyncExternalStore(subscribe, () => state.jobs);
}

/** How far a job has come, 0 to 1. */
export function jobProgress(job: DownloadJob) {
  return Math.min(1, (job.done + job.failed + (job.finished ? 0 : job.song ?? 0)) / Math.max(1, job.total));
}

export function jobName(job: DownloadJob) {
  return job.title ?? `${job.total} ${job.total === 1 ? "song" : "songs"}`;
}

/** The place picked, else the one with songs in it. A browser keeps none itself. */
function shownPlace(): DownloadPlace {
  if (!isTauri()) return "server";
  return state.place ?? (state.local.size || !state.server.size ? "here" : "server");
}

export function useDownloadPlace() {
  return useSyncExternalStore(subscribe, shownPlace);
}

export function chooseDownloadPlace(place: DownloadPlace) {
  publish({ place });
}

/** The songs in the place the Downloads page shows, newest first, and the room they take. */
export function useShownDownloads(): { tracks: Track[]; sizeBytes: number } {
  const place = useDownloadPlace();
  const local = useLocalDownloads();
  const server = useSyncExternalStore(subscribe, () => state.serverEntries);
  return useMemo(() => {
    const entries = place === "here" ? [...local.values()] : [...server];
    return {
      tracks: entries.sort((left, right) => right.downloadedAt - left.downloadedAt).map(offlineTrack),
      sizeBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
    };
  }, [place, local, server]);
}

export function formatSize(bytes: number) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** Every downloaded song, on this device or the server. */
export function useDownloadedTracks(): Track[] {
  const local = useLocalDownloads();
  const server = useSyncExternalStore(subscribe, () => state.serverEntries);
  return useMemo(() => {
    const entries = new Map<GlobalTrackId, DownloadEntry>();
    for (const entry of [...server, ...local.values()]) entries.set(entry.id, entry);
    return [...entries.values()].map(offlineTrack);
  }, [local, server]);
}

/** This device's player source for the song, when it's downloaded here. */
export function offlineSource(id: GlobalTrackId): string | null {
  return state.local.get(id)?.source ?? null;
}

export function isDownloadedOnServer(id: GlobalTrackId) {
  return state.server.has(id);
}

/** Whether a job's place has the song. Another device's songs aren't known here. */
export function hasSong(job: Pick<DownloadJob, "target" | "clientId">, id: GlobalTrackId) {
  return job.target === "server" ? isDownloadedOnServer(id) : job.clientId === thisClient() && offlineSource(id) !== null;
}

/** Where Download keeps songs: this computer, or the server for a browser, which keeps none itself. */
const ownPlace = (): DownloadPlace => isTauri() ? "here" : "server";
const jobPlace = (place: DownloadPlace) => place === "here" ? { target: "client" as const, clientId: thisClient() } : { target: "server" as const, clientId: null };

/** The songs Download would still bring to `at`. */
export function missingDownloads(ids: GlobalTrackId[], at = ownPlace()) {
  return ids.filter(id => isDownloadable(id) && !hasSong(jobPlace(at), id));
}

/** The download under way that brings all of these songs to `at`. */
export function downloadUnderWay(ids: GlobalTrackId[], at = ownPlace()) {
  const place = jobPlace(at);
  return ids.length ? state.jobs.find(job => {
    if (job.finished || job.target !== place.target || job.clientId !== place.clientId || !job.trackIds) return false;
    const coming = new Set(job.trackIds);
    return ids.every(id => coming.has(id));
  }) : undefined;
}

/** Re-renders with anything about downloads, for `missingDownloads` and `downloadUnderWay`. */
export function useDownloads() {
  useSyncExternalStore(subscribe, () => state);
}

/** Only songs from a streaming service can be downloaded; device files already are local. */
export function isDownloadable(id: GlobalTrackId) {
  return !isFriend() && providerCan(id.split(":", 1)[0], "downloads");
}

/** A downloaded song as the app shows it, with its saved cover, for use without a server. */
export function offlineTrack(entry: DownloadEntry): Track {
  const track = remoteTrack(entry.metadata, path => `${serverBaseUrl}${path}`);
  const cover = entry.coverPath ? convertFileSrc(entry.coverPath) : null;
  return {
    ...track,
    quality: entry.qualityLabel,
    maximumSamplingRateKHz: entry.sampleRateKHz ?? track.maximumSamplingRateKHz,
    maximumBitDepth: entry.bitDepth ?? track.maximumBitDepth,
    ...(cover ? { cover, nativeCover: cover } : {}),
  };
}

export async function refreshLocalDownloads() {
  if (!isTauri()) return;
  try {
    const entries = await invoke<DownloadEntry[]>("offline_downloads");
    publish({ local: new Map(entries.map(entry => [entry.id, entry])) });
  } catch { /* Downloads are unavailable on this device; nothing plays from them. */ }
}

let jobPoll: ReturnType<typeof setTimeout> | undefined;
let downloadRefresh = 0;

export async function refreshServerDownloads() {
  const refresh = ++downloadRefresh;
  const connectionSignal = serverConnectionSignal();
  clearTimeout(jobPoll);
  if (isFriend() || (!getServerConnection()?.server && isTauri())) {
    publish({ server: new Set(), serverEntries: [], jobs: [] });
    return;
  }
  try {
    const response = await fetch(`${serverBaseUrl}/api/downloads`, {
      cache: "no-store",
      signal: AbortSignal.any([connectionSignal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) return;
    const body = await response.json() as { entries: DownloadEntry[]; jobs: DownloadJob[] };
    if (connectionSignal.aborted || refresh !== downloadRefresh) return;
    publish({ server: new Set(body.entries.map(entry => entry.id)), serverEntries: body.entries, jobs: currentJobs(body.jobs) });
  } catch { /* Offline: keep what was last known. */ }
  finally {
    // Keep following jobs through brief outages, and discover downloads started
    // from other apps even while this app's download picker is closed.
    if (started && refresh === downloadRefresh) {
      jobPoll = setTimeout(() => void refreshServerDownloads(), state.jobs.some(job => !job.finished) ? 2000 : 15_000);
    }
  }
}

let started = false;
/** Loads what's downloaded and follows changes; call once at startup. */
export function startDownloads() {
  if (started) return;
  started = true;
  void refreshLocalDownloads();
  void refreshServerDownloads();
  if (isTauri()) {
    void listen("offline-downloads-changed", () => void refreshLocalDownloads());
    void listen<NonNullable<typeof live>>("offline-download-progress", ({ payload }) => {
      live = payload;
      if (state.jobs.some(job => job.id === payload.jobId)) publish({ jobs: currentJobs(state.jobs) });
      // Started from another device, so this is the first this app hears of it.
      else if (!payload.finished && !forgotten.has(payload.jobId)) void refreshServerDownloads();
    });
  }
  subscribeServerConnection(() => void refreshServerDownloads());
}

async function errorMessage(response: Response) {
  const body = await response.json().catch(() => null) as { error?: string } | null;
  return body?.error ?? `The server answered ${response.status}`;
}

/** The apps open on this server right now, which can be chosen to download to. */
export async function downloadClients(signal?: AbortSignal): Promise<DownloadClient[]> {
  const response = await fetch(`${serverBaseUrl}/api/downloads/clients`, {
    cache: "no-store",
    signal: AbortSignal.any([serverConnectionSignal(), AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  return response.json();
}

export type DownloadTarget = { kind: "server" } | { kind: "clients"; clientIds: string[] };

export async function requestDownloads(trackIds: GlobalTrackId[], quality: DownloadQuality, target: DownloadTarget, title?: string): Promise<DownloadJob[]> {
  const tracks = trackIds.filter(isDownloadable).map(id => {
    const separator = id.indexOf(":");
    return { provider: id.slice(0, separator), providerTrackId: id.slice(separator + 1) };
  });
  if (!tracks.length) throw new Error("None of these songs can be downloaded");
  const response = await fetch(`${serverBaseUrl}/api/downloads`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tracks,
      quality,
      target: target.kind,
      clientIds: target.kind === "clients" ? target.clientIds : [],
      title,
    }),
    signal: AbortSignal.any([serverConnectionSignal(), AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  const { jobs } = await response.json() as { jobs: DownloadJob[] };
  const begun = { title, trackIds: tracks.map(track => `${track.provider}:${track.providerTrackId}`) };
  recall();
  for (const job of jobs) startedJobs.set(job.id, begun);
  remember();
  publish({ jobs: currentJobs([...state.jobs.filter(existing => !jobs.some(job => job.id === existing.id)), ...jobs]) });
  void refreshServerDownloads();
  return jobs;
}

const choiceKey = "ambra.download-choice.v1";
export type DownloadChoice = { quality: DownloadQuality; here: boolean; server: boolean };

/** What was picked last time. Other devices come and go, so they're picked afresh. */
export function lastDownloadChoice(): DownloadChoice {
  try {
    const saved = JSON.parse(getPersistentItem(choiceKey) ?? "null") as Partial<DownloadChoice> | null;
    if (saved && downloadQualities.some(({ id }) => id === saved.quality)) {
      return { quality: saved.quality!, here: saved.here === true, server: saved.server === true };
    }
  } catch { /* Unreadable: start over. */ }
  return { quality: "max", here: true, server: !isTauri() };
}

export function rememberDownloadChoice(choice: DownloadChoice) {
  setPersistentItem(choiceKey, JSON.stringify(choice));
}

export const needsServer = () => {
  const connection = getServerConnection();
  return !!connection && !connection.server;
};

/** Downloads the songs not at `at` yet, at the quality picked last, without asking anything. */
export async function startDownload(ids: GlobalTrackId[], title?: string, at = ownPlace()) {
  const missing = missingDownloads([...new Set(ids)], at);
  const place = jobPlace(at);
  if (needsServer()) announceShortcut("Connect to a server to download");
  else if (!missing.length) announceShortcut("Already downloaded");
  else if (downloadUnderWay(missing, at)) announceShortcut("Already downloading");
  else try {
    const [job] = await requestDownloads(missing, lastDownloadChoice().quality,
      place.clientId ? { kind: "clients", clientIds: [place.clientId] } : { kind: "server" }, title);
    announceShortcut(`Downloading ${title ?? jobName(job)}`);
  } catch (reason) {
    announceShortcut(reason instanceof Error ? reason.message : String(reason));
  }
}

/** Asks something of one job. False when the server is too old to know how. */
async function askJob(job: DownloadJob, action: "forget" | "retry") {
  const response = await fetch(`${serverBaseUrl}/api/downloads/jobs/${job.id}/${action}`, {
    method: "POST",
    signal: AbortSignal.any([serverConnectionSignal(), AbortSignal.timeout(10_000)]),
  });
  if (response.status === 404 || response.status === 405) return null;
  if (!response.ok) throw new Error(await errorMessage(response));
  return response;
}

/** Stops a download, or clears one that ended. Songs it already saved stay. */
export async function forgetDownload(job: DownloadJob) {
  const here = job.clientId !== null && job.clientId === thisClient();
  forgotten.add(job.id);
  remember();
  publish({ jobs: currentJobs(state.jobs) });
  if (here && !job.finished) await invoke("stop_offline_download", { jobId: job.id }).catch(() => {});
  const known = await askJob(job, "forget").catch(() => null);
  if (known || here || job.finished) return;
  // It is still going, so it can't stay hidden.
  forgotten.delete(job.id);
  remember();
  await refreshServerDownloads();
  throw new Error("Couldn’t stop the download");
}

/** An older server, which names no job, can't try one again; this app can when it knows the songs. */
export const canRetry = (job: DownloadJob) => job.title !== undefined || job.trackIds !== undefined;

/** Tries a finished job's missing songs again. */
export async function retryDownload(job: DownloadJob) {
  const response = await askJob(job, "retry");
  if (!response) {
    if (!job.trackIds) throw new Error("Couldn’t try again. Download the songs from their own page instead.");
    const missing = job.trackIds.filter(id => !hasSong(job, id));
    await requestDownloads(missing.length ? missing : job.trackIds, job.quality,
      job.clientId ? { kind: "clients", clientIds: [job.clientId] } : { kind: "server" }, job.title ?? undefined);
    return forgetDownload(job);
  }
  const { jobs } = await response.json() as { jobs: DownloadJob[] };
  if (job.trackIds) for (const again of jobs) startedJobs.set(again.id, { title: job.title ?? undefined, trackIds: job.trackIds });
  forgotten.add(job.id);
  remember();
  publish({ jobs: currentJobs([...state.jobs, ...jobs]) });
  void refreshServerDownloads();
}

export async function removeLocalDownloads(ids: GlobalTrackId[]) {
  await invoke("remove_offline_downloads", { ids });
  await refreshLocalDownloads();
}

export async function removeServerDownloads(ids: GlobalTrackId[]) {
  const response = await fetch(`${serverBaseUrl}/api/downloads/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
    signal: AbortSignal.any([serverConnectionSignal(), AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  await refreshServerDownloads();
}

type DialogRequest = { trackIds: GlobalTrackId[]; title?: string };
let dialogRequest: DialogRequest | null = null;
const dialogListeners = new Set<() => void>();

/** Asks where to download these songs. `title` names them, such as an album's; a song's menu may not know it. */
export function openDownloadDialog(trackIds: GlobalTrackId[], title?: string) {
  dialogRequest = { trackIds: [...new Set(trackIds.filter(isDownloadable))], title };
  for (const listener of dialogListeners) listener();
}

export function closeDownloadDialog(expected?: DialogRequest) {
  if (expected && dialogRequest !== expected) return;
  dialogRequest = null;
  for (const listener of dialogListeners) listener();
}

export function useDownloadDialogRequest() {
  return useSyncExternalStore(listener => {
    dialogListeners.add(listener);
    return () => { dialogListeners.delete(listener); };
  }, () => dialogRequest);
}
