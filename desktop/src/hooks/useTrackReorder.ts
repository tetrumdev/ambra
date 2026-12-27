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
/** The gap before a bound song's first follower unfolds; each later gap is shorter, so the rest pour out faster. */
const PACKAGE_STAGGER_MS = 70;
const PACKAGE_STAGGER_DECAY = 0.72;
/** How far (px) the carried card's lower edge draws in as a bound song merges into it; the last, more. */
const GULP_PX = 3;
const LAST_GULP_PX = 8;
/** How long each bound song takes to be drawn into the carried card, and the gap before the next one goes. */
const DRAW_IN_MS = 230;
const DRAW_IN_STAGGER_MS = 35;
/** How far out (in rows) a drop's ripple reaches, as on mobile. */
const RIPPLE_ROWS = 6;

/**
 * The dropped row rebounds on landing, with a smaller, later dip in neighboring rows.
 * It lands LAND_MS after `after` (ms from now).
 */
function ripple(row: HTMLElement, after = 0) {
  if (
    !expressiveMotion() ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const rows = Array.from(row.parentElement?.children ?? []).filter(
    (element): element is HTMLElement =>
      element instanceof HTMLElement &&
      "trackId" in element.dataset &&
      // Bound songs still drawn into the carried card unfold on their own.
      !element.dataset.packageCarried,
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
    const timing = { duration: total, delay: after + LAND_MS + distance * 45 - sink };
    const keyframes = (at: (by: number) => string) => [
      {
        transform: at(0),
        easing: distance === 0 ? "cubic-bezier(0.33, 1, 0.68, 1)" : smooth,
      },
      { transform: at(-size), offset: sink / total, easing: smooth },
      {
        transform: at(size * 0.35),
        offset: (sink + rebound) / total,
        easing: smooth,
      },
      { transform: at(0) },
    ];
    element.animate(keyframes(scale), timing);
    // A bound song's line holds its place across, so it stays one line down the binding as the rows warp.
    const binding = element.querySelector<HTMLElement>(".trackBinding");
    if (!binding) return;
    const fromOrigin =
      binding.offsetLeft +
      binding.offsetWidth / 2 -
      parseFloat(getComputedStyle(element).transformOrigin);
    binding.animate(
      keyframes(by => `translateX(${(-by * across * fromOrigin) / (1 + by * across)}px)`),
      timing,
    );
  });
  waveBindings(rows, row, after);
}

/** How long the rows below take to start making room before a new one comes down among them. */
const DROP_IN_DELAY_MS = 80;

/** A row that arrives without a drag comes down into its slot as a carried one does; `rippling`, its neighbours feel it. */
export function dropIn(row: HTMLElement, rippling: boolean) {
  row.animate(
    [{ opacity: 0, translate: "0 -10px" }, { opacity: 1, translate: "0 0" }],
    { duration: LAND_MS, delay: DROP_IN_DELAY_MS, easing: "cubic-bezier(0.33, 1, 0.68, 1)", fill: "backwards" },
  );
  if (rippling) ripple(row, DROP_IN_DELAY_MS);
}

/** Stops a binding's running wave, so a new drop's wave takes over from it. */
const bindingWaves = new WeakMap<HTMLElement, () => void>();

/**
 * A drop sends a sideways wave down any bound songs' line, out from where it landed at the rows'
 * own pace. Every row draws its piece from the same wave, so the pieces still meet as one line.
 */
