import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QueueEntry, QueueHistoryEntry, QueueId, QueueItem, Track } from "../types/music";
import { lowGraphics } from "../utils/graphicsTier";
import type { QueueEntryRef } from "../utils/queueNavigation";
import { reducedMotion } from "../utils/reducedMotion";
import { moveTrackId } from "../utils/trackCollectionOrder";
import { glideRow, glideTiming, liftAway, settleRow } from "./useListMotion";
import { useEntryFilter } from "./usePageFilter";
import { useTrackReorder, type ReorderRules } from "./useTrackReorder";

export type QueueListEntry = {
  id: string;
  track: Track;
  addedBy?: string;
  /** Exactly one of these says where it is: up next, played, playing now, or only in the listening history. */
  queueId?: QueueId;
  historyId?: string;
  current?: boolean;
  recent?: QueueItem;
};
export type QueueSection = "played" | "next";

/** How much of the last played song shows above the current one, so there's something to scroll up to. */
const PEEK_PX = 30;
/** Played songs listed at first, and how many more each Show Earlier adds: all of them would bury what's next in the scrollbar. */
const PLAYED_SHOWN = 25;
const EARLIER_SHOWN = 100;
/** Show Earlier's height above the rows (QueueHeading.css). */
const EARLIER_PX = 40;
/** A dropped song has set down by then (useTrackReorder), so the list may scroll. */
const AFTER_DROP_MS = 450;

const NO_RECENT: Track[] = [];
const idOf = (entry: QueueListEntry) => entry.id;
const currentIdOf = (shown: QueueListEntry[], restIndex: number) => shown[restIndex]?.current ? shown[restIndex].id : undefined;

/**
 * The queue as one list: what was played, what's playing, what's next. Rows are keyed by the song
 * and where it came from, counting repeats from the top, so moving on to the next song or dragging
 * one across the current song keeps every row.
 */
export function queueListEntries(
  history: QueueHistoryEntry[], current: QueueItem | undefined, upcoming: QueueEntry[], recent: Track[] = NO_RECENT,
): QueueListEntry[] {
  const seen = new Map<string, number>();
  const row = (item: QueueItem, place: Omit<QueueListEntry, "id" | "track" | "addedBy">): QueueListEntry => {
    const { kind, id, entryId } = item.source;
    const key = `${item.track.globalId}:${kind}:${id}:${entryId}`;
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    return { id: `${key}:${repeat}`, track: item.track, addedBy: item.addedBy, ...place };
  };
  // A song the queue holds shows only there, not again as older listening history.
  const queued = new Set([...history, ...(current ? [current] : []), ...upcoming].map(({ track }) => track.globalId));
  return [
    ...recent.filter(track => !queued.has(track.globalId)).map(track => {
      const item: QueueItem = { track, source: { kind: "search", id: "recent", entryId: 1 }, shufflePackageId: null };
      return row(item, { recent: item });
    }),
    ...history.map(entry => row(entry, { historyId: entry.historyId })),
    ...(current ? [row(current, { current: true })] : []),
    ...upcoming.map(entry => row(entry, { queueId: entry.queueId })),
  ];
}

const refOf = ({ historyId, queueId, recent }: QueueListEntry): QueueEntryRef =>
  historyId !== undefined ? { historyId } : queueId !== undefined ? { queueId } : { item: recent! };

/** What `entries`, in their new order around the current song, ask of the queue. */
export function queueArrangement(entries: QueueListEntry[]) {
  const at = entries.findIndex(entry => entry.current);
  return {
    // Listening history isn't the queue's: only songs taken from it to play next are.
    history: entries.slice(0, at).filter(entry => !entry.recent).map(refOf),
    upcoming: entries.slice(at + 1).map(refOf),
  };
}

/** Where a drop among `entries` lands: listening history keeps its own order, above the queue's plays. */
export function queueDropRules(entries: QueueListEntry[]): ReorderRules {
  const ids = entries.map(idOf);
  const plays = entries.findIndex(entry => !entry.recent);
  const current = entries.findIndex(entry => entry.current);
  return {
    resolve: (sourceId, target) => {
      const line = ids.indexOf(target.trackId) + (target.position === "after" ? 1 : 0);
      if (entries[ids.indexOf(sourceId)]?.recent) return line > current ? target : null;
      if (line >= plays) return target;
      return ids[plays] === sourceId ? null : { trackId: ids[plays], position: "before" };
    },
    move: (order, sourceId, target) => moveTrackId(order, sourceId, target.trackId, target.position),
  };
}

type QueueListOptions = {
  history: QueueHistoryEntry[];
  current: QueueItem | undefined;
  upcoming: QueueEntry[];
  /** Older listening history, the latest last. */
  recent?: Track[];
  query: string;
  reorderEntries: (history: QueueEntryRef[], upcoming: QueueEntryRef[]) => void;
  onDragStart: () => void;
};

