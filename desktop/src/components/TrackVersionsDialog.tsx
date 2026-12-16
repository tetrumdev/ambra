import "./Credits.css";
import { Dialog, DialogCloseButton } from "../design-system/Dialog";
import { useEffect, useRef, useState } from "react";
import type { Track } from "../types/music";
import { closeDialog, openDialog } from "../utils/dialogs";
import { compactAudioQuality } from "../utils/audioQuality";
import { findTrackVersions } from "../utils/playlistImprovement";
import { compareSoundQuality } from "../utils/searchRanking";
import { showTrackVersions, useShownTrackVersions, type ShownTrackVersions } from "../utils/trackVersions";
import { ProviderIcon } from "./ProviderIcon";
import { TrackArtwork } from "./TrackArtwork";

/** A song's copies on every connected service, best-sounding first; choosing one puts it in the
 * song's place where the list can hold it, and otherwise plays it. */
export function TrackVersionsDialog({ onPlay }: { onPlay: (copy: Track) => void }) {
  const shown = useShownTrackVersions();
  // The closing dialog keeps showing its song while it fades.
  const [current, setCurrent] = useState<ShownTrackVersions | null>(shown);
  const [versions, setVersions] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (shown) {
      setCurrent(shown);
      openDialog(dialog.current);
    } else closeDialog(dialog.current);
  }, [shown]);

  useEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    setVersions(null);
    setError(null);
    void findTrackVersions(shown.track, controller.signal)
      .then(value => { if (!controller.signal.aborted) setVersions(value); })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => controller.abort();
  }, [shown, attempt]);

  const track = current?.track;
  const close = () => showTrackVersions(null);
  return (
    <Dialog
      ref={dialog}
      className="creditsDialog albumVersionsDialog"
      aria-label={track ? `Versions of ${track.name}` : "Versions"}
      onDismiss={close}
      onKeyDown={event => event.stopPropagation()}
    >
      <DialogCloseButton onClick={close} />
      <div className="uiDialogContent">
        <div>
          <h2>Versions</h2>
          <p>{track?.name} · {track?.artist}</p>
        </div>
        {error ? (
          <p role="alert">
            {error}{" "}
            <button type="button" className="creditsRetry" onClick={() => setAttempt(value => value + 1)}>Retry</button>
          </p>
        ) : !versions || !track ? (
          <p role="status">Finding versions…</p>
        ) : (
          <ul className="creditsScroll albumVersionList">
            {versions.map((version, index) => {
              const isCurrent = version.globalId === track.globalId;
              const best = index === 0 && !isCurrent && compareSoundQuality(version, track) > 0;
              const details = [version.album, version.releaseDate?.slice(0, 4), compactAudioQuality(version)].filter(Boolean).join(" · ");
              return (
                <li key={version.globalId}>
                  <button type="button" className="albumVersion" aria-current={isCurrent ? "true" : undefined}
                    onClick={() => {
                      close();
                      if (isCurrent || !current) return;
                      if (current.onReplace) current.onReplace(version);
                      else onPlay(version);
                    }}>
                    <TrackArtwork className="albumVersionCover" track={version} alt="" draggable={false} />
                    <span className="albumVersionText">
                      <span className="albumVersionTitle">
                        {version.name}
                        {version.explicit && <span className="albumVersionExplicit" aria-label="Explicit">E</span>}
                      </span>
                      <span className="albumVersionDetails">
                        <ProviderIcon provider={version.provider} />
                        {details && <span>{details}</span>}
                      </span>
                    </span>
                    {(isCurrent || best) && <span className="albumVersionState">{isCurrent ? "Current" : "Best"}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