function waveBindings(rows: HTMLElement[], origin: HTMLElement, after: number) {
  const rowHeight = origin.offsetHeight || 1;
  const center = origin.offsetTop + rowHeight / 2;
  // The rows' ripple steps one row out every 45ms.
  const speed = rowHeight / 45;
  const amplitude = 3;
  const period = 320;
  const damping = 220;
  const pieces = rows.flatMap(row => {
    const binding = row.querySelector<HTMLElement>(".trackBinding");
    if (!binding) return [];
    bindingWaves.get(binding)?.();
    const height = binding.offsetHeight;
    const position = row.dataset.package;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "2");
    svg.append(path);
    binding.append(svg);
    binding.dataset.waving = "";
    return [{
      binding,
      svg,
      path,
      // Line ends meet the end circles' rims, as the straight line's do; joins reach a little into
      // the next row, so the rows' ripple can't open a gap between pieces.
      from: position === "first" ? height / 2 + 3 : -2,
      to: position === "last" ? height / 2 - 3 : height + 2,
      top: row.offsetTop + binding.offsetTop - center,
      height,
      width: binding.offsetWidth,
    }];
  });
  if (!pieces.length) return;
  const reach = Math.max(...pieces.map(piece => Math.abs(piece.top) + piece.height));
  const end = LAND_MS + reach / speed + damping * 5;
  const start = performance.now() + after;
  // Across at `y` (from where the drop landed) `elapsed` ms in: a damped swing, setting off later further out.
  const across = (y: number, elapsed: number) => {
    const since = elapsed - LAND_MS - Math.abs(y) / speed;
    if (since <= 0) return 0;
    return amplitude * Math.exp(-Math.abs(y) / (rowHeight * 2.5))
      * Math.sin((2 * Math.PI * since) / period) * Math.exp(-since / damping);
  };
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const piece of pieces) {
      piece.svg.remove();
      delete piece.binding.dataset.waving;
      piece.binding.style.removeProperty("--wave-x");
      bindingWaves.delete(piece.binding);
    }
  };
  const draw = (now: number) => {
    const elapsed = now - start;
    if (elapsed >= end) return stop();
    for (const piece of pieces) {
      const middle = piece.width / 2;
      let d = "";
      for (let y = piece.from; ; y = Math.min(piece.to, y + 4)) {
        d += `${d ? "L" : "M"}${(middle + across(piece.top + y, elapsed)).toFixed(2)},${y.toFixed(2)}`;
        if (y >= piece.to) break;
      }
      piece.path.setAttribute("d", d);
      piece.binding.style.setProperty(
        "--wave-x",
        `${across(piece.top + piece.height / 2, elapsed).toFixed(2)}px`,
      );
    }
    frame = requestAnimationFrame(draw);
  };
  for (const piece of pieces) bindingWaves.set(piece.binding, stop);
  draw(performance.now());
}

/** How the other rows part to make room for the carried one, and close up again. */
const shiftTransition = () =>
  reducedMotion() || lowGraphics()
    ? "none"
    : expressiveMotion()
      ? `transform 220ms ${motion.glide.easing}`
      : `transform ${motion.panel.duration}ms ${motion.panel.easing}`;
/** How long an edit is shown before its list confirms it; past this the list's own order shows again. */
const OPTIMISTIC_MS = 10000;

/** Lets go of a bound song's draw-in (see drawIn), so its slot can unfold. */
function showRow(scope: Element, id: string) {
  const row = scope.querySelector<HTMLElement>(`[data-track-id="${CSS.escape(id)}"]`);
  for (const animation of row?.getAnimations() ?? [])
    if (animation.id === "bind-draw-in") animation.cancel();
}

/**
 * The songs bound under a lifted one shrink and slide up under its card at (x, y), nearest first,
 * gathering speed as they go; their slots close together after (.libraryItem[data-package-carried]).
 * Only transform and opacity move, so it stays smooth however many there are. Returns when (ms) each
 * one disappears into the card.
 */