/** The queue's rows, dragging among them, and the scroll that rests on the current song. */
export function useQueueList({ history, current, upcoming, recent, query, reorderEntries, onDragStart }: QueueListOptions) {
  const entries = useMemo(() => queueListEntries(history, current, upcoming, recent), [history, current, upcoming, recent]);
  const { shown: matched, count: matchCount, revealedId, revealKey } = useEntryFilter(entries, query);
  const playedCount = useMemo(() => {
    const at = entries.findIndex(entry => entry.current || entry.queueId !== undefined);
    return at < 0 ? entries.length : at;
  }, [entries]);
  // Counted from the oldest, so no row in view comes or goes as songs play or cross the current one.
  const hasRecent = !!recent?.length;
  const [earlier, setEarlier] = useState({ hidden: Math.max(0, playedCount - PLAYED_SHOWN), hasRecent });
  let hidden = earlier.hidden;
  if (hasRecent !== earlier.hasRecent || (hidden > 0 && hidden >= playedCount)) hidden = Math.max(0, playedCount - PLAYED_SHOWN);
  const revealedAt = revealedId ? entries.findIndex(entry => entry.id === revealedId) : -1;
  if (revealedAt >= 0 && revealedAt < hidden) hidden = Math.max(0, revealedAt - PLAYED_SHOWN);
  if (hidden !== earlier.hidden || hasRecent !== earlier.hasRecent) setEarlier({ hidden, hasRecent });
  const showEarlier = useCallback(() => setEarlier(now => ({ ...now, hidden: Math.max(0, now.hidden - EARLIER_SHOWN) })), []);
  const canShowEarlier = hidden > 0 && !matched;
  // The filter still looks through every played song.
  const shown = useMemo(() => matched ? entries.filter(entry => matched.has(entry.id)) : entries.slice(hidden), [entries, matched, hidden]);
  const ids = useMemo(() => shown.map(idOf), [shown]);
  const rules = useMemo(() => queueDropRules(entries), [entries]);
  /** The first row that hasn't been played: the list rests on it. */
  const restIndex = useMemo(() => {
    const at = shown.findIndex(entry => entry.current || entry.queueId !== undefined);
    return at < 0 ? shown.length : at;
  }, [shown]);

  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const arrange = useCallback((ordered: QueueListEntry[]) => {
    const next = queueArrangement(ordered);
    reorderEntries(next.history, next.upcoming);
  }, [reorderEntries]);
  const reorder = useCallback((orderedIds: string[]) => {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    arrange([...entries.slice(0, hidden), ...orderedIds.map(id => byId.get(id)!)]);
  }, [entries, hidden, arrange]);
  /** Puts songs, played ones too, first or last among what's next. */
  const queueUp = useCallback((moved: QueueListEntry[], place: "next" | "last") => {
    const taken = new Set(moved.map(idOf));
    const rest = entries.filter(entry => !taken.has(entry.id));
    const at = place === "next" ? rest.findIndex(entry => entry.current) + 1 : rest.length;
    arrange([...rest.slice(0, at), ...moved, ...rest.slice(at)]);
  }, [entries, arrange]);

  // A filtered list is only part of the order, and with nothing playing there is no "next": neither can be rearranged.
  const movable = matched === null && current !== undefined;
  const { draggedTrackId: draggedId, suppressClick, onPointerDown } = useTrackReorder(
    ids, movable ? reorder : undefined, onDragStart, scroller, undefined, rules,
  );

  const [section, setSection] = useState<QueueSection>("next");
  /** Which way the current song is, once scrolled out of view. */
  const [away, setAway] = useState<"up" | "down" | null>(null);
  /** Whether the list stays on the current song as it changes; scrolling away lets go. */
  const following = useRef(true);
  /** The scroll as last seen: when the list gets shorter, the browser moves it before we can read it. */
  const view = useRef(0);
  const place = useRef({ ids, matched, restIndex, currentId: currentIdOf(shown, restIndex), drawn: false });
  /** How far content above the view grew in this commit, which the scroll made up for. */
  const held = useRef(0);
  /** How far the list slides in this commit, for the rows that left to slide with it. */
  const slid = useRef(0);
  const dropped = useRef<number | undefined>(undefined);

  /** Scroll positions: resting on the current song, and with what was played above it. */
  const stops = useCallback(() => {
    const panel = scroller.current;
    const rowHeight = list.current?.querySelector<HTMLElement>(":scope > [data-virtual-item]")?.offsetHeight;
    if (!panel || !list.current || !rowHeight) return null;
    const top = listTop(panel, list.current) + place.current.restIndex * rowHeight;
    // Only played songs match the filter: their end is all there is to rest on.
    if (place.current.matched && place.current.restIndex === place.current.ids.length) {
      const end = Math.max(0, top - panel.clientHeight);
      return { panel, rowHeight, top, next: end, played: end };
    }
    return {
      panel, rowHeight, top,
      next: place.current.restIndex ? Math.max(0, top - PEEK_PX) : 0,
      played: Math.max(0, top + rowHeight - panel.clientHeight),
    };
  }, []);
  const update = useCallback(() => {
    const at = stops();
    if (!at) return;
    const { panel, next, played, rowHeight } = at;
    const top = panel.scrollTop;
    view.current = top;
    setAway(!place.current.currentId ? null : top > at.top + rowHeight / 2 ? "up" : top + panel.clientHeight < at.top + rowHeight / 2 ? "down" : null);
    following.current = Math.abs(top - next) < rowHeight / 2;
    setSection(top < (next + played) / 2 || (place.current.matched && next === played && place.current.restIndex > 0) ? "played" : "next");
    panel.style.setProperty("--queue-fade", `${Math.min(32, top)}px`);
  }, [stops]);
  const follow = useCallback((smooth: boolean) => {
    const at = stops();
    if (!at) return;
    const { panel, next } = at;
    const from = view.current;
    following.current = true;
    panel.scrollTo({ top: next, behavior: "instant" });
    view.current = panel.scrollTop;
    const moved = view.current - from;
    if (!smooth || Math.abs(moved) < 1 || Math.abs(moved) > panel.clientHeight || reducedMotion() || lowGraphics()) return;
    // The scroll is there at once and the list slides after it: unlike a smooth scroll, that stays
    // smooth while the page is busy changing songs. Its parts slide, not their container, whose
    // height is what the scroll rests on.
    for (const part of list.current!.parentElement!.children) glideRow(part as HTMLElement, moved);
    slid.current = moved;
    const fade = (top: number) => ({ "--queue-fade": `${Math.min(32, top)}px` });
    if (Math.min(from, view.current) < 32) panel.animate([fade(from), fade(view.current)], glideTiming());
  }, [stops]);
  const show = useCallback((target: QueueSection) => {
    if (target === "next") { follow(true); return; }
    const at = stops();
    if (!at) return;
    following.current = false;
    at.panel.scrollTo({ top: at.played, behavior: reducedMotion() || lowGraphics() ? "instant" : "smooth" });
  }, [follow, stops]);

  const currentId = currentIdOf(shown, restIndex);
  const wasDragging = useRef(false);
  useLayoutEffect(() => {
    const before = place.current;
    const drop = wasDragging.current && !draggedId;
    wasDragging.current = draggedId !== null;
    held.current = slid.current = 0;
    // The filter's single match is scrolled to instead (scrollToRevealed).
    if (revealedId) following.current = false;
    if (before.drawn && before.ids === ids && before.restIndex === restIndex && !drop) return;
    place.current = { ids, matched, restIndex, currentId, drawn: true };
    const at = stops();
    if (!at) return;
    if (!before.drawn || before.matched !== matched) {
      if (!revealedId) follow(false);
    } else if (drop) {
      // Following waits until the song has set down where it was dropped.
      if (following.current) dropped.current = window.setTimeout(() => follow(true), AFTER_DROP_MS);
    } else {
      // Songs that came or went above the view: what the listener sees stays where it is.
      if (before.ids.length !== ids.length || before.ids[0] !== ids[0]) {
        const now = new Map(ids.map((id, index) => [id, index]));
        for (let index = Math.floor(view.current / at.rowHeight); index < before.ids.length; index += 1) {
          const moved = now.get(before.ids[index]);
          if (moved === undefined) continue;
          held.current = (moved - index) * at.rowHeight;
          break;
        }
        if (held.current) at.panel.scrollTo({ top: view.current += held.current, behavior: "instant" });
      }
      if (following.current) follow(before.currentId !== currentId);
    }
    update();
  }, [ids, matched, restIndex, currentId, draggedId, revealedId, stops, follow, update]);
  useQueueMotion(scroller, list, ids, matched, draggedId, held, slid);

  useEffect(() => {
    const panel = scroller.current;
    if (!panel) return;
    // The listener's own scrolling takes over from ours.
    const take = () => window.clearTimeout(dropped.current);
    const inputs = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    for (const input of inputs) panel.addEventListener(input, take, { passive: true });
    // Rows change height with the player's layout.
    const resized = new ResizeObserver(() => { if (following.current) follow(false); });
    if (list.current) resized.observe(list.current);
    return () => {
      for (const input of inputs) panel.removeEventListener(input, take);
      resized.disconnect();
      window.clearTimeout(dropped.current);
    };
  }, [follow]);

  return {
    entries, shown, restIndex, matchCount, revealedId, revealKey, section, away, show, queueUp, draggedId, suppressClick,
    onPointerDown: movable ? onPointerDown : undefined,
    /** Playing a song from the list brings the list back to it. */
    followNext: useCallback(() => { following.current = true; }, []),
    scrollerProps: { ref: scroller, onScroll: update },
    listRef: list,
    /** Absent once every played song is listed. */
    showEarlier: canShowEarlier ? showEarlier : undefined,
    /** Room under the last song, so the current one can rest at the top however little is next. */
    contentStyle: restIndex > 0 && !(matched && restIndex === shown.length) ? { minHeight: `calc(100% + ${restIndex} * var(--queue-row-height) + ${(canShowEarlier ? EARLIER_PX : 0) - PEEK_PX}px)` } : undefined,
  };
}

