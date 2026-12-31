import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getServerConnection, subscribeServerConnection } from "../api/serverConnection";
import { Dialog } from "../design-system/Dialog";
import { Dropdown } from "../design-system/Dropdown";
import { closeDialog, openDialog } from "../utils/dialogs";
import {
  closeDownloadDialog,
  downloadClients,
  downloadQualities,
  isDownloadedOnServer,
  jobName,
  lastDownloadChoice,
  offlineSource,
  rememberDownloadChoice,
  requestDownloads,
  useDownloadDialogRequest,
  useDownloadJobs,
  type DownloadClient,
  type DownloadJob,
} from "../utils/offlineDownloads";
import { announceShortcut } from "../utils/shortcuts";
import "./DownloadDialog.css";

const qualityOptions = downloadQualities.map(({ id, label }) => ({ value: id, label }));

function ending(job: DownloadJob) {
  return !job.failed ? `Downloaded ${jobName(job)}`
    : job.failed >= job.total ? `Couldn’t download ${jobName(job)}`
    : `${job.failed} of ${job.total} songs couldn’t be downloaded`;
}

/** Says when a download that was under way ends, wherever the listener is by then. */
function useDownloadEndings() {
  const jobs = useDownloadJobs();
  const active = useRef(new Set<number>());
  useEffect(() => {
    for (const job of jobs) {
      if (!job.finished) active.current.add(job.id);
      else if (active.current.delete(job.id)) announceShortcut(ending(job));
    }
  }, [jobs]);
}

/** The dialog behind Download To…: where to keep the songs, and at what quality. */
export function DownloadDialog() {
  const request = useDownloadDialogRequest();
  const connection = useSyncExternalStore(subscribeServerConnection, getServerConnection);
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState(lastDownloadChoice);
  const [clients, setClients] = useState<DownloadClient[]>([]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDownloadEndings();

  const count = request?.trackIds.length ?? 0;
  const noServer = !!connection && !connection.server;
  // A browser keeps no songs itself.
  const here = isTauri() ? connection?.clientId ?? null : null;

  useEffect(() => {
    if (request) {
      const last = lastDownloadChoice();
      // A place that has them all is no longer the likely one.
      setChoice({
        ...last,
        here: last.here && !request.trackIds.every(id => offlineSource(id)),
        server: last.server && !request.trackIds.every(isDownloadedOnServer),
      });
      setChosen(new Set());
      setError(null);
      openDialog(dialog.current);
    } else {
      closeDialog(dialog.current);
    }
  }, [request]);

  // The other apps open on this server, kept current while the dialog is up.
  useEffect(() => {
    if (!request || noServer) return;
    const abort = new AbortController();
    const refresh = () => downloadClients(abort.signal)
      .then(list => {
        setClients(list);
        // A device that closes can't stay chosen.
        setChosen(current => new Set([...current].filter(id => list.some(client => client.id === id))));
      })
      .catch(() => { /* This computer and the server can still be chosen. */ });
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [request, noServer]);

  const toHere = here !== null && choice.here;
  const clientIds = [...(toHere ? [here] : []), ...chosen];
  /** What a place is for, or how much of this it has already. */
  const note = (has: (id: string) => unknown, purpose: string) => {
    const saved = request?.trackIds.filter(has).length ?? 0;
    return !saved ? purpose : saved < count ? `Has ${saved} of ${count} songs` : count === 1 ? "Has this song" : "Has all of these songs";
  };

  async function start() {
    if (!request || busy) return;
    setBusy(true);
    setError(null);
    try {
      // The devices first: they can refuse, by closing, before anything has begun.
      const jobs = clientIds.length ? await requestDownloads(request.trackIds, choice.quality, { kind: "clients", clientIds }, request.title) : [];
      if (choice.server) jobs.push(...await requestDownloads(request.trackIds, choice.quality, { kind: "server" }, request.title));
      rememberDownloadChoice(choice);
      announceShortcut(`Downloading ${request.title ?? jobName(jobs[0])}`);
      closeDownloadDialog(request);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  const places = [
    ...(here ? [{ id: "here", name: "This Computer", note: note(offlineSource, "Plays without a connection"), checked: choice.here, toggle: () => setChoice({ ...choice, here: !choice.here }) }] : []),
    { id: "server", name: "Server", note: note(isDownloadedOnServer, "Plays on all your devices, even when the service is signed out"), checked: choice.server, toggle: () => setChoice({ ...choice, server: !choice.server }) },
    ...clients.filter(client => client.id !== here).map(({ id, name }) => ({
      id: `client:${id}`, name, note: "Open right now", checked: chosen.has(id),
      toggle: () => setChosen(current => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    })),
  ];
  const problem = !count ? "Only songs from a streaming service can be downloaded." : noServer ? "Connect to a server to download." : null;

  return (
    <Dialog ref={dialog} className="downloadDialog" aria-label="Download" onDismiss={closeDownloadDialog} onKeyDown={event => event.stopPropagation()}>
      <div className="uiDialogContent">
        <h2>Download {request?.title ?? (count === 1 ? "this song" : "")}</h2>
        {problem ? <p role="alert">{problem}</p> : <>
          {count > 1 && <p>{count} songs</p>}
          <div className="downloadPlaceList" role="group" aria-label="Download to">
            {places.map(place => <button key={place.id} type="button" role="checkbox" aria-checked={place.checked} disabled={busy} onClick={place.toggle}>
              <span>{place.name}<small>{place.note}</small></span>
              <svg className="downloadPlaceCheck" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9.25" /><path d="M6 10.3l2.7 2.7 5.3-5.7" /></svg>
            </button>)}
          </div>
          <div className="downloadQuality">
            <span aria-hidden="true">Quality</span>
            <Dropdown label="Download quality" value={choice.quality} options={qualityOptions} disabled={busy} onChange={quality => setChoice({ ...choice, quality })} />
          </div>
          {error && <p role="alert">{error}</p>}
        </>}
      </div>
      <div className="playlistEditButtons">
        <button type="button" className="uiButton playlistEditCancel" onClick={() => closeDownloadDialog()}>{problem ? "Close" : "Cancel"}</button>
        {!problem && <button type="button" className="uiButton uiButtonPrimary" disabled={busy || !(choice.server || clientIds.length)} onClick={() => void start()}>
          {busy ? "Starting…" : "Download"}
        </button>}
      </div>
    </Dialog>
  );
}
