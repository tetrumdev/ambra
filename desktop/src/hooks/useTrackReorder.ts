import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { moveTrackId, type DropPosition } from "../utils/trackCollectionOrder";
import { haptic, settleHaptic } from "../utils/haptics";
import {
  LAND_DIP,
  LAND_MS,
  PHONE_ROW_WIDTH,
  liftRow,
  type Ghost,
} from "../utils/dragGhost";
import { lowGraphics } from "../utils/graphicsTier";
import { expressiveMotion, motion } from "../utils/motion";
import { reducedMotion } from "../utils/reducedMotion";

type DropTarget = { trackId: string; position: DropPosition };

/** If the list never takes a drop's order (it failed), the row goes back after this. */
const DROP_TIMEOUT_MS = 4000;
const PACKAGE_STAGGER_MS = 70;
/** How far out (in rows) a drop's ripple reaches, as on mobile. */
const RIPPLE_ROWS = 6;

/**
 * The dropped row rebounds on landing, with a smaller, later dip in neighboring rows.
 */
function ripple(row: HTMLElement) {
  if (
    !expressiveMotion() ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const rows = Array.from(row.parentElement?.children ?? []).filter(
    (element): element is HTMLElement =>
      element instanceof HTMLElement && "trackId" in element.dataset,
  );
  const origin = rows.indexOf(row);
  // Mobile's ripple (ripple.ts) on rows a phone wide: wider rows give no more across than those do,
  // or a whole-width row visibly lurches instead of rippling.
  const across = Math.min(1, PHONE_ROW_WIDTH / Math.max(1, row.offsetWidth));
  // Mobile's `smooth` (a cosine ease) for every step but the dropped row's sink.
  const smooth = "cubic-bezier(0.37, 0, 0.63, 1)";
  rows.forEach((element, index) => {
    const distance = Math.abs(index - origin);
    const size = LAND_DIP * Math.exp(-distance / 2.5);
    if (size < 0.0015 || distance > RIPPLE_ROWS) return;
    const scale = (by: number) => `scale(${1 + by * across}, ${1 + by})`;
    // The dropped row sinks on the copy's own landing curve, so it picks up exactly where the copy leaves off.
    const sink = distance === 0 ? LAND_MS : 160;
    const rebound = 220 + distance * 15;
    const settle = 260 + distance * 25;
    const total = sink + rebound + settle;
    element.animate(
      [
        {
          transform: "scale(1)",
          easing: distance === 0 ? "cubic-bezier(0.33, 1, 0.68, 1)" : smooth,
        },
        { transform: scale(-size), offset: sink / total, easing: smooth },
        {
          transform: scale(size * 0.35),
          offset: (sink + rebound) / total,
          easing: smooth,
        },
        { transform: "scale(1)" },
      ],
      { duration: total, delay: LAND_MS + distance * 45 - sink },
    );
  });
}

/** How the other rows part to make room for the carried one, and close up again. */
const shiftTransition = () =>
  reducedMotion() || lowGraphics()
    ? "none"
    : expressiveMotion()
      ? "transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)"
      : `transform ${motion.panel.duration}ms ${motion.panel.easing}`;
/** How long an edit is shown before its list confirms it; past this the list's own order shows again. */
const OPTIMISTIC_MS = 10000;

/** Keeps a row hidden while its carried copy sets down over it, then shows it again. */
function setDown(
  ghost: Ghost,
  row: HTMLElement | null,
  flying: Set<Ghost>,
  after?: () => void,
) {
  flying.add(ghost);
  const done = () => {
    flying.delete(ghost);
    if (row) {
      // Shown in the same frame the copy goes: the row's hover fade (interaction.css) mustn't fade it in.
      row.style.transition = "none";
      delete row.dataset.carried;
      void row.offsetHeight;
      row.style.transition = "";
    }
    after?.();
  };
  if (!row) {
    ghost.land(null, done);
    return;
  }
  row.dataset.carried = "true";
  settleHaptic(reducedMotion() || lowGraphics() ? 0 : LAND_MS);
  ghost.land(row.getBoundingClientRect(), done);
  ripple(row);
}

/**
 * `items` in the order last dropped, until the list itself catches up, so a drop shows at once and
 * the next drag starts from it even while the edit is still being saved.
 */
export function useOptimisticOrder<T>(
  items: T[],
  idOf: (item: T) => string,
  reorder: ((ids: string[]) => void) | undefined,
) {
  const [pending, setPending] = useState<string[] | null>(null);
  const ordered = useMemo(() => {
    if (!pending) return items;
    const byId = new Map(items.map((item) => [idOf(item), item]));
    const held = pending.flatMap((id) => byId.get(id) ?? []);
    // Songs added or removed meanwhile: the list's own order wins.
    return held.length === items.length && pending.length === items.length
      ? held
      : items;
  }, [items, pending, idOf]);
  // Caught up (or overtaken): let go, so later changes from elsewhere show.
  if (pending && ordered.every((item, index) => item === items[index]))
    setPending(null);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPending(null), OPTIMISTIC_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);
  const apply = useMemo(
    () =>
      reorder &&
      ((ids: string[]) => {
        setPending(ids);
        reorder(ids);
      }),
    [reorder],
  );
  return [ordered, apply] as const;
}

