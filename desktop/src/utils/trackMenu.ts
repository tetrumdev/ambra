import { hasProviderWith } from "../hooks/useServiceAvailability";
import type { Track } from "../types/music";
import { showTrackCredits } from "./trackCredits";
import { createContext, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { GlobalTrackId } from "../types/music";

export const SongContextMenu = createContext(false);

/**
 * The area a menu stays inside: the sidebar or screen it opened in, a pixel in from that
 * view's border, else the window. The player bar always bounds it from below.
 */
export function menuBounds(menu: Element | null) {
  const rect = menu?.closest(".playbackSidebar, .appScreen")?.getBoundingClientRect();
  // A view with no size isn't laid out, so it bounds nothing.
  const view = rect?.width && rect.height ? rect : undefined;
  const inset = view ? 1 : 4;
  const bar = document.getElementById("bottomInfoBar")?.getBoundingClientRect();
  return {
    left: (view?.left ?? 0) + inset,
    right: (view?.right ?? window.innerWidth) - inset,
    bottom: Math.min(view?.bottom ?? Infinity, window.innerHeight, bar?.height ? bar.top : Infinity) - 4,
  };
}

/** Constrain the scrollable panel before measuring which side of the anchor fits. */
export function sizeTrackMenu(element: HTMLElement) {
  const bounds = menuBounds(element);
  element.style.setProperty("--menu-available-width", Math.max(0, bounds.right - bounds.left) + "px");
  element.style.maxWidth = "var(--menu-available-width)";
  element.style.maxHeight = Math.max(0, bounds.bottom - 4) + "px";
  // Resizing does not fire another focus event on an already selected row.
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused !== element && element.contains(focused)
    && element.scrollHeight > element.clientHeight) {
    focused.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }
  return bounds;
}

/** Keyboard button activation has no click count; a pointer contextmenu can also have detail 0. */
export function isKeyboardMenuClick(event: { type: string; detail: number }) {
  return event.type === "click" && event.detail === 0;
}

export function isEntityLink(target: EventTarget) {
  return target instanceof Element && target.closest(".entityLink") !== null;
}

function hasDirectSongAction(target: EventTarget) {
  return target instanceof Element &&
    target.closest(".entityLink, .trackPlayButton, [data-collection-menu-trigger]") !== null;
}

/** Suppress pointer clicks that precede a playback double-click. */
export function suppressSongClick(event: MouseEvent) {
  if (isKeyboardMenuClick(event) || hasDirectSongAction(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
}

export function playSongOnDoubleClick(event: MouseEvent, play: () => void) {
  if (event.button !== 0 || hasDirectSongAction(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  play();
}

export function songMenuPosition(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
  event.stopPropagation();
  if (isKeyboardMenuClick(event)) {
    const anchor = event.currentTarget;
    const rect = anchor.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom, flipY: rect.top, returnFocusTo: anchor };
  }
  return { x: event.clientX, y: event.clientY, flipY: event.clientY };
}

export type TrackPlaybackActions = {
  playTrack?: (trackId: GlobalTrackId) => void;
  playStandalone: (trackId: GlobalTrackId) => void;
  addToQueue: (trackId: GlobalTrackId) => void;
  playNext: (trackId: GlobalTrackId) => void;
};

export function trackPlaybackActions(trackId: GlobalTrackId | null, { playTrack, playStandalone, addToQueue, playNext }: TrackPlaybackActions) {
  const action = (id: string, iconId: string, label: string, icon: string, select: (trackId: GlobalTrackId) => void) => ({
    id, iconId, label, icon, onSelect: () => { if (trackId !== null) select(trackId); },
  });
  return [
    action("standalonePlay", "menuPlayIcon", "Standalone Play", "/play.svg", playStandalone),
    ...(playTrack ? [action("normalPlay", "menuPlayFromIcon", "Play from Here", "/skip.svg", playTrack)] : []),
    action("playNext", "menuPlayNextIcon", "Play Next", "/play-next.svg", playNext),
    action("addToQueue", "menuAddToQueueIcon", "Add to Queue", "/add-to-queue.svg", addToQueue),
  ];
}

export function pauseTrackAction(onSelect: () => void) {
  return { label: "Pause", icon: "/pause.svg", onSelect };
}

/**
 * The song whose item should look hovered: the one with a menu open, then the one whose menu just
 * closed. A menu's backdrop takes :hover off the item, and WebKit restores it only once the
 * pointer moves, so without the hold the item's hover styling blinks off and back on.
 */
export function useMenuHighlight(openId: string | null | undefined) {
  const [held, setHeld] = useState<string | null>(null);
  const previous = useRef(openId ?? null);
  // Layout effects run before paint, so the closing frame already shows the hold.
  useLayoutEffect(() => {
    if (previous.current && !openId) setHeld(previous.current);
    previous.current = openId ?? null;
  }, [openId]);
  useLayoutEffect(() => {
    if (!held) return;
    // Release only once the pointer leaves the held row: WebKit restores :hover a few frames late.
    const release = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-menu-open]")) return;
      setHeld(null);
    };
    document.addEventListener("pointermove", release);
    return () => document.removeEventListener("pointermove", release);
  }, [held]);
  return openId ?? held;
}

/** The credits entry of a song's menu; none while no service here has credits. */
export function creditsAction(track: Track | null) {
  return hasProviderWith("credits")
    ? [{ label: "Credits", icon: "/credits.svg", group: "details" as const, onSelect: () => showTrackCredits(track) }] : [];
}
