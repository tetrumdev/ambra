import type { Track } from "../types/music";
import { downloadUnderWay, forgetDownload, isDownloadable, jobProgress, missingDownloads, openDownloadDialog, startDownload, useDownloads } from "../utils/offlineDownloads";
import { announceShortcut } from "../utils/shortcuts";
import { ProgressRing } from "./DownloadJobs";

/** An album's or playlist's download, beside Play: starts it, shows how far it is and stops it, then marks it kept. */
export function DownloadButton({ tracks, title, disabled, className = "libraryMoreBtn" }: {
  tracks: readonly Track[]; title: string; className?: string;
  /** Not every song is known yet, so there is no telling what is missing. */
  disabled?: boolean;
}) {
  useDownloads();
  const ids = tracks.map(track => track.globalId);
  if (!disabled && !ids.some(isDownloadable)) return null;
  const missing = missingDownloads(ids);
  const job = downloadUnderWay(missing);
  const [label, act] = job ? ["Stop Downloading", () => void forgetDownload(job).catch((reason: Error) => announceShortcut(reason.message))]
    : missing.length || disabled ? ["Download", () => void startDownload(ids, title)]
    : ["Downloaded", () => openDownloadDialog(ids, title)];
  return <button type="button" className={`${className} downloadButton`} aria-label={`${label}: ${title}`} data-tooltip={label} disabled={disabled} onClick={act}>
    {job ? <ProgressRing progress={jobProgress(job)} stop />
      : missing.length || disabled ? <img src="/download.svg" alt="" aria-hidden="true" />
      : <svg className="downloadedMark" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" /><path d="M8 4.4v7M5.1 8.6L8 11.5l2.9-2.9" /></svg>}
  </button>;
}