/** Where the list starts within the scrolled content, leaving out any slide under way. */
const listTop = (panel: HTMLElement, list: HTMLElement) => {
  const content = list.parentElement!;
  return content.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop + list.offsetTop - content.offsetTop;
};

type Placed = { top: number; element: HTMLElement };

/**
 * Songs move rather than jump: when the queue changes (songs are removed, added or shuffled), rows
 * glide from where they were to where they are, a song that left lifts away and fades from its
 * place, and a new one is set down. Positions are kept in the list's own coordinates, so scrolling
 * in between doesn't count as moving, nor does `held`, content above the view that the scroll made
 * up for; `slid` is the slide the whole list makes, which rows that left join. A drag's drop
 * animates itself (useTrackReorder), and a filter redraws the list still.
 */
function useQueueMotion(
  scrollRef: React.RefObject<HTMLDivElement | null>, listRef: React.RefObject<HTMLDivElement | null>, ids: string[], matched: unknown,
  draggedId: string | null, held: React.RefObject<number>, slid: React.RefObject<number>,
) {
  const placed = useRef<Map<string, Placed> | null>(null);
  const shown = useRef({ ids, matched });
  const dragEnded = useRef(-Infinity);
  const wasDragging = useRef(false);
  useLayoutEffect(() => {
    if (wasDragging.current && !draggedId) dragEnded.current = performance.now();
    wasDragging.current = !!draggedId;
    const scroller = scrollRef.current;
    const list = listRef.current;
    if (!scroller || !list || reducedMotion() || lowGraphics()) {
      placed.current = null;
      shown.current = { ids, matched };
      return;
    }
    const origin = list.getBoundingClientRect().top - listTop(scroller, list);
    const now = new Map<string, Placed>();
    for (const element of scroller.querySelectorAll<HTMLElement>("[data-track-id]")) {
      if (element.dataset.queueGhost) continue;
      now.set(element.dataset.trackId!, { top: element.getBoundingClientRect().top - origin, element });
    }
    const before = placed.current;
    const was = shown.current;
    placed.current = now;
    shown.current = { ids, matched };
    if (!before || was.matched !== matched || draggedId || performance.now() - dragEnded.current < 500) return;
    if (was.ids === ids || (was.ids.length === ids.length && was.ids.every((id, index) => id === ids[index]))) return;
    const viewTop = scroller.scrollTop - 80;
    const viewBottom = scroller.scrollTop + scroller.clientHeight + 80;
    const seen = (top: number) => top > viewTop && top < viewBottom;
    const known = new Set(was.ids);
    // One song added ripples as a drop does; the queue moving on to its next song doesn't.
    const alone = ids.length === was.ids.length + 1 && ids.filter(id => !known.has(id)).length === 1;
    for (const [id, { top, element }] of now) {
      const from = before.get(id);
      if (!from) {
        // A row that only scrolled into the window isn't new.
        if (!known.has(id) && seen(top)) settleRow(element, alone);
        continue;
      }
      const moved = from.top + held.current - top;
      if (Math.abs(moved) > 0.5 && (seen(top) || seen(from.top + held.current))) glideRow(element, moved);
    }
    const left = new Set(ids);
    for (const [id, { top: wasTop, element }] of before) {
      const top = wasTop + held.current;
      if (left.has(id) || !seen(top)) continue;
      // The row React let go of, set back where it was for a moment to fade out.
      const ghost = document.createElement("div");
      ghost.className = "queueGhost";
      ghost.inert = true;
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.top = `${top}px`;
      element.dataset.queueGhost = "true";
      ghost.append(element);
      scroller.append(ghost);
      if (slid.current) glideRow(ghost, slid.current);
      liftAway(ghost);
    }
  });
}
