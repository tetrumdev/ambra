import { useLayoutEffect, useRef } from "react";
import { lowGraphics } from "../utils/graphicsTier";
import { expressiveMotion, motion } from "../utils/motion";
import { reducedMotion } from "../utils/reducedMotion";
import { dropIn } from "./useTrackReorder";

/** More rows than this coming or going at once is a sync or another list, not an edit to follow. */
const MAX_CHANGED = 30;
/** A drop animates itself (useTrackReorder), so order changes this soon after one stay still. */
const DROP_QUIET_MS = 500;

export const glideTiming = () => expressiveMotion() ? motion.glide : motion.panel;

/** A row slides from `from` pixels away to its place. Slides add up, so one can interrupt another without a jump. */
export function glideRow(row: HTMLElement, from: number) {
  row.animate([{ translate: `0 ${from}px` }, { translate: "0 0" }],
    { ...glideTiming(), composite: "add" });
}

/** A new row is set down as a dragged one is; on its own, it ripples through its neighbours. */
export function settleRow(row: HTMLElement, alone: boolean) {
  if (expressiveMotion()) dropIn(row, alone);
  else row.animate([{ opacity: 0.6 }, { opacity: 1 }], motion.feedback);
}

/** The copy left where a removed row was lifts away and fades. */
export function liftAway(ghost: HTMLElement) {
  const expressive = expressiveMotion();
  ghost.animate(
    [{ opacity: 1 }, expressive ? { opacity: 0, transform: "translateY(-14px) scale(0.98)" } : { opacity: 0 }],
    expressive ? { ...motion.glide, duration: motion.enter.duration } : motion.feedback,
  ).finished.catch(() => {}).finally(() => ghost.remove());
}

/**
 * Rows of equal height move when their list is edited without a drag: the rest close up or make
 * room, a removed row lifts away, and a new one is set down. Positions come from the order rather
 * than from measuring, so long virtual lists cost nothing until they change.
 *
 * `arrangement` names how the list is ordered; changing it, or null (a filtered list), redraws it still.
 */
export function useListMotion(findList: () => HTMLElement | null | undefined, ids: string[], arrangement: string | null, draggedId: string | null) {
  const last = useRef<{ ids: string[]; arrangement: string | null; rows: Map<string, HTMLElement> } | null>(null);
  const wasDragging = useRef(false);
  const dragEnded = useRef(-Infinity);
  // Every render: a removed row's element is gone from the page by the time its removal is seen here.
  useLayoutEffect(() => {
    if (wasDragging.current && !draggedId) dragEnded.current = performance.now();
    wasDragging.current = !!draggedId;
    const list = findList();
    const rows = new Map<string, HTMLElement>();
    for (const child of list?.children ?? [])
      if (child instanceof HTMLElement && child.dataset.trackId) rows.set(child.dataset.trackId, child);
    const before = last.current;
    last.current = { ids, arrangement, rows };
    if (!list || !before || before.ids === ids || arrangement === null || before.arrangement !== arrangement) return;
    if (draggedId || performance.now() - dragEnded.current < DROP_QUIET_MS || reducedMotion() || lowGraphics()) return;

    const now = new Map(ids.map((id, index) => [id, index]));
    const was = new Map(before.ids.map((id, index) => [id, index]));
    const gone = before.ids.filter(id => !now.has(id));
    const arrived = ids.filter(id => !was.has(id));
    if (arrived.length === ids.length || gone.length + arrived.length > MAX_CHANGED) return;

    const [first] = rows;
    if (!first) return;
    const [firstId, row] = first;
    const height = row.offsetHeight;
    if (!height) return;
    const firstTop = row.getBoundingClientRect().top;
    const away = (index: number) => (index - now.get(firstId)!) * height;
    const seen = (index: number) => firstTop + away(index) > -height && firstTop + away(index) < innerHeight;

    for (const [id, element] of rows) {
      const index = now.get(id);
      if (index === undefined) continue;
      const from = was.get(id);
      if (from === undefined) {
        if (seen(index)) settleRow(element, arrived.length === 1 && !gone.length);
      } else if (from !== index && (seen(from) || seen(index))) glideRow(element, (from - index) * height);
    }
    for (const id of gone) {
      const ghost = before.rows.get(id);
      const index = was.get(id)!;
      if (!ghost || ghost.isConnected || !seen(index)) continue;
      // No longer one of the list's rows, only a picture of one.
      delete ghost.dataset.trackId;
      delete ghost.dataset.virtualItem;
      // The dialog that confirmed the removal can sit inside the row, and would show again with it.
      for (const dialog of ghost.querySelectorAll("dialog")) dialog.remove();
      ghost.inert = true;
      ghost.setAttribute("aria-hidden", "true");
      Object.assign(ghost.style, {
        position: "absolute", top: `${row.offsetTop + away(index)}px`, left: `${row.offsetLeft}px`,
        width: `${row.offsetWidth}px`, height: `${height}px`, margin: "0", boxSizing: "border-box", pointerEvents: "none",
      });
      list.append(ghost);
      liftAway(ghost);
    }
  });
}
