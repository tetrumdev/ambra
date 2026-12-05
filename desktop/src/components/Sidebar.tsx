import { Dialog } from "../design-system/Dialog";
import "./Sidebar.css";
import { ProviderIcon } from "./ProviderIcon";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Playlist } from "../types/music.ts";
import { PlaylistActions } from "./PlaylistActions";
import type { LibrarySection } from "./LibraryView";
import { librarySections } from "../utils/librarySections";
import { closeDialog, openDialog } from "../utils/dialogs";
import type { PlaylistServiceGroup } from "../hooks/useServicePlaylists";
import { musicProviderName } from "../utils/musicProviderName";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { slideDetails } from "../utils/detailsMotion";
import type { PlaylistGroup, SidebarGroup } from "../utils/preferences";
import type { StreamingProvider } from "../api/server";
import { matchesShortcut } from "../utils/shortcuts";
import { moveSidebar } from "../utils/keyboardNav";
import { useStableCallback } from "../hooks/useStableCallback";
import { useOptimisticOrder, useTrackReorder } from "../hooks/useTrackReorder";

const noop = () => {};

type PlaylistRowsProps = {
  label: string;
  playlists: Playlist[];
  activePlaylistId: string | null;
  onSelectPlaylist: (playlistId: string) => void;
  /** Absent while filtering, since a partial list can't say where hidden playlists go. */
  onReorder?: (ids: string[]) => void;
  scrollRef: RefObject<HTMLElement | null>;
  actions: (playlist: Playlist) => ReactNode;
  children?: ReactNode;
};

const playlistId = (playlist: Playlist) => playlist.id;

/** A group's playlists; dragging a name moves it instead of opening it. */
function PlaylistRows({ label, playlists: givenPlaylists, activePlaylistId, onSelectPlaylist, onReorder, scrollRef, actions, children }: PlaylistRowsProps) {
  const [playlists, reorder] = useOptimisticOrder(givenPlaylists, playlistId, onReorder);
  const ids = useMemo(() => playlists.map(playlist => playlist.id), [playlists]);
  const { draggedTrackId, suppressClick, onPointerDown } = useTrackReorder(ids, reorder, noop, scrollRef);
  return <nav className="sidebarLibrarySections sidebarPlaylistItems" aria-label={label}>
    {playlists.map((playlist, index) => (
      <div key={playlist.id} className="sidebarPlaylistRow" data-track-id={playlist.id}
        data-dragging={draggedTrackId === playlist.id ? "true" : undefined}
        onPointerDown={event => onPointerDown(event, index)}>
        <button
          type="button"
          className="sidebarBtn sidebarLibraryButton sidebarPlaylistName"
          data-drag-handle=""
          data-tooltip={playlist.name}
          data-tooltip-overflow=""
          onClick={event => {
            if (event.detail === 0 || !suppressClick.current) onSelectPlaylist(playlist.id);
          }}
          aria-current={activePlaylistId === playlist.id ? "page" : undefined}
        >
          {playlist.name}
        </button>
        {actions(playlist)}
      </div>
    ))}
    {children}
  </nav>;
}

type SidebarProps = {
  onOpenHome: () => void;
  isHomeActive: boolean;
  onOpenSettings: () => void;
  isSettingsActive: boolean;
  activeLibrarySection: LibrarySection | null;
  activePlaylistId: string | null;
  onOpenLibrarySection: (section: LibrarySection) => void;
  onCreatePlaylist: (name: string) => string | null;
  playlists: Playlist[];
  onSelectPlaylist: (playlistId: string) => void;
  onRenamePlaylist: (id: string, name: string) => boolean | Promise<boolean>;
  onDuplicatePlaylist: (playlist: Playlist) => void;
  onDeletePlaylist: (id: string) => boolean | Promise<boolean>;
  serviceGroups: PlaylistServiceGroup[];
  servicePlaylistVisibility: Record<StreamingProvider, boolean>;
  playlistGroups: Record<SidebarGroup, boolean>;
  onTogglePlaylistGroup: (group: SidebarGroup, expanded: boolean) => void;
  onReorderPlaylists: (group: PlaylistGroup, ids: string[]) => void;
};