function drawIn(rows: HTMLElement[], x: number, y: number) {
  if (reducedMotion() || lowGraphics()) return [];
  return rows.map((row, index) => {
    const delay = (DRAW_IN_STAGGER_MS * (1 - 0.7 ** index)) / 0.3;
    const rect = row.getBoundingClientRect();
    const dx = x - (rect.left + rect.width / 2);
    // Toward the card's lower edge, gone before reaching it: the frosted card is see-through, so a
    // song still showing under it reads as passing over the held one.
    const dy = y + rect.height * 0.3 - (rect.top + rect.height / 2);
    const animation = row.animate(
      [
        { transform: "none", opacity: 1 },
        { opacity: 1, offset: 0.15 },
        { opacity: 0, offset: 0.7 },
        { transform: `translate(${dx}px, ${dy}px) scale(0.35)`, opacity: 0 },
      ],
      {
        duration: DRAW_IN_MS,
        delay,
        easing: "cubic-bezier(0.55, 0, 0.75, 0.45)",
        fill: "both",
      },
    );
    animation.id = "bind-draw-in";
    return delay + DRAW_IN_MS * 0.7;
  });
}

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
      delete row.dataset.landing;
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
  // A bound song's line stays in its slot while the copy sets down, so the binding's line holds together.
  row.dataset.landing = "";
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
  /** Songs a drag stays among (a bound song moving within its binding): drops past them land at their ends. */
  within?: (sourceId: string) => string[] | undefined;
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
    previousTops: Map<HTMLElement, number>;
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
    for (const id of pending.groupIds.slice(1)) showRow(pending.scope, id);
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
      const still = reducedMotion() || lowGraphics();
      const stagger = still ? 0 : PACKAGE_STAGGER_MS;
      // The first song sets down, then each of the rest unfolds under the one before it, gathering pace.
      const lead = still ? 0 : LAND_MS * 0.5;
      const at = extras.map((_, index) =>
        lead + (stagger * (1 - PACKAGE_STAGGER_DECAY ** index)) / (1 - PACKAGE_STAGGER_DECAY),
      );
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
        schedule(at[index], () => {
          showRow(scope, id);
          setCollapsedGroupIds((current) =>
            current.filter((collapsedId) => collapsedId !== id),
          );
        }),
      );
      schedule(at[at.length - 1], () => {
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
    clearShifts(false);
    // A fast release can interrupt the opening gap. Carry the unfinished distance
    // across the DOM reorder independently of the landing ripple's scale.
    const remaining = Array.from(pending.previousTops, ([element, top]) => ({
      element, delta: element.isConnected ? top - element.getBoundingClientRect().top : 0,
    }));
    for (const { element, delta } of remaining) {
      if (Math.abs(delta) < 0.5) continue;
      element.animate([{ translate: `0 ${delta}px` }, { translate: "0 0" }], motion.panel);
    }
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
          "[data-collection-menu-trigger], button:not([data-drag-handle]), input, select",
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
      const within =
        groupIds.length === 1
          ? latest.current.rules
              ?.within?.(sourceId)
              ?.filter((id) => latest.current.trackIds.includes(id))
          : undefined;
      const compact = (ids: string[]) =>
        group.size === 1 ? ids : ids.filter((id) => id === sourceId || !group.has(id));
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
      let moved = false;
      let ghost: Ghost | null = null;
      const gulps: number[] = [];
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

      // Reuse the index maps while the pointer stays in the same slot. Virtualized
      // rows can still enter the viewport and need the current translation.
      let previousIds: string[] | undefined;
      let previousRules: ReorderRules | undefined;
      let previousTarget: DropTarget | null = null;
      let now = new Map<string, number>();
      let then: Map<string, number> | null = null;
      function makeRoom(target: DropTarget | null) {
        const height = row.offsetHeight;
        const { trackIds, rules } = latest.current;
        if (previousIds !== trackIds || previousRules !== rules ||
          previousTarget?.trackId !== target?.trackId || previousTarget?.position !== target?.position) {
          if (previousIds !== trackIds) now = new Map(compact(trackIds).map((id, index) => [id, index]));
          const next = orderFor(target);
          then = next ? new Map(compact(next).map((id, index) => [id, index])) : null;
          previousTarget = target;
          previousIds = trackIds;
          previousRules = rules;
        }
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
          // A reversed row can still be sliding home when the pointer is released.
          // Retain it for the final position measurement and transition cleanup.
          shifted.current.set(element, shift);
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
          scope !== container && bounds.right > bounds.left && bounds.bottom > bounds.top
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
          const ends = within?.length
            ? within.map((id) => visibleIds.indexOf(id)).filter((at) => at >= 0)
            : [0, visibleIds.length - 1];
          const to = Math.max(
            Math.min(...ends),
            Math.min(
              Math.max(...ends),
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
        makeRoom(destination);
      }

      function scrollAtEdge() {
        frame = 0;
        if (moved) {
          moved = false;
          updateDestination();
        }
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
        // Moving within a binding, the list only scrolls toward the binding's own songs out of view.
        if (within?.length) {
          const end = container!.querySelector<HTMLElement>(
            `[data-track-id="${CSS.escape(speed < 0 ? within[0] : within[within.length - 1])}"]`,
          );
          const rect = end?.getBoundingClientRect();
          if (rect && (speed < 0 ? rect.top >= bounds.top : rect.bottom <= bounds.bottom))
            return;
        }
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
          const merges = drawIn(
            groupIds
              .slice(1)
              .flatMap(
                (id) =>
                  container!.querySelector<HTMLElement>(
                    `[data-track-id="${CSS.escape(id)}"]`,
                  ) ?? [],
              ),
            x,
            y,
          );
          // The card takes in each song as it disappears under it, the last with a bigger swallow.
          merges.forEach((at, index) =>
            gulps.push(
              window.setTimeout(
                () => ghost?.gulp(index === merges.length - 1 ? LAST_GULP_PX : GULP_PX),
                at,
              ),
            ),
          );
        }
        ghost?.follow(x, y);
        moved = true;
        if (!frame) frame = requestAnimationFrame(scrollAtEdge);
      }

      function dispose() {
        cancelAnimationFrame(frame);
        for (const gulp of gulps) window.clearTimeout(gulp);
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
        const previousTops = new Map<HTMLElement, number>();
        if (!reducedMotion() && !lowGraphics()) {
          for (const element of shifted.current.keys()) {
            if (!element.isConnected) continue;
            previousTops.set(element, element.getBoundingClientRect().top);
          }
        }
        landing.current = {
          previousTops,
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
