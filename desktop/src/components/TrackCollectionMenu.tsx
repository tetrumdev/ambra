import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import "./TrackMenus.css";
import { ProviderIcon } from "./ProviderIcon";
import { musicProviderName } from "../utils/musicProviderName";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Playlist, Track } from "../types/music";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { moveMenuFocus } from "../design-system/menuNavigation";
import { TrackMenuBackdrop } from "./TrackMenuBackdrop";
import { showTrackVersions } from "../utils/trackVersions";
import { sizeTrackMenu } from "../utils/trackMenu";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { downloadLabel, isDownloadable, isDownloadedOnServer, offlineSource, openDownloadDialog, removeLocalDownloads, removeServerDownloads } from "../utils/offlineDownloads";
import { serverOnline } from "../api/serverConnection";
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
};

export type TrackCollectionAction = {
  id?: string;
  label: string;
  icon: string;
  group?: "download" | "details" | "remove";
  disabled?: boolean;
  /** Still offered when the song's service is signed out, e.g. removing it. */
  whenUnavailable?: boolean;
  onSelect?: () => void;
  /** Opens these in the menu's place, as Add to Playlist opens its picker. */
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

export function TrackCollectionMenu({ onClose, xPos, yPos, actions, trackId, playlistOptions, placement = "below", flipY, tracks, startWithPlaylistPicker = false, returnFocusTo, downloads = true, alignEnd = false, track, replaceTrack }: TrackCollectionMenuProps) {
  const collection = tracks !== undefined;
  const connected = useServiceAvailability();
  // A menu for no single song (a playlist's, a page's) has no song that could be missing.
  const available = !trackId || isTrackAvailable(trackId, connected);
  if (!available) { actions = actions.filter(action => action.whenUnavailable); playlistOptions = undefined; }
  // Offered for a missing song where it can be replaced: another service's copy is how it comes back.
  if (track && track.provider !== "local" && (available || replaceTrack)) {
    actions = [{
      label: "Versions", icon: "/versions.svg", group: "details" as const, whenUnavailable: true,
      onSelect: () => showTrackVersions({ track, onReplace: replaceTrack }),
    }, ...actions];
  }
  // Every song's edit menu offers a download; collection menus (no song) bring their own.
  if (downloads && available && trackId && isDownloadable(trackId)) {
    actions = [...actions, { label: downloadLabel([trackId]), icon: "/download.svg", group: "download" as const, onSelect: () => openDownloadDialog([trackId], "this song") }];
  }
  // The Downloaded page's own removal is this same action.
  if (downloads && trackId && offlineSource(trackId) && !actions.some(action => action.label === "Remove Download")) {
    actions = [...actions, { label: "Remove Download", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => void removeLocalDownloads([trackId]) }];
  }
  if (downloads && trackId && isDownloadedOnServer(trackId) && serverOnline) {
    actions = [...actions, { label: "Remove from Server Downloads", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => void removeServerDownloads([trackId]) }];
  }
  const [choosingPlaylist, setChoosingPlaylist] = useState(startWithPlaylistPicker);
  const [submenuLabel, setSubmenuLabel] = useState<string | null>(null);
  const submenu = actions.find(action => action.submenu && action.label === submenuLabel);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  /** The trigger to focus back on: the playlist picker's (true) or a submenu's label. */
  const returning = useRef<boolean | string>(false);
  function backToActions() {
    if (submenu) {
      returning.current = submenu.label;
      setSubmenuLabel(null);
      return;
    }
    if (startWithPlaylistPicker) return onClose();
    returning.current = true;
    setError(null);
    setChoosingPlaylist(false);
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
      const bounds = sizeTrackMenu(element);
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
  }, [xPos, yPos, placement, flipY, alignEnd, choosingPlaylist, submenuLabel]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const back = returning.current;
    const target = typeof back === "string" ? [...element.querySelectorAll<HTMLElement>("[data-submenu]")].find(item => item.dataset.submenu === back) ?? null
      : back ? pickerTrigger.current
      : choosingPlaylist ? element.querySelector<HTMLElement>(".playlistMenuGroup summary, input")
      : submenuLabel ? element.querySelector<HTMLElement>(".menuSubList .menuItem")
      : returnFocusTo ? element.querySelector<HTMLElement>(".menuItem:not(:disabled)") : null;
    returning.current = false;
    if (returnFocusTo) element.dataset.navigation = "keyboard";
    (target ?? element).focus({ preventScroll: !target });
  }, [choosingPlaylist, submenuLabel]);
  useEffect(() => () => {
    if (returnFocusTo?.isConnected) returnFocusTo.focus({ preventScroll: true });
  }, [returnFocusTo]);
  function renderActions(group: TrackCollectionAction["group"], list = actions) {
    return list.filter(action => action.group === group).map(action => action.submenu ? (
      <button type="button" role="menuitem" aria-haspopup="menu" key={action.id ?? action.label} className="menuItem playlistPickerTrigger"
        data-submenu={action.label} data-group={group} disabled={action.disabled}
        onClick={() => setSubmenuLabel(action.label)}>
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
  const width = choosingPlaylist ? 300 : "max-content";
  return (
    <TrackMenuBackdrop onClose={onClose}>
      <div ref={panel} id="trackCollectionMenu" className="uiMenu uiMenuPopup" tabIndex={-1} data-instant={returnFocusTo ? "" : undefined}
        role={choosingPlaylist ? "dialog" : "menu"} aria-label={choosingPlaylist ? "Add to Playlist" : "Actions"}
        onPointerMove={event => {
          // Only one action is lit at a time: the pointer takes over from the arrow keys, and they take it back.
          delete event.currentTarget.dataset.navigation;
          if (!choosingPlaylist) (event.target as Element).closest<HTMLElement>(".menuItem")?.focus({ preventScroll: true });
        }}
        onKeyDown={event => {
          if (event.key === "Tab" && !choosingPlaylist) {
            event.preventDefault();
            onClose();
          } else if (event.key === "ArrowLeft" && (choosingPlaylist || submenu) && !(event.target as Element).matches("input")) {
            event.preventDefault();
            event.stopPropagation();
            backToActions();
          } else if (event.key === "ArrowRight" && (event.target === pickerTrigger.current || (event.target as HTMLElement).dataset.submenu)) {
            event.preventDefault();
            event.stopPropagation();
            (event.target as HTMLElement).click();
          } else if (moveMenuFocus(event)) event.currentTarget.dataset.navigation = "keyboard";
        }} style={{
        left: position.left, top: position.top, transformOrigin: `${Math.max(0, xPos - position.left)}px ${position.above ? "bottom" : "top"}`,
        width,
      }} onClick={event => event.stopPropagation()}>
        {choosingPlaylist && playlistOptions ? <>
          <button type="button" className="menuItem menuBack" aria-label={startWithPlaylistPicker ? "Close playlist picker" : "Back to actions"} onClick={backToActions}><DropdownChevron />Add to Playlist</button>
          <div className="playlistMenuList">
            {playlistOptions.playlists.length === 0 && <p>No playlists yet. Create one below.</p>}
            {[...new Set([undefined, ...playlistOptions.playlists.map(playlist => playlist.provider)])].map(provider => {
              const playlists = playlistOptions.playlists.filter(playlist => playlist.provider === provider);
              if (!playlists.length) return null;
              return <details className="playlistMenuGroup playlistDropdown" key={provider ?? "ambra"}
                open={playlistOptions.groups[provider ?? "ambra"] !== false} onToggle={event => playlistOptions.onToggleGroup(provider ?? "ambra", event.currentTarget.open)}>
                <summary><DropdownChevron /><ProviderIcon provider={provider ?? "local"} label="" />{provider ? musicProviderName(provider) : "AMBRA"}</summary>
                {playlists.map(playlist => {
              const added = collection
                ? Boolean(tracks?.length) && tracks!.every(track => playlist.trackIds.includes(track.globalId))
                : playlist.trackIds.includes(trackId);
              return <button type="button" className="menuItem" key={playlist.id} data-added={added || undefined}
                aria-label={added ? `${playlist.name}, already added` : undefined} disabled={added || saving || (collection && !tracks?.length)} onClick={() => {
                void save(() => collection ? playlistOptions.onAddTracks(playlist.id, tracks ?? []) : playlistOptions.onAdd(playlist.id, trackId));
              }}><span>{playlist.name}</span>{added && <img src="/check.svg" alt="" />}</button>;
                })}
              </details>;
            })}
          </div>
          <form className="playlistMenuCreate" onSubmit={event => {
            event.preventDefault();
            if (!name.trim() || saving || (collection && !tracks?.length)) return;
            void save(() => collection ? playlistOptions.onCreateWithTracks(name, tracks ?? []) : playlistOptions.onCreate(name, trackId));
          }}>
            <input className="uiField" spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" aria-label="New AMBRA playlist name" placeholder="New playlist name" value={name} onChange={event => { setName(event.target.value); setError(null); }} />
            <button className="uiButton uiButtonPrimary" type="submit" disabled={!name.trim() || saving || (collection && !tracks?.length)}>{saving ? "Saving…" : "Create"}</button>
            {error && <span role="alert">{error}</span>}
          </form>
        </> : submenu ? <>
          <button type="button" className="menuItem menuBack" aria-label="Back to actions" onClick={backToActions}><DropdownChevron />{submenu.label}</button>
          <div className="menuSubList">{renderActions(undefined, submenu.submenu)}</div>
        </> : <>
          {renderActions(undefined)}
          {playlistOptions && (
            <button ref={pickerTrigger} type="button" role="menuitem" aria-haspopup="dialog"
              className="menuItem playlistPickerTrigger" disabled={collection && !tracks?.length}
              onClick={() => setChoosingPlaylist(true)}>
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
    </TrackMenuBackdrop>
  );
}
