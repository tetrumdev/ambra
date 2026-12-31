import { useMemo, useState, type CSSProperties } from "react";
import { getServerConnection } from "../api/serverConnection";
import { IconButton } from "../design-system/IconButton";
import type { Track } from "../types/music";
import { canRetry, forgetDownload, hasSong, jobName, jobProgress, retryDownload, useDownloadedTracks, useDownloadJobs, type DownloadJob } from "../utils/offlineDownloads";
import { announceShortcut } from "../utils/shortcuts";
import { TrackArtwork } from "./TrackArtwork";
import "./DownloadJobs.css";

export function ProgressRing({ progress, stop }: { progress: number; stop?: boolean }) {
  return <svg className="progressRing" viewBox="0 0 16 16" aria-hidden="true" style={{ "--download-progress": progress } as CSSProperties}>
    <circle cx="8" cy="8" r="6.5" />
    <circle cx="8" cy="8" r="6.5" pathLength={1} />
    {stop && <rect x="5.6" y="5.6" width="4.8" height="4.8" rx="1" />}
  </svg>;
}

/** How far the downloads under way have come, beside the page that lists them. Nothing when idle. */
export function DownloadRing() {
  const active = useDownloadJobs().filter(job => !job.finished);
  if (!active.length) return null;
  const total = active.reduce((sum, job) => sum + job.total, 0);
  const progress = active.reduce((sum, job) => sum + jobProgress(job) * job.total, 0) / Math.max(1, total);
  const done = active.reduce((sum, job) => sum + job.done + job.failed, 0);
  return <span className="downloadRing" role="progressbar" aria-label="Downloading"
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} data-tooltip={`Downloading ${done} of ${total}`}>
    <ProgressRing progress={progress} />
  </span>;
}

/** Why songs failed, for a listener. The error itself is in the tooltip. */
function reasonFor(error: string) {
  if (/connect|network|request|timed? ?out|reset|dns|stalled|decoding/i.test(error)) return "The connection dropped";
  return error.length <= 80 && !/: |[{}<>]/.test(error) ? error : "The service refused";
}

function failure(job: DownloadJob, songs: ReadonlyMap<string, Track>) {
  const names = job.trackIds && (job.target === "server" || job.clientId === getServerConnection()?.clientId)
    ? job.trackIds.filter(id => !hasSong(job, id)).map(id => songs.get(id)?.name) : [];
  const which = job.total > 1 && names.length === job.failed && names.length <= 2 && names.every(Boolean) ? names.join(" and ")
    : job.failed < job.total ? `${job.failed} of ${job.total} songs` : job.total === 1 ? "The song" : "The songs";
  return `${which} couldn’t be downloaded`;
}

function place(job: DownloadJob) {
  return job.target === "server" ? "the server" : job.clientId === getServerConnection()?.clientId ? null : job.targetName;
}

const waiting = (job: DownloadJob) => !job.finished && !job.current && !job.done && !job.failed;

function DownloadJobRow({ job, songs }: { job: DownloadJob; songs: ReadonlyMap<string, Track> }) {
  const [busy, setBusy] = useState(false);
  const act = async (action: (job: DownloadJob) => Promise<void>) => {
    setBusy(true);
    try { await action(job); }
    catch (reason) { announceShortcut(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const where = place(job);
  const current = job.current ? songs.get(job.current) : undefined;
  // One cover for the whole job, so an album's doesn't change with every song.
  const cover = songs.get(job.trackIds?.find(id => songs.has(id)) ?? "") ?? current;
  const text = (job.finished
    ? [failure(job, songs), job.error && reasonFor(job.error)]
    : waiting(job) ? [`Waiting${where ? ` for ${where}` : ""}`, job.total > 1 && `${job.total} songs`]
    : [
      job.total > 1 ? `${job.done + job.failed} of ${job.total}${where ? ` to ${where}` : ""}` : `Downloading${where ? ` to ${where}` : ""}`,
      current && current.name !== jobName(job) && current.name,
      job.failed > 0 && `${job.failed} failed`,
    ]).filter(Boolean).join(" · ");
  return <li className="downloadJob" data-failed={job.finished || undefined}>
    <span className="downloadJobCover" data-covered={cover ? "" : undefined}>
      {cover && <TrackArtwork track={cover} alt="" holdPrevious />}
      {job.finished ? !cover && <img className="downloadJobIcon" src="/download.svg" alt="" /> : <ProgressRing progress={jobProgress(job)} />}
    </span>
    <span className="downloadJobText">
      <strong>{jobName(job)}</strong>
      <span data-tooltip={job.finished && job.error || text} data-tooltip-overflow={job.finished && job.error ? undefined : ""}>{text}</span>
    </span>
    {job.finished && canRetry(job) && <button type="button" className="uiButton" disabled={busy} onClick={() => void act(retryDownload)}>Try Again</button>}
    <IconButton icon="/x.svg" label={`${job.finished ? "Dismiss" : "Stop downloading"} ${jobName(job)}`} disabled={busy} onClick={() => void act(forgetDownload)} />
  </li>;
}

const SHOWN = 4;

/** This app's downloads under way, and those that need another try, at the top of the Downloads page. */
export function DownloadJobs({ tracks }: { tracks: readonly Track[] }) {
  const all = useDownloadJobs();
  const downloaded = useDownloadedTracks();
  const [open, setOpen] = useState(false);
  const songs = useMemo(() => new Map([...downloaded, ...tracks].map(track => [track.globalId, track])), [downloaded, tracks]);
  // What is happening comes first, then what needs an answer, then what only waits its turn.
  const rank = (job: DownloadJob) => job.finished ? 1 : waiting(job) ? 2 : 0;
  const jobs = all.filter(job => !job.finished || job.failed > 0).sort((left, right) => rank(left) - rank(right));
  if (!jobs.length) return null;
  const more = jobs.length - SHOWN;
  return <section className="downloadJobs" aria-label="Downloading">
    <ul>{(open ? jobs : jobs.slice(0, SHOWN)).map(job => <DownloadJobRow key={job.id} job={job} songs={songs} />)}</ul>
    {more > 0 && <button type="button" className="downloadJobsMore" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show fewer" : `Show ${more} more`}</button>}
  </section>;
}
