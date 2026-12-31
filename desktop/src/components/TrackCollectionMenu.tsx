import { TextField } from "../design-system/TextField";
import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import "./TrackMenus.css";
import { ProviderIcon } from "./ProviderIcon";
import { musicProviderName } from "../utils/musicProviderName";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Playlist, Track } from "../types/music";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { moveMenuFocus } from "../design-system/menuNavigation";
import { TrackMenuBackdrop } from "./TrackMenuBackdrop";
import { showTrackVersions } from "../utils/trackVersions";
import { sizeTrackMenu } from "../utils/trackMenu";
import { slideDetails } from "../utils/detailsMotion";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { downloadActions } from "../utils/downloadActions";
import { visitingFriend } from "../api/serverConnection";
import type { PlaylistGroup } from "../utils/preferences";

export type PlaylistMenuOptions = {
  playlists: Playlist[];
  onAdd: (playlistId: string, trackId: string) => boolean | Promise<boolean>;
  onCreate: (name: string, trackId: string) => boolean | Promise<boolean>;
  /** Adds several songs at once, in order, e.g. a whole album. */
  onAddTracks: (playlistId: string, tracks: Track[]) => boolean | Promise<boolean>;
  onCreateWithTracks: (name: string, tracks: Track[]) => boolean | Promise<boolean>;
  /** Which groups show expanded, remembered between pickers. */
  groups: Partial<Record<PlaylistGroup, boolean>>;
  onToggleGroup: (group: PlaylistGroup, expanded: boolean) => void;
  likes?: Likes;
};
/** The liked songs, and how songs join them, or leave them once all are liked. */
export type Likes = { ids: ReadonlySet<string>; toggle: (tracks: Track[]) => void };

export type TrackCollectionAction = {
  id?: string;
  label: string;
  icon: string;
  group?: "download" | "details" | "remove";
  disabled?: boolean;
  /** Still offered when the song's service is signed out, e.g. removing it. */
  whenUnavailable?: boolean;
  onSelect?: () => void;
  /** Opens these beside the menu, as Add to Playlist opens its picker. */
  submenu?: TrackCollectionAction[];
};

type TrackCollectionMenuProps = {
  onClose: () => void;
  xPos: number;
  yPos: number;
  actions: TrackCollectionAction[];
  trackId: string;
  playlistOptions?: PlaylistMenuOptions;
  /** "above" opens upward from yPos, for menus anchored near the bottom of the window. */
  placement?: "below" | "above";
  /** Where a downward menu opens upward from instead, when it would run into the player bar. */
  flipY?: number;
  /** Songs a collection menu (no single song) adds to a playlist; null while they load. */
  tracks?: Track[] | null;
  /** The trigger already says Add to Playlist, so open its picker directly. */
  startWithPlaylistPicker?: boolean;
  /** Set when the keyboard opened the menu: focus starts on its first action and returns here. */
  returnFocusTo?: HTMLElement;
  /** xPos is the menu's right edge, for a menu lined up under the trigger that opened it. */
  alignEnd?: boolean;
  /** False where the menu brings its own download action. */
  downloads?: boolean;
  /** The menu's song, which offers its Versions. */
  track?: Track;
  /** Puts a chosen version in the song's place; without it, choosing a version plays it. */
  replaceTrack?: (copy: Track) => void;
};

const PLAYLISTS = "Add to Playlist";
/** Resting on an item opens its submenu after this long. */
const OPEN_MS = 80;
/** An open submenu stays while the pointer heads for it across other items, until it rests on one this long. */
const REST_MS = 100;
/** Shorter moves than this many pixels don't tell where the pointer is heading. */
const HEADING_PX = 4;
/** The playlist picker moves up from its item only for this much height; past that it scrolls. */
const PICKER_ROOM = 360;

type Point = { x: number; y: number };

/** Whether the pointer, carrying on the way it moved, would reach the open submenu. */
function headsForFlyout(from: Point, to: Point) {
  const flyout = document.querySelector<HTMLElement>(".menuFlyout:not([data-menu-ghost])");
  if (!flyout) return false;
  const box = flyout.getBoundingClientRect();
  const left = (flyout.dataset.side === "left" ? box.right : box.left) - to.x;
  const across = to.x - from.x;
  if (across * left <= 0) return false;
  const y = to.y + (to.y - from.y) / across * left;
  return y >= box.top && y <= box.bottom;
}

