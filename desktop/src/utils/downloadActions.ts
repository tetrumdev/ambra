import { isTauri } from "@tauri-apps/api/core";
import { serverOnline } from "../api/serverConnection";
import type { TrackCollectionAction } from "../components/TrackCollectionMenu";
import { isDownloadable, isDownloadedOnServer, missingDownloads, offlineSource, openDownloadDialog, removeLocalDownloads, removeServerDownloads, startDownload } from "./offlineDownloads";
import { announceShortcut } from "./shortcuts";

const removal = (label: string, remove: (ids: string[]) => Promise<void>, ids: string[]): TrackCollectionAction => ({
  label, icon: "/delete.svg", group: "remove",
  onSelect: () => void remove(ids).catch(() => announceShortcut("Couldn’t remove the download")),
});

/**
 * A menu's downloads, gathered in one submenu: to each place that misses any song, to a place and
 * quality that are asked for, and out of each place that has some. Songs whose service is away
 * (`available` false) can only be removed.
 */
export function downloadActions(ids: string[], title?: string, available = true): TrackCollectionAction[] {
  const download = { icon: "/download.svg" };
  const here = ids.filter(id => offlineSource(id));
  const onServer = serverOnline ? ids.filter(isDownloadedOnServer) : [];
  const submenu: TrackCollectionAction[] = [
    ...(available && ids.some(isDownloadable) ? [
      ...(isTauri() && missingDownloads(ids, "here").length ? [{ ...download, label: "Download to This Computer", onSelect: () => void startDownload(ids, title, "here") }] : []),
      ...(serverOnline && missingDownloads(ids, "server").length ? [{ ...download, label: "Download to Server", onSelect: () => void startDownload(ids, title, "server") }] : []),
      { ...download, label: "Download To…", onSelect: () => openDownloadDialog(ids, title) },
    ] : []),
    ...(here.length ? [removal("Remove from This Computer", removeLocalDownloads, here)] : []),
    ...(onServer.length ? [removal("Remove from Server", removeServerDownloads, onServer)] : []),
  ];
  return submenu.length ? [{ ...download, label: "Manage Downloads", group: "download", submenu }] : [];
}