export function Sidebar({
  onOpenHome,
  isHomeActive,
  onOpenSettings,
  isSettingsActive,
  activeLibrarySection,
  activePlaylistId,
  onOpenLibrarySection,
  onCreatePlaylist,
  playlists,
  onSelectPlaylist,
  onRenamePlaylist,
  onDuplicatePlaylist,
  onDeletePlaylist,
  serviceGroups,
  servicePlaylistVisibility,
  playlistGroups,
  onTogglePlaylistGroup,
  onReorderPlaylists,
}: SidebarProps) {
  const [isCreatingPlaylist, setIsCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [createError, setCreateError] = useState(false);
  const createDialog = useRef<HTMLDialogElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  // Narrows the sidebar to the playlists and services matching it; null while closed.
  const [filter, setFilter] = useState<string | null>(null);
  const query = filter?.trim().toLowerCase() ?? "";
  const matches = (text: string) => !query || text.toLowerCase().includes(query);
  const filterPlaylists = (group: string, items: Playlist[]) => matches(group) ? items : items.filter(playlist => matches(playlist.name));
  const ambraPlaylists = filterPlaylists("AMBRA", playlists);

  const handleFilterShortcut = useStableCallback((event: KeyboardEvent) => {
    if (!matchesShortcut(event, "filterSidebar") || sidebarRef.current?.closest("[inert]")) return;
    event.preventDefault();
    if (event.repeat) return;
    setFilter(current => current ?? "");
    requestAnimationFrame(() => { filterInput.current?.focus(); filterInput.current?.select(); });
  });
  useEffect(() => {
    window.addEventListener("keydown", handleFilterShortcut);
    return () => window.removeEventListener("keydown", handleFilterShortcut);
  }, [handleFilterShortcut]);

  // Picking something from the sidebar by keyboard hands the keyboard back to the page.
  function handleSidebarKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (event.key !== "Enter" || !target.matches(".sidebarBtn")) return;
    requestAnimationFrame(() => {
      if (document.activeElement === target) target.blur();
      setFilter(null);
    });
  }

  function handleFilterKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      moveSidebar(sidebarRef.current?.parentElement, event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      // The best match: a playlist, else whatever page is left.
      const first = sidebarRef.current?.querySelector<HTMLElement>(".sidebarPlaylistName")
        ?? sidebarRef.current?.querySelector<HTMLElement>("#libraryContainer .sidebarBtn");
      first?.click();
      event.currentTarget.blur();
      setFilter(null);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.blur();
      setFilter(null);
    }
  }

  useEffect(() => {
    if (isCreatingPlaylist) openDialog(createDialog.current);
    else closeDialog(createDialog.current);
  }, [isCreatingPlaylist]);

  function cancelCreatingPlaylist() {
    setIsCreatingPlaylist(false);
    setCreateError(false);
  }

  function beginCreatingPlaylist() {
    setIsCreatingPlaylist(true);
    setNewPlaylistName("New Playlist");
    setCreateError(false);
  }

  return (
    <>
      <div id="sidebarMain" ref={sidebarRef} onKeyDown={handleSidebarKeyDown}>
        <div id="libraryContainer" ref={scrollRef}>
          {filter !== null && <input
            ref={filterInput}
            className="sidebarFilterInput"
            type="search"
            placeholder="Filter playlists"
            aria-label="Filter playlists and services"
            spellCheck={false}
            autoComplete="off"
            value={filter}
            onChange={event => setFilter(event.currentTarget.value)}
            onKeyDown={handleFilterKeyDown}
            onBlur={event => { if (!event.currentTarget.value.trim()) setFilter(null); }}
          />}
          {matches("Home") && <button
            type="button"
            onClick={onOpenHome}
            className="sidebarBtn sidebarLibraryButton sidebarHomeButton"
            aria-current={isHomeActive ? "page" : undefined}
          >
            Home
          </button>}
          {(() => {
            const sections = librarySections.filter(({ label }) => matches("My Library") || matches(label));
            return sections.length > 0 && <details className="sidebarPlaylistGroup playlistDropdown sidebarLibraryGroup" open={query ? true : playlistGroups.library}
              onToggle={event => { if (!query) onTogglePlaylistGroup("library", event.currentTarget.open); }}>
              <summary className="uiSectionLabel" onClick={slideDetails}><DropdownChevron />My Library</summary>
              <nav className="sidebarLibrarySections" aria-label="Library sections">
                {sections.map(({ id, label }) => (
                  <button
                    type="button"
                    className="sidebarBtn sidebarLibraryButton"
                    key={id}
                    onClick={() => onOpenLibrarySection(id)}
                    aria-current={activeLibrarySection === id ? "page" : undefined}
                  >
                    {label}
                  </button>
                ))}
              </nav>
            </details>;
          })()}
          {(ambraPlaylists.length > 0 || serviceGroups.some(group => servicePlaylistVisibility[group.provider]
            && (!query || filterPlaylists(musicProviderName(group.provider), group.playlists).length > 0))) && <>
            <hr className="sidebarDivider" />
            <h2 className="sidebarHeading uiSectionLabel">Playlists</h2>
          </>}
          <div id="playlistContainer">
            {/* While filtering, every group with a match stays open, without changing what's remembered. */}
            {ambraPlaylists.length > 0 && <details className="sidebarPlaylistGroup playlistDropdown" open={query ? true : playlistGroups.ambra}
              onToggle={event => { if (!query) onTogglePlaylistGroup("ambra", event.currentTarget.open); }}>
              <summary onClick={slideDetails}><DropdownChevron /><ProviderIcon provider="local" label="AMBRA" /> ({playlists.length})</summary>
              <PlaylistRows label="AMBRA playlists" playlists={ambraPlaylists} activePlaylistId={activePlaylistId} onSelectPlaylist={onSelectPlaylist}
                onReorder={query ? undefined : ids => onReorderPlaylists("ambra", ids)} scrollRef={scrollRef}
                actions={playlist => <PlaylistActions
                  playlist={playlist}
                  onRename={onRenamePlaylist}
                  onDelete={onDeletePlaylist}
                  actions={[{ label: "Duplicate Playlist", icon: "/duplicate.svg", onSelect: () => onDuplicatePlaylist(playlist) }]}
                />} />
            </details>}
            {(["spotify", "qobuz", "tidal"] as const).map(provider => {
              const group = serviceGroups.find(group => group.provider === provider);
              if (!group || !servicePlaylistVisibility[provider]) return null;
              const shown = filterPlaylists(musicProviderName(provider), group.playlists);
              if (query && !shown.length) return null;
              return <details className="sidebarPlaylistGroup playlistDropdown" key={provider} open={query ? true : playlistGroups[provider]}
                onToggle={event => { if (!query) onTogglePlaylistGroup(provider, event.currentTarget.open); }}>
                <summary onClick={slideDetails}><DropdownChevron /><ProviderIcon provider={provider} /> ({group.playlists.length})</summary>
                <PlaylistRows label={`${musicProviderName(provider)} playlists`} playlists={shown} activePlaylistId={activePlaylistId} onSelectPlaylist={onSelectPlaylist}
                  onReorder={query ? undefined : ids => onReorderPlaylists(provider, ids)} scrollRef={scrollRef}
                  actions={playlist => <PlaylistActions playlist={playlist} onRename={playlist.editable ? onRenamePlaylist : undefined} onDelete={playlist.editable ? onDeletePlaylist : undefined} actions={[{ label: "Duplicate Playlist", icon: "/duplicate.svg", onSelect: () => onDuplicatePlaylist(playlist) }]} />}>
                  {group.error && <p className="sidebarSyncMessage uiMessage" role="alert">{group.error}</p>}
                </PlaylistRows>
              </details>;
            })}
          </div>
        </div>
        <div className="sidebarFooter">
          <button type="button" onClick={beginCreatingPlaylist} id="createPlaylistBtn">Create Playlist</button>
          <button
            type="button"
            className="sidebarBtn sidebarLibraryButton sidebarSettingsButton"
            onClick={onOpenSettings}
            aria-current={isSettingsActive ? "page" : undefined}
          >
            <img src="/settings.svg" alt="" width={18} height={18} />
            <span>Settings</span>
          </button>
        </div>
      </div>
      <Dialog
        ref={createDialog}
        className="playlistEditDialog"
        aria-label="Name playlist"
        onDismiss={cancelCreatingPlaylist}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="uiDialogClose"
          onClick={cancelCreatingPlaylist}
        >
          Cancel
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const playlistId = onCreatePlaylist(newPlaylistName);
            if (!playlistId) {
              setCreateError(true);
              return;
            }
            setIsCreatingPlaylist(false);
            setCreateError(false);
            onSelectPlaylist(playlistId);
          }}
        >
          <div className="uiDialogContent">
            <h2>Name playlist</h2>
            <input className="uiField"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              autoComplete="off"
              autoFocus
              aria-label="Playlist name"
              value={newPlaylistName}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setNewPlaylistName(event.target.value)}
            />
            {createError && (
              <p role="alert">Could not save this change. Please try again.</p>
            )}
          </div>
          <div className="playlistEditButtons">
            <button className="uiButton uiButtonPrimary" type="submit" disabled={!newPlaylistName.trim()}>
              Save
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