/** Where the submenu that is closing was, for one opening in the same moment to move over from. */
let closingFlyout: DOMRect | undefined;

/** A submenu beside the item that opens it. On the page itself, so the view the menu opened in can't clip it. */
function MenuFlyout({ trigger, picker, focusFirst, onEnter, onKeyDown, children }: {
  trigger: HTMLElement;
  /** The playlist picker, which has a field and groups rather than plain actions. */
  picker: boolean;
  /** Opened from the keyboard, which moves into it. */
  focusFirst: boolean;
  onEnter: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useFadeOutOnUnmount(panel);
  useLayoutEffect(() => {
    const element = panel.current;
    const menu = trigger.closest<HTMLElement>("#trackCollectionMenu");
    if (!element || !menu) return;
    let top = Infinity;
    const place = () => {
      const bounds = sizeTrackMenu(element, Infinity);
      const beside = menu.getBoundingClientRect();
      const width = element.offsetWidth;
      const overlap = 4;
      const side = beside.right - overlap + width <= bounds.right || beside.left + overlap - width < bounds.left ? "right" : "left";
      const left = Math.max(bounds.left, Math.min(side === "right" ? beside.right - overlap : beside.left + overlap - width, bounds.right - width));
      // From the layout rather than the item's rect, which is still settling as the menu opens.
      const start = Math.max(4, beside.top + trigger.offsetTop - menu.scrollTop - overlap);
      const tallest = bounds.bottom - 4;
      element.style.maxHeight = `${Math.max(bounds.bottom - start, picker ? Math.min(PICKER_ROOM, tallest) : tallest)}px`;
      // Written straight to the element: a render would land a frame late while a group slides open.
      element.style.left = `${left}px`;
      // Once moved up it comes back only as far as its item, so a group's heading stays under the pointer that closes it.
      const height = element.offsetHeight;
      top = Math.max(4, Math.min(start, bounds.bottom - height, Math.max(top, start + trigger.offsetHeight - height)));
      element.style.top = `${top}px`;
      element.dataset.side = side;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [trigger, picker]);
  // After the effect that places it.
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const to = element.getBoundingClientRect();
    if (closingFlyout && to.width && to.height) {
      element.dataset.follows = "";
      element.style.setProperty("--flyout-from", `${closingFlyout.left - to.left}px ${closingFlyout.top - to.top}px`);
      element.style.setProperty("--flyout-from-scale", `${closingFlyout.width / to.width} ${closingFlyout.height / to.height}`);
    }
    return () => {
      closingFlyout = element.getBoundingClientRect();
      queueMicrotask(() => { closingFlyout = undefined; });
    };
  }, []);
  useLayoutEffect(() => {
    if (focusFirst) panel.current?.querySelector<HTMLElement>(picker ? "summary, input" : ".menuItem:not(:disabled)")?.focus();
  }, [focusFirst, picker]);
  return createPortal(
    <div ref={panel} className="menuFlyout uiMenu uiMenuPopup" role={picker ? "dialog" : "menu"} aria-label={trigger.dataset.submenu}
      data-picker={picker || undefined}
      onPointerEnter={onEnter} onKeyDown={onKeyDown}
      onPointerMove={picker ? undefined : event => (event.target as Element).closest<HTMLElement>(".menuItem")?.focus({ preventScroll: true })}
      // React passes a portal's clicks on to the menu's backdrop, which closes on them.
      onClick={event => event.stopPropagation()}>
      {children}
    </div>,
    document.body,
  );
}

export function TrackCollectionMenu({ onClose, xPos, yPos, actions, trackId, playlistOptions, placement = "below", flipY, tracks, startWithPlaylistPicker = false, returnFocusTo, downloads = true, alignEnd = false, track, replaceTrack }: TrackCollectionMenuProps) {
  const collection = tracks !== undefined;
  const connected = useServiceAvailability();
  // A menu for no single song (a playlist's, a page's) has no song that could be missing.
  const available = !trackId || isTrackAvailable(trackId, connected);
  if (!available) { actions = actions.filter(action => action.whenUnavailable); playlistOptions = undefined; }
  // A friend has no library or playlists on the server to add to.
  if (visitingFriend()) {
    actions = actions.filter(action => action.label !== "Add to Library");
    if (!startWithPlaylistPicker) playlistOptions = undefined;
  }
  // Offered for a missing song where it can be replaced: another service's copy is how it comes back.
  if (track && track.provider !== "local" && (available || replaceTrack)) {
    actions = [{
      label: "Versions", icon: "/versions.svg", group: "details" as const, whenUnavailable: true,
      onSelect: () => showTrackVersions({ track, onReplace: replaceTrack }),
    }, ...actions];
  }
  const likes = playlistOptions?.likes;
  const songs = track ? [track] : tracks ?? [];
  if (likes && songs.length && !startWithPlaylistPicker) {
    const unliked = songs.filter(song => !likes.ids.has(song.globalId)).length;
    const count = songs.length > 1 ? ` ${unliked || songs.length} Song${unliked === 1 ? "" : "s"}` : "";
    actions = [...actions, { label: `${unliked ? "Like" : "Unlike"}${count}`, icon: unliked ? "/heart.svg" : "/heart-fill.svg", onSelect: () => likes.toggle(songs) }];
  }
  // Every song's edit menu manages its downloads; collection menus (no song) bring their own.
  if (downloads && trackId) actions = [...actions, ...downloadActions([trackId], track?.name, available)];
  /** The open submenu, by its item's label. */
  const [flyout, setFlyout] = useState<{ label: string; focus: boolean } | null>(null);
  const aimed = useRef<Element | null>(null);
  /** Where the pointer was when its heading was last judged. */
  const aimedFrom = useRef<Point | null>(null);
  const aimTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(aimTimer.current), []);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  function openFlyout(label: string, focus: boolean) {
    clearTimeout(aimTimer.current);
    setFlyout({ label, focus });
  }
  /** The pointer is over this item: its submenu opens once it rests there, or at once in place of another it isn't heading for. */
  function aim(item: HTMLElement, to: Point) {
    const from = aimedFrom.current ?? to;
    const moved = Math.hypot(to.x - from.x, to.y - from.y) >= HEADING_PX;
    if (moved || !aimedFrom.current) aimedFrom.current = to;
    if (aimed.current === item && !(flyout && moved)) return;
    aimed.current = item;
    clearTimeout(aimTimer.current);
    const label = item.dataset.submenu;
    if (label === flyout?.label) return;
    const show = () => setFlyout(label ? { label, focus: false } : null);
    if (flyout && moved && !headsForFlyout(from, to)) show();
    else aimTimer.current = setTimeout(show, flyout ? REST_MS : OPEN_MS);
  }
  const findTrigger = (label: string) =>
    [...panel.current?.querySelectorAll<HTMLElement>("[data-submenu]") ?? []].find(item => item.dataset.submenu === label);
  function handleFlyoutKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!flyout) return;
    if (event.key === "ArrowLeft" && !(event.target as Element).matches("input")) {
      event.preventDefault();
      event.stopPropagation();
      findTrigger(flyout.label)?.focus();
      setFlyout(null);
    } else if (event.key === "Tab" && flyout.label !== PLAYLISTS) {
      event.preventDefault();
      onClose();
    } else moveMenuFocus(event);
  }
  async function save(action: () => boolean | Promise<boolean>) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (await action()) {
        if (panel.current) onClose();
      } else setError("Could not save this playlist. Please try again.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save this song. Please try again.");
    } finally {
      setSaving(false);
    }
  }
  useFadeOutOnUnmount(panel);
  const [position, setPosition] = useState({ left: xPos, top: yPos, above: placement === "above" });
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const reposition = () => {
      const bounds = sizeTrackMenu(element, placement === "above" ? Infinity : yPos);
      const { width, height } = element.getBoundingClientRect();
      // A menu opened at the cursor turns to its left at the view's edge; one already lined up
      // with its trigger fits, and a wider playlist chooser only shifts in.
      const naturalWidth = element.offsetWidth || width;
      const turn = alignEnd || (xPos + naturalWidth > bounds.right && xPos - naturalWidth >= bounds.left);
      const left = Math.max(bounds.left, Math.min(turn ? xPos - naturalWidth : xPos, bounds.right - naturalWidth));
      // Only the menu's natural size decides the flip, so its open/close scale never flips it back.
      const naturalHeight = element.offsetHeight || height;
      const bottom = bounds.bottom;
      const above = placement === "above"
        || (flipY !== undefined && yPos + naturalHeight > bottom && flipY - naturalHeight >= 4);
      const top = Math.max(4, Math.min(above ? (placement === "above" ? yPos : flipY!) - naturalHeight : yPos, bottom - naturalHeight));
      setPosition(current => current.left === left && current.top === top && current.above === above ? current : { left, top, above });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(element);
    window.addEventListener("resize", reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [xPos, yPos, placement, flipY, alignEnd]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const target = startWithPlaylistPicker ? element.querySelector<HTMLElement>(".playlistMenuGroup summary, input")
      : returnFocusTo ? element.querySelector<HTMLElement>(".menuItem:not(:disabled)") : null;
    if (returnFocusTo) element.dataset.navigation = "keyboard";
    (target ?? element).focus({ preventScroll: !target });
  }, []);
  useEffect(() => () => {
    if (returnFocusTo?.isConnected) returnFocusTo.focus({ preventScroll: true });
  }, [returnFocusTo]);
  function renderActions(group: TrackCollectionAction["group"], list = actions) {
    return list.filter(action => action.group === group).map(action => action.submenu ? (
      <button type="button" role="menuitem" aria-haspopup="menu" key={action.id ?? action.label} className="menuItem playlistPickerTrigger"
        data-submenu={action.label} data-group={group} disabled={action.disabled} aria-expanded={flyout?.label === action.label}
        onClick={event => openFlyout(action.label, event.detail === 0)}>
        <img className="menuIcon" src={action.icon} alt="" aria-hidden="true" />
        <span className="menuItemLabel">{action.label}</span>
        <DropdownChevron />
      </button>
    ) : (
      <button type="button" role="menuitem" key={action.id ?? action.label} className="menuItem"
        data-action={action.id} data-group={group} disabled={action.disabled}
        onClick={() => { action.onSelect?.(); onClose(); }}>
        <img className="menuIcon" src={action.icon} alt="" aria-hidden="true" />
        <span className="menuItemLabel">{action.label}</span>
      </button>
    ));
  }
  const picker = playlistOptions && <>
      <div className="playlistMenuList">
        {playlistOptions.playlists.length === 0 && <p>No playlists yet. Create one below.</p>}
        {[...new Set([undefined, ...playlistOptions.playlists.map(playlist => playlist.provider)])].map(provider => {
          const playlists = playlistOptions.playlists.filter(playlist => playlist.provider === provider);
          if (!playlists.length) return null;
          return <details className="playlistMenuGroup playlistDropdown" key={provider ?? "ambra"}
            open={playlistOptions.groups[provider ?? "ambra"] !== false} onToggle={event => playlistOptions.onToggleGroup(provider ?? "ambra", event.currentTarget.open)}>
            <summary onClick={slideDetails}><DropdownChevron /><ProviderIcon provider={provider ?? "local"} label="" />{provider ? musicProviderName(provider) : "AMBRA"}</summary>
            <div>{playlists.map(playlist => {
          const added = collection
            ? Boolean(tracks?.length) && tracks!.every(track => playlist.trackIds.includes(track.globalId))
            : playlist.trackIds.includes(trackId);
          return <button type="button" className="menuItem" key={playlist.id} data-added={added || undefined}
            aria-label={added ? `${playlist.name}, already added` : undefined} disabled={added || saving || (collection && !tracks?.length)} onClick={() => {
            void save(() => collection ? playlistOptions.onAddTracks(playlist.id, tracks ?? []) : playlistOptions.onAdd(playlist.id, trackId));
          }}><span>{playlist.name}</span>{added && <img src="/check.svg" alt="" />}</button>;
            })}</div>
          </details>;
        })}
      </div>
      <form className="playlistMenuCreate" onSubmit={event => {
        event.preventDefault();
        if (!name.trim() || saving || (collection && !tracks?.length)) return;
        void save(() => collection ? playlistOptions.onCreateWithTracks(name, tracks ?? []) : playlistOptions.onCreate(name, trackId));
      }}>
        <TextField aria-label="New AMBRA playlist name" placeholder="New playlist" value={name} onChange={event => { setName(event.target.value); setError(null); }} />
        <button className="uiButton uiButtonPrimary" type="submit" disabled={!name.trim() || saving || (collection && !tracks?.length)}>{saving ? "Saving…" : "Create"}</button>
        {error && <span role="alert">{error}</span>}
      </form>
  </>;
  const submenu = flyout && actions.find(action => action.submenu && action.label === flyout.label)?.submenu;
  const flyoutContent = !flyout ? null : submenu ? <div className="menuSubList">{renderActions(undefined, submenu)}{renderActions("remove", submenu)}</div>
    : flyout.label === PLAYLISTS ? picker : null;
  const flyoutTrigger = flyout && findTrigger(flyout.label);
  return (
    <TrackMenuBackdrop onClose={onClose}>
      <div ref={panel} id="trackCollectionMenu" className="uiMenu uiMenuPopup" tabIndex={-1} data-instant={returnFocusTo ? "" : undefined}
        role={startWithPlaylistPicker ? "dialog" : "menu"} aria-label={startWithPlaylistPicker ? PLAYLISTS : "Actions"}
        data-above={position.above || undefined}
        onPointerMove={event => {
          // Only one action is lit at a time: the pointer takes over from the arrow keys, and they take it back.
          delete event.currentTarget.dataset.navigation;
          // A playlist name being typed beside the menu keeps its field.
          if (startWithPlaylistPicker || name) return;
          const item = (event.target as Element).closest<HTMLElement>(".menuItem");
          if (!item) return;
          item.focus({ preventScroll: true });
          aim(item, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={event => {
          const target = event.target as HTMLElement;
          if (event.key === "Tab" && !startWithPlaylistPicker) {
            event.preventDefault();
            onClose();
          } else if (event.key === "ArrowLeft" && startWithPlaylistPicker && !target.matches("input")) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === "ArrowRight" && target.dataset.submenu) {
            event.preventDefault();
            event.stopPropagation();
            openFlyout(target.dataset.submenu, true);
          } else if (moveMenuFocus(event)) {
            event.currentTarget.dataset.navigation = "keyboard";
            clearTimeout(aimTimer.current);
            setFlyout(null);
          }
        }} style={{ left: position.left, top: position.top, width: startWithPlaylistPicker ? 220 : "max-content" }}
        onClick={event => event.stopPropagation()}>
        {startWithPlaylistPicker && playlistOptions ? <>
          <button type="button" className="menuItem menuBack" aria-label="Close playlist picker" onClick={onClose}><DropdownChevron />Add to Playlist</button>
          {picker}
        </> : <>
          {renderActions(undefined)}
          {playlistOptions && (
            <button type="button" role="menuitem" aria-haspopup="dialog" data-submenu={PLAYLISTS} aria-expanded={flyout?.label === PLAYLISTS}
              className="menuItem playlistPickerTrigger" disabled={collection && !tracks?.length}
              onClick={event => openFlyout(PLAYLISTS, event.detail === 0)}>
              <img className="menuIcon" src="/playlist-add.svg" alt="" aria-hidden="true" />
              Add to Playlist
              <DropdownChevron />
            </button>
          )}
          {renderActions("download")}
          {renderActions("details")}
          {renderActions("remove")}
        </>}
      </div>
      {flyout && flyoutTrigger && flyoutContent && (
        <MenuFlyout key={flyout.label} trigger={flyoutTrigger} picker={flyout.label === PLAYLISTS} focusFirst={flyout.focus}
          onEnter={() => { clearTimeout(aimTimer.current); aimed.current = aimedFrom.current = null; }} onKeyDown={handleFlyoutKey}>
          {flyoutContent}
        </MenuFlyout>
      )}
    </TrackMenuBackdrop>
  );
}
