import { useEffect, useRef } from "react";
import "./ScrollbarOverlay.css";
import { drawThumb, overscrollOf } from "./scrollSquish";

/** Scroll areas that keep no scrollbar on purpose: lyrics and their credits roll. */
const BARE = ".lyricsViewport, .creditsSource";
const MINIMUM_THUMB_HEIGHT = 36;
const INSET = 3;
/** The thumb's hitbox, matching the main scrollbar's column. */
const HITBOX = 14;
/** A pointer this close to a scroll area's right edge brings its scrollbar up. */
const EDGE = 16;
const IDLE_MS = 700;

const scrollsVertically = (node: Element): node is HTMLElement =>
  node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY);

/**
 * One overlay scrollbar for every scroll area but the page's own (AppScrollbar draws that one):
 * menus, panels, dialogs, settings. It shows over whichever area is scrolling or has the pointer at
 * its right edge, can be dragged, and presses into an end while the area rubber-bands past it.
 */
export function ScrollbarOverlay({ exclude }: { exclude: HTMLElement | null }) {
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const thumb = thumbRef.current;
    if (!thumb) return;
    let target: HTMLElement | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let hovered = false;
    let drag: { pointerId: number; y: number; scroll: number } | null = null;
    let geometry = { maximumScroll: 0, height: 0, travel: 0 };
    let pointerFrame = 0;

    const place = () => {
      if (!target) return;
      if (!target.isConnected) { hide(); return; }
      const rect = target.getBoundingClientRect();
      const track = rect.height - INSET * 2;
      const maximumScroll = target.scrollHeight - target.clientHeight;
      const height = Math.min(track, Math.max(MINIMUM_THUMB_HEIGHT, (target.clientHeight / target.scrollHeight) * track));
      geometry = { maximumScroll, height, travel: track - height };
      const scrolled = maximumScroll > 0 ? Math.min(1, Math.max(0, target.scrollTop / maximumScroll)) : 0;
      thumb.style.left = `${rect.right - HITBOX}px`;
      thumb.style.top = `${rect.top + INSET}px`;
      thumb.style.height = `${height}px`;
      drawThumb(thumb, scrolled * geometry.travel, height, overscrollOf(target, maximumScroll));
    };

    // Follows an area that resizes, and goes with one that closes.
    const resized = new ResizeObserver(place);
    const hide = () => {
      clearTimeout(idleTimer);
      resized.disconnect();
      delete thumb.dataset.active;
      target = null;
    };
    const idle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (!hovered && !drag) delete thumb.dataset.active; }, IDLE_MS);
    };
    const show = (element: HTMLElement) => {
      if (target !== element) {
        resized.disconnect();
        resized.observe(element);
        target = element;
      }
      thumb.dataset.active = "true";
      place();
      idle();
    };
    const accepts = (node: EventTarget | null): node is HTMLElement =>
      node instanceof HTMLElement && node !== exclude && !node.closest(BARE) && node.scrollHeight > node.clientHeight + 1;

    const onScroll = (event: Event) => {
      if (accepts(event.target)) show(event.target);
    };
    /** The nearest area under `node` that scrolls up and down. */
    const scrollerOf = (node: EventTarget | null) => {
      for (let element = node instanceof Element ? node : null; element && element !== document.body; element = element.parentElement) {
        if (element === exclude) return null;
        if (scrollsVertically(element)) return accepts(element) ? element : null;
      }
      return null;
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const element = scrollerOf(event.target);
      if (!element) return;
      const maximumScroll = element.scrollHeight - element.clientHeight;
      if (event.deltaY > 0 ? element.scrollTop >= maximumScroll - 1 : element.scrollTop <= 0) show(element);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (drag || pointerFrame || event.pointerType !== "mouse") return;
      const { target: node, clientX } = event;
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = 0;
        if (node === thumb) return;
        const element = scrollerOf(node);
        if (element && clientX >= element.getBoundingClientRect().right - EDGE) show(element);
      });
    };

    const finishDrag = () => {
      if (!drag) return;
      const { pointerId } = drag;
      drag = null;
      delete thumb.dataset.dragging;
      if (thumb.hasPointerCapture(pointerId)) thumb.releasePointerCapture(pointerId);
      idle();
    };
    // Taken on the window's capture phase, before menus see it as a press outside them and close.
    const onThumbDown = (event: PointerEvent) => {
      if (event.target !== thumb || !target || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      drag = { pointerId: event.pointerId, y: event.clientY, scroll: target.scrollTop };
      thumb.setPointerCapture(event.pointerId);
      thumb.dataset.dragging = "true";
    };
    const onThumbMove = (event: PointerEvent) => {
      if (!drag || !target || drag.pointerId !== event.pointerId || geometry.travel <= 0) return;
      target.scrollTop = Math.min(geometry.maximumScroll, Math.max(0, drag.scroll + ((event.clientY - drag.y) / geometry.travel) * geometry.maximumScroll));
    };
    const onEnter = () => { hovered = true; };
    const onLeave = () => { hovered = false; idle(); };

    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("resize", place);
    window.addEventListener("blur", finishDrag);
    window.addEventListener("pointerdown", onThumbDown, true);
    thumb.addEventListener("pointermove", onThumbMove);
    thumb.addEventListener("pointerup", finishDrag);
    thumb.addEventListener("pointercancel", finishDrag);
    thumb.addEventListener("lostpointercapture", finishDrag);
    thumb.addEventListener("pointerenter", onEnter);
    thumb.addEventListener("pointerleave", onLeave);
    return () => {
      finishDrag();
      hide();
      cancelAnimationFrame(pointerFrame);
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("wheel", onWheel, { capture: true });
      document.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", finishDrag);
      window.removeEventListener("pointerdown", onThumbDown, true);
      thumb.removeEventListener("pointermove", onThumbMove);
      thumb.removeEventListener("pointerup", finishDrag);
      thumb.removeEventListener("pointercancel", finishDrag);
      thumb.removeEventListener("lostpointercapture", finishDrag);
      thumb.removeEventListener("pointerenter", onEnter);
      thumb.removeEventListener("pointerleave", onLeave);
    };
  }, [exclude]);

  return <div className="scrollbarOverlay" ref={thumbRef} aria-hidden="true" />;
}