/** Custom drop rules, such as packaged songs moving together; by default any row takes a drop. */
export type ReorderRules = {
  /** Where a drop over this row actually lands, or null when the dragged song can't go there. */
  resolve: (sourceId: string, target: DropTarget) => DropTarget | null;
  move: (trackIds: string[], sourceId: string, target: DropTarget) => string[];
  /** Songs carried as one row during a drag; the source must be first. */
  group?: (sourceId: string) => string[];
};

// Pointer gestures bypass the native file-drop handler in desktop webviews.
export function useTrackReorder(
  trackIds: string[],
  reorderTracks: ((ids: string[]) => void) | undefined,
  onStart: () => void,
  scrollRef?: RefObject<HTMLElement | null>,
  /** Rows anywhere inside this element accept drops; by default only the dragged row's own list does. */
  dropScopeRef?: RefObject<HTMLElement | null>,
  rules?: ReorderRules,
) {
  const latest = useRef({
    trackIds,
    reorderTracks,
    onStart,
    scrollRef,
    dropScopeRef,
    rules,
  });
  latest.current = {
    trackIds,
    reorderTracks,
    onStart,
    scrollRef,
    dropScopeRef,
    rules,
  };
  const cleanup = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const [draggedTrackId, setDraggedTrackId] = useState<string | null>(null);
  const [draggedGroupIds, setDraggedGroupIds] = useState<string[]>([]);
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<string[]>([]);
  /** A dropped row floating where it was let go, until the list takes its new order. */
  const landing = useRef<{
    ghost: Ghost;
    find: () => HTMLElement | null;
    timer: number;
    scope: Element;
    groupIds: string[];
  } | null>(null);
  /** The copy being carried, so it never outlives the list. */
  const carried = useRef<Ghost | null>(null);
  /** Copies still setting down; grabbing again ends them at once. */
  const flying = useRef(new Set<Ghost>());
  /** Rows moved aside for the carried one, and by how much. */
  const shifted = useRef(new Map<HTMLElement, number>());
  const expansion = useRef<{
    ghost: Ghost;
    scope: Element;
    groupIds: string[];
    timers: number[];
  } | null>(null);
  const clearShifts = useCallback((animate: boolean) => {
    for (const row of shifted.current.keys()) {
      row.style.transition = animate ? shiftTransition() : "none";
      row.style.transform = "";
      if (animate)
        window.setTimeout(() => {
          if (!row.style.transform) row.style.transition = "";
        }, motion.panel.duration + 50);
    }
    if (!animate) {
      void document.body.offsetHeight;
      for (const row of shifted.current.keys()) row.style.transition = "";
    }
    shifted.current.clear();
  }, []);
  const cancelExpansion = useCallback((updateState = true) => {
    const pending = expansion.current;
    if (!pending) return;
    for (const timer of pending.timers) window.clearTimeout(timer);
    const head = pending.scope.querySelector<HTMLElement>(
      `[data-track-id="${CSS.escape(pending.groupIds[0])}"]`,
    );
    if (head) delete head.dataset.carried;
    pending.ghost.remove();
    flying.current.delete(pending.ghost);
    if (carried.current === pending.ghost) carried.current = null;
    expansion.current = null;
    if (updateState) {
      setDraggedGroupIds([]);
      setCollapsedGroupIds([]);
    }
  }, []);
  const expandGroup = useCallback(
    (
      ghost: Ghost,
      row: HTMLElement | null,
      scope: Element,
      groupIds: string[],
    ) => {
      cancelExpansion();
      const extras = groupIds.slice(1);
      const stagger = reducedMotion() || lowGraphics() ? 0 : PACKAGE_STAGGER_MS;
      if (!extras.length) {
        setCollapsedGroupIds([]);
        setDown(ghost, row, flying.current, () => setDraggedGroupIds([]));
        return;
      }
      const pending = { ghost, scope, groupIds, timers: [] as number[] };
      expansion.current = pending;
      setDraggedGroupIds(groupIds);
      setCollapsedGroupIds(groupIds.slice(1));
      const schedule = (delay: number, callback: () => void) => {
        let timer = 0;
        timer = window.setTimeout(() => {
          if (expansion.current !== pending) return;
          pending.timers = pending.timers.filter((id) => id !== timer);
          callback();
        }, delay);
        pending.timers.push(timer);
      };
      let landed = false;
      let revealed = false;
      const finish = () => {
        if (!landed || !revealed || expansion.current !== pending) return;
        expansion.current = null;
        setDraggedGroupIds([]);
      };
      setDown(ghost, row, flying.current, () => {
        landed = true;
        finish();
      });
      extras.forEach((id, index) =>
        schedule((index + 1) * stagger, () => {
          setCollapsedGroupIds((current) =>
            current.filter((collapsedId) => collapsedId !== id),
          );
          const expandingRow = scope.querySelector<HTMLElement>(
            `[data-track-id="${CSS.escape(id)}"]`,
          );
          if (expandingRow) ripple(expandingRow);
        }),
      );
      schedule(extras.length * stagger, () => {
        revealed = true;
        finish();
      });
    },
    [cancelExpansion],
  );
  const land = useCallback(() => {
    const pending = landing.current;
    if (!pending) return;
    landing.current = null;
    window.clearTimeout(pending.timer);
    // The rows already stand where the new order puts them; they drop their offsets as it's drawn.
    clearShifts(false);
    expandGroup(pending.ghost, pending.find(), pending.scope, pending.groupIds);
  }, [clearShifts, expandGroup]);
  // The copy sets down in the same frame the list draws its new order, so nothing jumps.
  useLayoutEffect(land, [trackIds, land]);
  useEffect(
    () => () => {
      cleanup.current?.();
      landing.current = null;
      cancelExpansion(false);
      carried.current?.remove();
      for (const ghost of flying.current) ghost.finish();
    },
    [cancelExpansion],
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, index: number) => {
      suppressClick.current = false;
      if (
        !latest.current.reorderTracks ||
        event.button !== 0 ||
        !event.isPrimary ||
        event.pointerType === "touch"
      )
        return;
      const target = event.target as HTMLElement;
      if (
        target.closest(
          "[data-collection-menu-trigger], button:not([data-playback-menu-trigger], [data-drag-handle]), input, select",
        )
      )
        return;
      const row = event.currentTarget;
      if (row.dataset.selecting) return;
      const container = row.parentElement;
      const sourceId = latest.current.trackIds[index];
      if (!container || !sourceId) return;
      cleanup.current?.();
      land();
      for (const ghost of [...flying.current]) ghost.finish();
      cancelExpansion();
      const requestedGroup = latest.current.rules?.group?.(sourceId) ?? [
        sourceId,
      ];
      let groupIds =
        requestedGroup[0] === sourceId
          ? requestedGroup.filter(
              (id, groupIndex) =>
                latest.current.trackIds.includes(id) &&
                requestedGroup.indexOf(id) === groupIndex,
            )
          : [sourceId];
      const sourceIndex = latest.current.trackIds.indexOf(sourceId);
      if (
        groupIds.some(
          (id, groupIndex) =>
            latest.current.trackIds[sourceIndex + groupIndex] !== id,
        )
      )
        groupIds = [sourceId];
      const group = new Set(groupIds);
      const compact = (ids: string[]) =>
        ids.filter((id) => id === sourceId || !group.has(id));
      const scroller = latest.current.scrollRef?.current ?? container;
      const scope = latest.current.dropScopeRef?.current ?? container;

      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      let x = startX;
      let y = startY;
      let dragging = false;
      let destination: DropTarget | null = null;
      let frame = 0;
      let ghost: Ghost | null = null;
      const previousScrollBehavior = scroller.style.scrollBehavior;

      function scrollViewport() {
        const scrollBounds = scroller.getBoundingClientRect();
        const columns = container!
          .querySelector(".columnInfo")
          ?.getBoundingClientRect();
        const playerHeight =
          parseFloat(
            getComputedStyle(document.documentElement).getPropertyValue(
              "--player-height",
            ),
          ) || 0;
        return {
          left: scrollBounds.left,
          right: scrollBounds.right,
          top: Math.max(
            0,
            scrollBounds.top,
            columns?.bottom ?? scrollBounds.top,
          ),
          bottom: Math.min(
            scrollBounds.bottom,
            window.innerHeight - playerHeight,
          ),
        };
      }

      function viewport() {
        const bounds = scope.getBoundingClientRect();
        const scrollBounds = scrollViewport();
        return {
          left: Math.max(bounds.left, scrollBounds.left),
          right: Math.min(bounds.right, scrollBounds.right),
          top: Math.max(bounds.top, scrollBounds.top),
          bottom: Math.min(bounds.bottom, scrollBounds.bottom),
        };
      }

      /** Moves the other rows to where `next` would put them, opening a gap where the carried row would land. */
      function makeRoom(next: string[] | null) {
        const height = row.offsetHeight;
        const now = new Map(
          compact(latest.current.trackIds).map((id, index) => [id, index]),
        );
        const then = next
          ? new Map(compact(next).map((id, index) => [id, index]))
          : null;
        for (const element of Array.from(
          container!.children,
        ) as HTMLElement[]) {
          const id = element.dataset.trackId;
          if (!id || element === row || group.has(id)) continue;
          const from = now.get(id);
          const to = then?.get(id);
          const shift =
            from === undefined || to === undefined ? 0 : (to - from) * height;
          if (shift === (shifted.current.get(element) ?? 0)) continue;
          element.style.transition = shiftTransition();
          element.style.transform = shift ? `translateY(${shift}px)` : "";
          if (shift) shifted.current.set(element, shift);
          else shifted.current.delete(element);
        }
      }

      function orderFor(target: DropTarget | null) {
        if (!target) return null;
        const { trackIds, rules } = latest.current;
        return rules
          ? rules.move(trackIds, sourceId, target)
          : moveTrackId(trackIds, sourceId, target.trackId, target.position);
      }

      // Where the carried row would go: after one row and before the next are the same place.
      function lineOf(target: DropTarget | null) {
        if (!target) return null;
        const index = latest.current.trackIds.indexOf(target.trackId);
        return index < 0
          ? `${target.trackId}:${target.position}`
          : index + (target.position === "after" ? 1 : 0);
      }

      function updateDestination() {
        const line = lineOf(destination);
        const bounds = viewport();
        // Anywhere on screen counts: past the list's visible edges, the nearest row inside them is the target.
        const pointX = Math.min(Math.max(x, bounds.left + 1), bounds.right - 1);
        const pointY = Math.min(Math.max(y, bounds.top + 1), bounds.bottom - 1);
        const over =
          bounds.right > bounds.left && bounds.bottom > bounds.top
            ? (document
                .elementFromPoint(pointX, pointY)
                ?.closest<HTMLElement>("[data-track-id]") ?? null)
            : null;
        const rules = latest.current.rules;
        destination = null;
        if (over && over.parentElement !== container) {
          // Another list in scope: before or after the row under the pointer.
          if (
            scope !== container &&
            scope.contains(over) &&
            over.dataset.trackId !== sourceId
          ) {
            const rect = over.getBoundingClientRect();
            destination = {
              trackId: over.dataset.trackId!,
              position:
                pointY < rect.top + rect.height / 2 ? "before" : "after",
            };
          }
        } else {
          // Its own list: the slot under the pointer, counted in row heights from the carried row's own
          // slot (it never moves). Rows sliding aside, even mid-slide, can't change it, as on mobile.
          const visibleIds = compact(latest.current.trackIds);
          const from = visibleIds.indexOf(sourceId);
          const own = row.getBoundingClientRect();
          const to = Math.max(
            0,
            Math.min(
              visibleIds.length - 1,
              from + Math.floor((pointY - own.top) / Math.max(1, own.height)),
            ),
          );
          if (from >= 0 && to !== from)
            destination = {
              trackId: visibleIds[to],
              position: to > from ? "after" : "before",
            };
        }
        if (destination && rules)
          destination = rules.resolve(sourceId, destination);
        // A tick each time the carried row passes a song.
        if (destination && lineOf(destination) !== line) haptic();
        // Every time, so rows scrolled into view stand aside too.
        makeRoom(orderFor(destination));
      }

      function scrollAtEdge() {
        frame = 0;
        // Section bounds constrain drops; scrolling follows the visible scroller edges, at any x, and
        // keeps speeding up past them (over the header's fade or the player) the further the pointer goes.
        const bounds = scrollViewport();
        const edge = Math.min(48, (bounds.bottom - bounds.top) / 3);
        if (edge <= 0) return;
        const into =
          bounds.top + edge - y > 0
            ? -(bounds.top + edge - y)
            : Math.max(0, y - (bounds.bottom - edge));
        const speed =
          Math.sign(into) * Math.min(80, (12 * Math.abs(into)) / edge);
        if (!speed) return;
        const top = scroller.scrollTop;
        scroller.scrollTop += speed;
        if (scroller.scrollTop === top) return;
        updateDestination();
        frame = requestAnimationFrame(scrollAtEdge);
      }

      function move(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) return;
        x = moveEvent.clientX;
        y = moveEvent.clientY;
        if (!dragging && Math.hypot(x - startX, y - startY) < 6) return;
        moveEvent.preventDefault();
        if (!dragging) {
          dragging = true;
          suppressClick.current = true;
          row.setPointerCapture(pointerId);
          scroller.style.scrollBehavior = "auto";
          document.documentElement.dataset.trackReordering = "true";
          setDraggedTrackId(sourceId);
          setDraggedGroupIds(groupIds);
          setCollapsedGroupIds(groupIds.slice(1));
          latest.current.onStart();
          carried.current?.remove();
          for (const element of Array.from(container!.children))
            for (const animation of element.getAnimations()) animation.cancel();
          ghost = carried.current = liftRow(
            row,
            startX,
            startY,
            groupIds.length > 1,
          );
          row.dataset.carried = "true";
          haptic("generic");
        }
        ghost?.follow(x, y);
        updateDestination();
        if (!frame) frame = requestAnimationFrame(scrollAtEdge);
      }

      function dispose() {
        cancelAnimationFrame(frame);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("keydown", keyDown, true);
        window.removeEventListener("blur", cancel);
        row.removeEventListener("lostpointercapture", cancel);
        if (row.hasPointerCapture(pointerId))
          row.releasePointerCapture(pointerId);
        scroller.style.scrollBehavior = previousScrollBehavior;
        delete document.documentElement.dataset.trackReordering;
        cleanup.current = null;
      }

      function stop() {
        dispose();
        setDraggedTrackId(null);
        // Keep the synthetic click suppressed until the next pointer press.
      }

      /** Back into its own slot, from wherever it was carried. */
      function putBack() {
        clearShifts(true);
        if (ghost)
          expandGroup(ghost, row.isConnected ? row : null, scope, groupIds);
      }

      function finish(upEvent: PointerEvent) {
        if (upEvent.pointerId !== pointerId) return;
        x = upEvent.clientX;
        y = upEvent.clientY;
        if (dragging) updateDestination();
        const dropped = destination;
        stop();
        if (!dragging) return;
        const { trackIds } = latest.current;
        const next = orderFor(dropped);
        if (!next || next.every((id, index) => id === trackIds[index])) {
          putBack();
          return;
        }
        // It waits where it was let go until the list redraws in the new order, then sets down there.
        const id = CSS.escape(sourceId);
        landing.current = {
          ghost: ghost!,
          groupIds,
          scope,
          find: () =>
            scope.querySelector<HTMLElement>(`[data-track-id="${id}"]`) ??
            (row.isConnected ? row : null),
          timer: window.setTimeout(land, DROP_TIMEOUT_MS),
        };
        latest.current.reorderTracks?.(next);
      }

      function cancel() {
        stop();
        putBack();
      }
      function keyDown(keyEvent: KeyboardEvent) {
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          cancel();
        }
      }

      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("keydown", keyDown, true);
      window.addEventListener("blur", cancel);
      row.addEventListener("lostpointercapture", cancel);
      cleanup.current = dispose;
    },
    [land, clearShifts, cancelExpansion, expandGroup],
  );

  return {
    draggedTrackId,
    draggedGroupIds,
    collapsedGroupIds,
    suppressClick,
    onPointerDown,
  };
}
