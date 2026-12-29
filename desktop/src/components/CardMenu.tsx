import { createContext, useContext, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { loadAlbumTracks, loadRecommendationMix } from "../api/server";
import { useStableCallback } from "../hooks/useStableCallback";
import type { Playlist, Track } from "../types/music";
import { sortAlbumTracks, tracksForEntity, type BrowseEntity } from "../utils/browse";
import { playlistTracks } from "../utils/playlists";
import { songMenuPosition, type MenuPosition } from "../utils/trackMenu";
import { AlbumVersionsDialog } from "./AlbumDialogs";
import { AlbumMenu, type AlbumMenuProps } from "./AlbumMenu";

type Card = Exclude<BrowseEntity, { kind: "artist" }> | { kind: "playlist"; playlist: Playlist };

const CardMenuContext = createContext<(event: MouseEvent<HTMLElement>, card: Card) => void>(() => {});
/** Opens the menu of an album, playlist or mix card, from a right-click or its menu button. */
export const useCardMenu = () => useContext(CardMenuContext);

function cardTitle(card: Card) {
  return card.kind === "album" ? card.album.title : card.kind === "mix" ? card.mix.title : card.playlist.name;
}

type CardMenuProviderProps = Pick<AlbumMenuProps, "savedTrackIds" | "onAction" | "onAddTracks" | "playlistOptions"> & {
  /** Every song the app knows, for playlists and local albums. */
  knownTracks: Track[];
  onOpenEntity: (entity: BrowseEntity) => void;
  children: ReactNode;
};

/** One menu for every album, playlist and mix card, whose songs load when it opens. */
export function CardMenuProvider({ knownTracks, onOpenEntity, children, ...menu }: CardMenuProviderProps) {
  const [open, setOpen] = useState<{ card: Card; at: MenuPosition } | null>(null);
  const [tracks, setTracks] = useState<Track[] | null>(null);
  // Kept after closing, so the dialog still shows its album while it fades.
  const [versions, setVersions] = useState<{ album: Extract<Card, { kind: "album" }>["album"]; open: boolean } | null>(null);
  const load = useStableCallback(async (card: Card, signal: AbortSignal) => {
    if (card.kind === "playlist") return playlistTracks(card.playlist, knownTracks);
    if (card.kind === "mix") return loadRecommendationMix(card.mix.provider, card.mix.id, signal);
    return card.album.provider === "local" ? tracksForEntity(card, knownTracks)
      : sortAlbumTracks(await loadAlbumTracks(card.album, signal));
  });
  const card = open?.card;
  useEffect(() => {
    if (!card) return;
    setTracks(null);
    const controller = new AbortController();
    const show = (loaded: Track[]) => { if (!controller.signal.aborted) setTracks(loaded); };
    load(card, controller.signal).then(show, () => show([]));
    return () => controller.abort();
  }, [card, load]);
  const openMenu = useStableCallback((event: MouseEvent<HTMLElement>, card: Card) => setOpen({ card, at: songMenuPosition(event) }));

  return (
    <CardMenuContext.Provider value={openMenu}>
      {children}
      {open && (
        <AlbumMenu {...menu} {...open.at} playable album={open.card.kind === "album"} title={cardTitle(open.card)} tracks={tracks} onClose={() => setOpen(null)}
          onVersions={open.card.kind === "album" && open.card.album.provider !== "local"
            ? () => { if (open.card.kind === "album") setVersions({ album: open.card.album, open: true }); } : undefined} />
      )}
      {versions && (
        <AlbumVersionsDialog album={versions.album} open={versions.open}
          onClose={() => setVersions({ ...versions, open: false })}
          onSelect={version => onOpenEntity({ kind: "album", album: version })} />
      )}
    </CardMenuContext.Provider>
  );
}
