import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { moveTrackId, type DropPosition } from "../utils/trackCollectionOrder";
import { haptic } from "../utils/haptics";

type DropTarget = { trackId: string; position: DropPosition };

/** Custom drop rules, such as packaged songs moving together; by default any row takes a drop. */
export type ReorderRules = {
  /** Where a drop over this row actually lands, or null when the dragged song can't go there. */
  resolve: (sourceId: string, target: DropTarget) => DropTarget | null;
  move: (trackIds: string[], sourceId: string, target: DropTarget) => string[];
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
  const latest = useRef({ trackIds, reorderTracks, onStart, scrollRef, dropScopeRef, rules });
  latest.current = { trackIds, reorderTracks, onStart, scrollRef, dropScopeRef, rules };
  const cleanup = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const [draggedTrackId, setDraggedTrackId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  useEffect(() => () => cleanup.current?.(), []);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>, index: number) => {
    suppressClick.current = false;
    if (!latest.current.reorderTracks || event.button !== 0 || !event.isPrimary || event.pointerType === "touch") return;
    const target = event.target as HTMLElement;
    if (target.closest("[data-collection-menu-trigger], button:not([data-playback-menu-trigger], [data-drag-handle]), input, select")) return;
    const row = event.currentTarget;
    if (row.dataset.selecting) return;
    const container = row.parentElement;
    const sourceId = latest.current.trackIds[index];
    if (!container || !sourceId) return;
    cleanup.current?.();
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
    const previousScrollBehavior = scroller.style.scrollBehavior;

    function scrollViewport() {
      const scrollBounds = scroller.getBoundingClientRect();
      const columns = container!.querySelector(".columnInfo")?.getBoundingClientRect();
      const playerHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--player-height")) || 0;
      return {
        left: scrollBounds.left,
        right: scrollBounds.right,
        top: Math.max(0, scrollBounds.top, columns?.bottom ?? scrollBounds.top),
        bottom: Math.min(scrollBounds.bottom, window.innerHeight - playerHeight),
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

    // Where the drop line sits: after one row and before the next are the same line.
    function lineOf(target: DropTarget | null) {
      if (!target) return null;
      const index = latest.current.trackIds.indexOf(target.trackId);
      return index < 0 ? `${target.trackId}:${target.position}` : index + (target.position === "after" ? 1 : 0);
    }

    function updateDestination() {
      const line = lineOf(destination);
      const bounds = viewport();
      // Anywhere on screen counts: past the list's visible edges, the nearest row inside them is the target.
      const pointX = Math.min(Math.max(x, bounds.left + 1), bounds.right - 1);
      const pointY = Math.min(Math.max(y, bounds.top + 1), bounds.bottom - 1);
      const over = bounds.right > bounds.left && bounds.bottom > bounds.top
        ? document.elementFromPoint(pointX, pointY)?.closest<HTMLElement>("[data-track-id]") : null;
      destination = null;
      if (over && (scope === container ? over.parentElement === container : scope.contains(over)) && over.dataset.trackId !== sourceId) {
        const rect = over.getBoundingClientRect();
        destination = {
          trackId: over.dataset.trackId!,
          position: pointY < rect.top + rect.height / 2 ? "before" : "after",
        };
        const rules = latest.current.rules;
        if (rules) destination = rules.resolve(sourceId, destination);
      }
      const next = destination;
      // A tick each time the line moves past a song.
      if (next && lineOf(next) !== line) haptic();
      setDropTarget(current => current?.trackId === next?.trackId && current?.position === next?.position ? current : next);
    }

    function scrollAtEdge() {
      // Section bounds constrain drops; scrolling follows the visible scroller edges, at any x, and
      // keeps speeding up past them (over the header's fade or the player) the further the pointer goes.
      const bounds = scrollViewport();
      const edge = Math.min(48, (bounds.bottom - bounds.top) / 3);
      const into = (bounds.top + edge - y) > 0 ? -(bounds.top + edge - y) : Math.max(0, y - (bounds.bottom - edge));
      const speed = Math.sign(into) * Math.min(80, 12 * Math.abs(into) / edge);
      if (speed) scroller.scrollTop += speed;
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
        latest.current.onStart();
        frame = requestAnimationFrame(scrollAtEdge);
      }
      updateDestination();
    }

    function dispose() {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("blur", cancel);
      row.removeEventListener("lostpointercapture", cancel);
      if (row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
      scroller.style.scrollBehavior = previousScrollBehavior;
      delete document.documentElement.dataset.trackReordering;
      cleanup.current = null;
    }

    function stop() {
      dispose();
      setDraggedTrackId(null);
      setDropTarget(null);
      // Keep the synthetic click suppressed until the next pointer press.
    }

    function finish(upEvent: PointerEvent) {
      if (upEvent.pointerId !== pointerId) return;
      x = upEvent.clientX;
      y = upEvent.clientY;
      if (dragging) updateDestination();
      const dropped = destination;
      stop();
      if (dragging && dropped) {
        const { trackIds, rules } = latest.current;
        latest.current.reorderTracks?.(rules
          ? rules.move(trackIds, sourceId, dropped)
          : moveTrackId(trackIds, sourceId, dropped.trackId, dropped.position));
      }
    }

    function cancel() { stop(); }
    function keyDown(keyEvent: KeyboardEvent) {
      if (keyEvent.key === "Escape") {
        keyEvent.preventDefault();
        stop();
      }
    }

    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("blur", cancel);
    row.addEventListener("lostpointercapture", cancel);
    cleanup.current = dispose;
  }, []);

  return { draggedTrackId, dropTarget, suppressClick, onPointerDown };
}
