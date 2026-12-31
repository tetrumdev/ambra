import { DropdownChevron } from "../design-system/DropdownChevron";
import type { ReactNode } from "react";
import type { QueueSection } from "../hooks/useQueueList";
import { formatTotalDuration } from "../utils/totalDuration";
import "./QueueHeading.css";

const count = (songs: number) => `${songs.toLocaleString()} ${songs === 1 ? "song" : "songs"}`;

/** Over the foot of a queue scrolled away from the song playing: goes back to it. */
export function BackToCurrent({ away, onShow }: { away: "up" | "down" | null; onShow: (section: QueueSection) => void }) {
  return <button type="button" className="queueBack" data-away={away ?? undefined} inert={!away} onClick={() => onShow("next")}>
    <DropdownChevron />
    Back to current
  </button>;
}

/** Names the part of the queue in view, and scrolls to the other: played songs sit above the current one. */
export function QueueHeading({ section, onShow, played, upcoming, durationSeconds, onClearPlayed, onClearUpcoming, children }: {
  section: QueueSection;
  onShow: (section: QueueSection) => void;
  played: number;
  upcoming: number;
  /** Of what's next. */
  durationSeconds: number;
  /** Absent when none of the played songs are the queue's to clear. */
  onClearPlayed?: () => void;
  onClearUpcoming: () => void;
  /** Stands in for the counts and Clear. */
  children?: ReactNode;
}) {
  const inPlayed = section === "played" && played > 0;
  const clear = inPlayed ? onClearPlayed : upcoming > 0 ? onClearUpcoming : undefined;
  return <header className="queueHeading">
    <h2><button type="button" aria-pressed={!inPlayed} onClick={() => onShow("next")}>Up Next</button></h2>
    {played > 0 && <h2><button type="button" aria-pressed={inPlayed} onClick={() => onShow("played")}>Played</button></h2>}
    {children || <>
      <span className="queueHeadingMeta">
        {inPlayed ? count(played) : upcoming > 0 && `${count(upcoming)} · ${formatTotalDuration(durationSeconds)}`}
      </span>
      {clear && <button type="button" className="queueHeadingClear"
        aria-label={inPlayed ? "Clear played songs" : "Clear upcoming songs"} onClick={clear}>Clear</button>}
    </>}
  </header>;
}
