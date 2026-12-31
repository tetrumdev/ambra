import { visitingFriend } from "../api/serverConnection";
import { hasProviderWith } from "../hooks/useServiceAvailability";
import type { Track } from "../types/music";
import { showTrackCredits } from "./trackCredits";
import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";

/**
 * The area a menu stays inside: the sidebar or screen it opened in, a pixel in from that
 * view's border, else the window. The player bar bounds it from below, unless the menu opens
 * from within the bar, at fromY.
 */
export function menuBounds(menu: Element | null, fromY = 0) {
  const rect = menu?.closest(".playbackSidebar, .appScreen")?.getBoundingClientRect();
  // A view with no size isn't laid out, so it bounds nothing.
  const view = rect?.width && rect.height ? rect : undefined;
  const inset = view ? 1 : 4;
  const bar = document.getElementById("bottomInfoBar")?.getBoundingClientRect();
  return {
    left: (view?.left ?? 0) + inset,
    right: (view?.right ?? window.innerWidth) - inset,
    bottom: Math.min(view?.bottom ?? Infinity, window.innerHeight, bar?.height && fromY < bar.top ? bar.top : Infinity) - 4,
  };
}

/** Constrain the scrollable panel before measuring which side of the anchor fits. */
export function sizeTrackMenu(element: HTMLElement, fromY?: number) {
  const bounds = menuBounds(element, fromY);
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

/** Links and buttons inside a song row do their own thing; anywhere else on it selects or plays the song. */
export function hasDirectSongAction(target: EventTarget) {
  return target instanceof Element && target.closest(".entityLink, button") !== null;
}

export function playSongOnDoubleClick(event: MouseEvent, play: () => void) {
  if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || hasDirectSongAction(event.target)) return;
  event.preventDefault();
  play();
}

/** Where a menu opens, named as its props. */
export type MenuPosition = { xPos: number; yPos: number; flipY: number; alignEnd?: boolean; returnFocusTo?: HTMLElement };

/** A right-click opens its menu at the pointer; a menu button opens it lined up below itself. */
export function songMenuPosition(event: MouseEvent<HTMLElement>): MenuPosition {
  event.preventDefault();
  event.stopPropagation();
  if (event.type === "contextmenu") return { xPos: event.clientX, yPos: event.clientY, flipY: event.clientY };
  const button = event.currentTarget;
  const { right, bottom, top } = button.getBoundingClientRect();
  return { xPos: right, yPos: bottom + 4, flipY: top - 4, alignEnd: true, returnFocusTo: isKeyboardMenuClick(event) ? button : undefined };
}

type TrackPlaybackActions = {
  /** Set while the song plays: offers Pause in Play From Here's place. */
  pause?: () => void;
  /** Plays the song and carries on through its list; left out where there is no list to carry on through. */
  play?: () => void;
  playOnly: () => void;
  playNext: () => void;
  addToQueue: () => void;
};

export function trackPlaybackActions({ pause, play, playOnly, playNext, addToQueue }: TrackPlaybackActions) {
  const queueing = [
    { id: "playNext", label: "Play Next", icon: "/play-next.svg", onSelect: playNext },
    { id: "addToQueue", label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: addToQueue },
  ];
  // A friend adds to the queue; what plays now isn't theirs to replace.
  if (visitingFriend()) return queueing;
  return [
    ...(pause ? [{ label: "Pause", icon: "/pause.svg", onSelect: pause }] : []),
    { label: "Play Alone", icon: "/play.svg", onSelect: playOnly },
    ...(play && !pause ? [{ label: "Play From Here", icon: "/skip.svg", onSelect: play }] : []),
    ...queueing,
  ];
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
