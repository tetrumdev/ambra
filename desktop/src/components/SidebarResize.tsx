import { useInsertionEffect, useLayoutEffect, useRef, useState } from "react";
import "./SidebarResize.css";

const MIN_PAGE_WIDTH = 500;

/**
 * A drag handle on a sidebar's inner edge. The width goes on the app viewport as `property`, for
 * every layout that sits beside the sidebar, and is saved once a drag or key press settles.
 */
export function SidebarResize({ edge, property, label, controls, min: minWidth, max: maxWidth, defaultWidth, preferredWidth, onResize }: {
  /** The sidebar's edge the handle sits on: a right-hand sidebar is dragged by its left edge. */
  edge: "left" | "right";
  property: string;
  label: string;
  controls?: string;
  min: number;
  max: number;
  defaultWidth: (windowWidth: number) => number;
  preferredWidth: number | null;
  onResize: (width: number) => void;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const [requestedWidth, setRequestedWidth] = useState(preferredWidth);
  const min = Math.min(minWidth, windowWidth);
  const max = Math.min(maxWidth, Math.max(min, windowWidth - MIN_PAGE_WIDTH));
  const clampWidth = (width: number) => Math.min(max, Math.max(min, Math.round(width)));
  const width = clampWidth(requestedWidth ?? defaultWidth(windowWidth));
  // Dragging toward the sidebar's outer edge narrows it.
  const grow = edge === "left" ? -1 : 1;

  useLayoutEffect(() => {
    const syncWindowWidth = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", syncWindowWidth);
    return () => window.removeEventListener("resize", syncWindowWidth);
  }, []);
  // A sidebar opening beside a page already there sets its width before the page's lists measure themselves,
  // which would otherwise lay the page out at its old width first. The app's own first render has no viewport yet.
  useInsertionEffect(() => {
    document.querySelector<HTMLElement>(".appViewport")?.style.setProperty(property, `${width}px`);
  }, [property, width]);
  useLayoutEffect(() => {
    const viewport = handle.current?.closest<HTMLElement>(".appViewport");
    viewport?.style.setProperty(property, `${width}px`);
    return () => { viewport?.style.removeProperty(property); };
  }, [property, width]);
  // Unmounted mid-drag, the page must not keep the resize cursor.
  useLayoutEffect(() => () => {
    if (drag.current) document.documentElement.removeAttribute("data-sidebar-resizing");
  }, []);

  // Dragging saves once, where it stops.
  function resize(next: number, settled = true) {
    setRequestedWidth(clampWidth(next));
    if (settled) onResize(clampWidth(next));
  }

  return (
    <div className="sidebarResize" data-edge={edge} ref={handle} role="separator" tabIndex={0}
      aria-label={label} aria-controls={controls} aria-orientation="vertical"
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={`${width} pixels`}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        const target = event.currentTarget;
        drag.current = { pointerId: event.pointerId, x: event.clientX, width };
        target.setPointerCapture(event.pointerId);
        target.setAttribute("data-resizing", "");
        // A root flag rather than `:root:has(...)`, which restyled the whole page on every DOM insertion.
        document.documentElement.setAttribute("data-sidebar-resizing", "");
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) resize(start.width + grow * (event.clientX - start.x), false);
      }}
      onLostPointerCapture={event => {
        if (drag.current?.pointerId !== event.pointerId) return;
        drag.current = null;
        event.currentTarget.removeAttribute("data-resizing");
        document.documentElement.removeAttribute("data-sidebar-resizing");
        onResize(width);
      }}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const step = event.shiftKey ? 40 : 10;
        switch (event.key) {
          case "ArrowLeft": resize(width - grow * step); break;
          case "ArrowRight": resize(width + grow * step); break;
          case "Home": resize(min); break;
          case "End": resize(max); break;
          default: return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
    />
  );
}
