import { Dialog } from "../design-system/Dialog";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Playlist } from "../types/music";
import { TrackCollectionMenu, type TrackCollectionAction } from "./TrackCollectionMenu";
import { closeDialog, openDialog } from "../utils/dialogs";
import { MenuDotsIcon } from "./MenuDotsIcon";
import { isDownloadable, openDownloadDialog } from "../utils/offlineDownloads";
import { playlistArtworkUrl } from "../api/playlists";
import { PlaylistCover } from "./PlaylistCover";

type Props = {
  playlist: Playlist;
  onRename?: (id: string, name: string) => boolean | Promise<boolean>;
  onDelete?: (id: string) => boolean | Promise<boolean>;
  /** Changes the cover to a chosen image, or with `null` puts the service's own back; offered in Edit. */
  onChangeCover?: (image: Blob | null) => void;
  /** Listed between Edit and Delete. */
  actions?: TrackCollectionAction[];
  /** Every song in the playlist, when more are known than `playlist.trackIds`. */
  downloadTrackIds?: string[];
  className?: string;
  children?: ReactNode;
};

export function PlaylistActions({ playlist, onRename, onDelete, onChangeCover, actions = [], downloadTrackIds, className = "sidebarPlaylistActions", children }: Props) {
  const downloadIds = downloadTrackIds ?? playlist.trackIds;
  const [menu, setMenu] = useState<{ x: number; y: number; flipY: number } | null>(null);
  const [action, setAction] = useState<"edit" | "delete" | null>(null);
  const [name, setName] = useState(playlist.name);
  // A cover picked in Edit, applied on Save: an image, `null` to remove it, or undefined to leave it.
  const [cover, setCover] = useState<Blob | null | undefined>(undefined);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  // Right-clicking a sidebar playlist opens the same menu at the pointer.
  useEffect(() => {
    const row = trigger.current?.closest<HTMLElement>(".sidebarPlaylistRow");
    if (!row) return;
    const open = (event: MouseEvent) => {
      event.preventDefault();
      setMenu({ x: event.clientX, y: event.clientY, flipY: event.clientY });
    };
    row.addEventListener("contextmenu", open);
    return () => row.removeEventListener("contextmenu", open);
  }, []);

  useEffect(() => {
    if (action) openDialog(dialog.current);
  }, [action]);

  useEffect(() => {
    if (!cover) { setCoverPreview(null); return; }
    const url = URL.createObjectURL(cover);
    setCoverPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [cover]);

  function close() {
    closeDialog(dialog.current);
  }

  function edit(next: "edit" | "delete") {
    setName(playlist.name);
    setCover(undefined);
    setError(false);
    setAction(next);
  }

  function chooseCover() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/jpeg,image/png";
    input.onchange = () => { const file = input.files?.[0]; if (file) setCover(file); };
    input.click();
  }

  // A cover AMBRA keeps (on the server, or in an AMBRA playlist) can be taken away again; one the service keeps belongs to it.
  const currentCover = playlist.artwork?.length === 1 ? playlist.artwork[0] : null;
  const shownCover = cover === undefined ? currentCover && playlistArtworkUrl(currentCover) : coverPreview;
  const tiledCover = !shownCover && playlist.artwork && playlist.artwork.length > 1 ? playlist.artwork : null;
  const coverRemovable = cover ? true : cover === undefined && Boolean(currentCover?.startsWith("/api/") || currentCover?.startsWith("data:"));

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-label={`Options for ${playlist.name}`}
        aria-haspopup="dialog"
        aria-expanded={Boolean(menu)}
        onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setMenu({ x: bounds.right, y: bounds.bottom, flipY: bounds.top });
        }}
      >
        {children ?? <MenuDotsIcon />}
      </button>
      {/* Portaled: the playlist header's transformed, clipped action row would trap a fixed menu. */}
      {menu && createPortal(
        <TrackCollectionMenu
          trackId=""
          xPos={menu.x}
          yPos={menu.y}
          flipY={menu.flipY}
          onClose={() => {
            setMenu(null);
            trigger.current?.focus();
          }}
          actions={[
            ...(onRename || onChangeCover ? [{ label: "Edit Playlist", icon: "/edit.svg", onSelect: () => edit("edit") }] : []),
            ...actions,
            {
              label: "Download Playlist",
              icon: "/download.svg", group: "download" as const,
              disabled: !downloadIds.some(isDownloadable),
              onSelect: () => openDownloadDialog(downloadIds, playlist.name),
            },
            ...(onDelete ? [{ label: "Delete Playlist", icon: "/delete.svg", group: "remove" as const, onSelect: () => edit("delete") }] : []),
          ]}
        />,
        document.body,
      )}
      <Dialog
        ref={dialog}
        className="playlistEditDialog"
        aria-label={action === "edit" ? "Edit playlist" : "Delete playlist"}
        onDismiss={close}
        onClose={() => {
          setAction(null);
          trigger.current?.focus();
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!action || saving || dialog.current?.hasAttribute("data-closing")) return;
            setSaving(true);
            const saved = action === "edit"
              ? (!onRename || name === playlist.name || await onRename(playlist.id, name))
              : await onDelete?.(playlist.id);
            if (saved && action === "edit" && cover !== undefined) onChangeCover?.(cover);
            setSaving(false);
            if (saved) close();
            else setError(true);
          }}
        >
          <div className="uiDialogContent">
            <h2>
              {action === "edit" ? "Edit playlist" : "Delete playlist?"}
            </h2>
            {action === "edit" ? (
              <div className="playlistEditFields">
                {onChangeCover && (
                  <button type="button" className="playlistEditCover" onClick={chooseCover}
                    aria-label={shownCover || tiledCover ? "Change cover" : "Add cover"}>
                    {shownCover ? <img src={shownCover} alt="" /> : tiledCover && <PlaylistCover artwork={tiledCover} />}
                    <span data-empty={!shownCover && !tiledCover || undefined} aria-hidden="true">{shownCover || tiledCover ? "Change" : "Add cover"}</span>
                  </button>
                )}
                <div>
                  {onRename && (
                    <input className="uiField"
                      spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
                      data-dialog-focus=""
                      aria-label="Playlist name"
                      placeholder="Playlist name"
                      value={name}
                      onFocus={(event) => event.currentTarget.select()}
                      onChange={(event) => { setName(event.target.value); setError(false); }}
                    />
                  )}
                  {onChangeCover && coverRemovable && <button type="button" className="playlistEditRemove" onClick={() => setCover(cover ? undefined : null)}>Remove cover</button>}
                </div>
              </div>
            ) : (
              <p>“{playlist.name}” will be deleted. Songs in your library will stay there.</p>
            )}
            {error && (
              <p role="alert">{action === "edit" ? "Couldn’t save changes." : "Couldn’t delete the playlist."} Try again.</p>
            )}
          </div>
          <div className="playlistEditButtons">
            <button type="button" className="uiButton playlistEditCancel" onClick={close}>Cancel</button>
            <button
              className="uiButton uiButtonPrimary"
              type="submit"
              disabled={saving || (action === "edit" && Boolean(onRename) && !name.trim())}
            >
              {action === "edit" ? (saving ? "Saving…" : "Save") : (saving ? "Deleting…" : "Delete")}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
