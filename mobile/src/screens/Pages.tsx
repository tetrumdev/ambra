import { memo, startTransition, useContext, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject } from "react";
import { ActivityIndicator, Animated, RefreshControl, StyleSheet, Text, View, useAnimatedValue, ScrollView } from "react-native";
import type { AlbumInfo, CatalogAlbum, CatalogArtist } from "../../../desktop/src/api/server";
import type { Track } from "../../../desktop/src/types/music";
import { musicProviderName } from "../../../desktop/src/utils/musicProviderName";
import { sortAlbumTracks, tracksForEntity } from "../../../desktop/src/utils/browse";
import { changeQueue, currentTrack, directMode, offlineActive, playlistArtwork, sessionView, thumbnailArtwork, type QueueItem, type QueueSnapshot } from "../client";
import { pickCover, type PickedCover } from "../coverPicker";
import { phoneTrack, removePhoneDownloads, useDownloads, type DownloadedCollection } from "../downloads";
import { Icon, type IconName } from "../Icons";
import {
  cachedArtistProfile, cachedPlaylist, usePendingSongs, albumInfo, albumTracks, artistAlbums, artistProfile, createPlaylist, deletePlaylist, deleteServicePlaylist, discover, duplicatePlaylist,
  libraryAlbums, libraryArtists, librarySnapshot, playlistSongs, providerRecommendations, recommendationArtwork, recommendationMix, refreshLibrary, removeFromLibrary,
  removeFromPlaylist, removeFromServicePlaylist, renamePlaylist, renameServicePlaylist, reorderLibrary, reorderPlaylists, setServicePlaylistCover, reorderPlaylist, servicePlaylistContents, useLibrary,
  type ArtistProfile, type Discover, type MixSource, type ProviderRecommendations, type RecommendationMix, type ServicePlaylistContents,
} from "../library";
import { CompactBar, DockBar, PageHeader, reason, showToast, FrontPageScroll, useFront, useNavigation, useRun, type Route } from "../navigation";
import { enqueueEntries, playEntries, shuffledEntries } from "../queueModel";
import type { Service } from "../servicePreferences";
import { can, providerCan, providerProblem } from "../../../desktop/src/utils/providers";
import { canAny, useProviders } from "../providers";
import { openMenu, type Lifted, type MenuAction } from "../shell/ContextMenu";
import { useSettled } from "../shell/chrome";
import { entranceOver } from "../shell/arrivalOrder";
import { useGradual } from "../shell/gradual";
import { whenQuiet } from "../shell/scrolling";
import { DOCK_FIELD_ROOM, DockField, pillTucks } from "../shell/DockField";
import { filterTerms, textMatches } from "../../../desktop/src/utils/trackFilter";
import { albumLayout } from "../albumLayout";
import { Segmented } from "../shell/Segmented";
import { openAlbumCredits, openDownloadSheet, openPrompt } from "../Sheets";
import { artistBiography } from "../../../desktop/src/utils/artistBiography";
import { colors, fonts, radius, space, textSize } from "../theme";
import { ReorderRow, moved, useLivePlaces, useOptimisticOrder, useReorder, type RowReorder } from "../reorder";
import { PressShown, TrackRow, type LivePlace } from "../TrackRow";
import { Touchable, type Frame } from "../Touchable";
import { useTrackMenus } from "../TrackMenus";
import { artistReleaseSections } from "../../../desktop/src/utils/artistReleases";
import { trackArtistCredits } from "../../../desktop/src/utils/trackArtists";
import { ListScrollbar, useScrollFrame } from "../ListScrollbar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Arrive, ArrivingCard, ROW_TURN_MS, useArrival } from "../shell/arrival";
import { CardArt, CardGrid, CardRow, type Card } from "./Cards";
import { CollectionArt, TrackListScreen } from "./TrackListScreen";
import { exportPlaylist, importMusic, improvePlaylist } from "../playlistTools";
import { StatusDot } from "../StatusDot";

const noop = () => {};

const songs = (count: number) => `${count} ${count === 1 ? "song" : "songs"}`;
type Run = ReturnType<typeof useRun>;

/**
 * A held album, artist or mix card's menu, as a held playlist's: the card turns into its row, and
 * its songs load only when an action needs them. None offline, where the catalog can't answer.
 */
function collectionHold(run: Run, title: string, source: string, load: () => Promise<Track[]>, row: React.ReactNode, collection?: Parameters<typeof openDownloadSheet>[2]) {
  if (offlineActive()) return undefined;
  return (lift: Lifted) => {
    const loaded = () => load().then(tracks => {
      if (!tracks.length) throw new Error(`No songs in ${title}.`);
      return { tracks, entries: tracks.map((track, index): QueueItem => ({ globalTrackId: track.globalId, source: { kind: "search", id: source, entryId: index + 1 } })) };
    });
    // Like desktop, adding to an empty queue starts it.
    const empty = !sessionView()?.queue.current;
    const queue = (change: (queue: QueueSnapshot, entries: QueueItem[], tracks: Track[]) => QueueSnapshot, play: boolean, done?: string) =>
      run(() => loaded().then(({ entries, tracks }) => changeQueue(current => change(current, entries, tracks), play)), done);
    openMenu({ lifted: { ...lift, row }, title, actions: [
      { label: "Play Next", icon: "playNext", run: () => queue((current, entries, tracks) => enqueueEntries(current, entries, tracks, true), empty, "Playing next") },
      { label: "Add to Queue", icon: "addToQueue", run: () => queue((current, entries, tracks) => enqueueEntries(current, entries, tracks), empty, "Added to queue") },
      { label: "Play", icon: "play", primary: true, run: () => queue((current, entries, tracks) => playEntries(current, entries, tracks), true) },
      { label: "Shuffle", icon: "shuffle", run: () => queue((current, entries, tracks) => playEntries(current, shuffledEntries(entries), tracks), true) },
      { label: "Download", icon: "download", section: true, run: () => void loaded().then(({ tracks }) => openDownloadSheet(tracks, title, collection)).catch(failure => showToast(reason(failure, "Couldn't load these songs."), true)) },
    ] });
  };
}
/** The album's songs from its service, or from the library for albums no catalog knows (as AlbumScreen). */
const albumSongs = (album: CatalogAlbum) => albumTracks(album).then(sortAlbumTracks).catch(failure => {
  const known = tracksForEntity({ kind: "album", album }, librarySnapshot().tracks);
  if (known.length) return known;
  throw failure;
});
const albumCard = (album: CatalogAlbum, push: (route: Route) => void, run: Run): Card => {
  const subtitle = [album.artist, album.releaseDate?.slice(0, 4)].filter(Boolean).join(" · ");
  return {
    key: album.id, title: album.title, subtitle, image: album.imageUrl,
    onPress: () => push({ kind: "album", album }),
    onLongPress: collectionHold(run, album.title, `album:${album.id}`, () => albumSongs(album),
      <PlaylistLine entry={{ key: album.id, id: album.id, name: album.title, detail: subtitle, editable: false, art: <CardArt image={album.imageUrl} size={48} /> }} />, { id: album.id, kind: "album" }),
  };
};
const artistCard = (artist: CatalogArtist & { trackCount?: number }, push: (route: Route) => void, run: Run): Card => {
  const subtitle = artist.trackCount ? songs(artist.trackCount) : undefined;
  return {
    key: artist.id, title: artist.name, subtitle, image: artist.imageUrl, round: true,
    onPress: () => push({ kind: "artist", artist }),
    // Their popular songs, as their page plays; the library's, for artists no catalog knows.
    onLongPress: collectionHold(run, artist.name, `artist:${artist.id}`, () => artistProfile(artist).then(profile => profile.popularTracks)
      .catch(failure => { const known = tracksForEntity({ kind: "artist", artist }, librarySnapshot().tracks); if (known.length) return known; throw failure; }),
      <PlaylistLine entry={{ key: artist.id, id: artist.id, name: artist.name, detail: subtitle ?? musicProviderName(artist.provider), editable: false, art: <CardArt image={artist.imageUrl} size={48} round label={artist.name} /> }} />),
  };
};

/** An AMBRA or service playlist, with desktop's playlist menu (PlaylistActions). */
export function PlaylistScreen({ id, provider, name }: { id: string; provider?: Service; name: string }) {
  const library = useLibrary();
  const { back } = useNavigation();
  const [loaded, setContents] = useState<ServicePlaylistContents | null>(null);
  const contents = provider ? cachedPlaylist(provider, id) ?? (loaded?.playlist.id === id ? loaded : null) : null;
  const pending = usePendingSongs(provider, id);
  const adding = !!pending;
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [improving, setImproving] = useState<{ done: number; total: number } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  /** A cover just chosen, shown until this page closes: a service takes a moment to make its copy. */
  const [picked, setPicked] = useState<string | null>(null);
  const improvement = useRef<AbortController | null>(null);
  useEffect(() => () => improvement.current?.abort(), []);
  useEffect(() => {
    if (!provider) return;
    if (adding) return;
    const abort = new AbortController();
    void servicePlaylistContents(provider, id, abort.signal).then(value => {
      if (!abort.signal.aborted) { setContents(value); setError(null); }
    })
      .catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't load this playlist.")); });
    return () => abort.abort();
  }, [provider, id, reload, adding]);
  const ambra = provider ? undefined : library.playlists.find(playlist => playlist.id === id);
  const tracks = useMemo(() => {
    if (ambra) return playlistSongs(ambra, library);
    const rows = contents?.tracks ?? [];
    if (!pending) return rows;
    const known = new Set(rows.map(track => track.globalId));
    return [...rows, ...pending.filter(track => !known.has(track.globalId))];
  }, [ambra, library, contents, pending]);
  const title = ambra?.name ?? contents?.playlist.name ?? name;
  // Signed out, or gone from the server: what is known can still be looked at.
  const usable = !provider || library.connected?.[provider] !== false;
  const editable = !provider || (usable && providerCan(provider, "playlistEdit") && !!contents?.playlist.editable);
  const artwork = contents?.playlist.artwork ?? (provider ? library.servicePlaylists[provider]?.find(playlist => playlist.id === id)?.artwork : undefined);
  // A service that keeps covers lets only the owner change one; the server keeps one for any other service's playlist.
  const coverable = !!provider && !!contents && usable && (!providerCan(provider, "playlistCover") || editable);
  const changeCover = (cover: PickedCover | null) => {
    if (!provider) return;
    setPicked(cover?.uri ?? null);
    void setServicePlaylistCover(provider, id, cover?.base64 ?? null)
      .then(() => setReload(count => count + 1))
      .catch(failure => { setPicked(null); showToast(reason(failure, "Couldn't change the cover."), true); });
  };
  const actions: MenuAction[] = offlineActive() ? [] : [
    ...(editable ? [{ label: "Rename", icon: "edit" as const, run: () => openPrompt({ title: "Rename playlist", initial: title, confirmLabel: "Save",
      onSubmit: value => provider ? renameServicePlaylist(provider, id, value).then(() => setReload(count => count + 1)) : renamePlaylist(id, value) }) }] : []),
    ...(coverable ? [{ label: "Change Cover", icon: "edit" as const, run: () => void pickCover().then(cover => { if (cover) changeCover(cover); })
      .catch(failure => showToast(reason(failure, "Couldn't open your photos."), true)) }] : []),
    // A cover the server keeps can be taken away again; one the service keeps belongs to it.
    ...(coverable && artwork?.[0]?.startsWith("/api/") ? [{ label: "Remove Cover", icon: "remove" as const, run: () => changeCover(null) }] : []),
    { label: "Duplicate", icon: "duplicate", run: () => void duplicatePlaylist(title, tracks).then(() => showToast("Playlist duplicated")).catch(failure => showToast(reason(failure, "Couldn't duplicate this playlist."), true)) },
    { label: "Download", icon: "download", disabled: !tracks.length, run: () => openDownloadSheet(tracks, title, { id: provider ? `${provider}:${id}` : id, kind: "playlist" }) },
    ...(ambra ? [{ label: improving ? "Improving…" : "Improve", icon: "sparkle" as const, disabled: !!improving || !tracks.length, run: () => {
      const controller = new AbortController();
      improvement.current = controller;
      setStatus(null);
      setImproving({ done: 0, total: tracks.length });
      void improvePlaylist(ambra, (done, total) => setImproving({ done, total }), controller.signal)
        .then(upgraded => setStatus(upgraded ? `Moved ${songs(upgraded)} to ${upgraded === 1 ? "a better copy" : "better copies"}.` : "Every song is already on the best copy available."))
        .catch(failure => { if (!controller.signal.aborted) setStatus(reason(failure, "Could not reach your music services. Please try again.")); })
        .finally(() => setImproving(null));
    } }] : []),
    { label: "Export", icon: "export", disabled: !tracks.length, run: () => void exportPlaylist(title, tracks).catch(failure => showToast(reason(failure, "Couldn't export this playlist."), true)) },
    ...(editable ? [{ label: "Delete", short: "Delete", icon: "remove" as const, destructive: true, run: () => openPrompt({ title: "Delete playlist?", message: `Delete “${title}”? This can't be undone.`, confirmLabel: "Delete", destructive: true,
      onSubmit: () => (provider ? deleteServicePlaylist(provider, id) : deletePlaylist(id)).then(back) }) }] : []),
  ];
  const remove = !editable || adding ? undefined : {
    label: "Remove from Playlist",
    run: (track: Track) => provider && contents
      ? removeFromServicePlaylist(provider, id, [track.providerTrackId], contents.revision).then(() => setReload(count => count + 1))
      : removeFromPlaylist(id, [track.globalId]),
  };
  return <>
    <TrackListScreen
      title={title}
      subtitle={provider ? musicProviderName(provider) : "AMBRA playlist"}
      art={picked ? <CollectionArt image={picked} />
        // An AMBRA playlist's own cover, chosen on desktop.
        : ambra?.artwork?.[0] ? <CollectionArt image={ambra.artwork[0]} />
        : provider && artwork?.length ? <CardArt image={artwork.length < 4 ? playlistArtwork(provider, artwork[0], true) : null} images={artwork.map(url => playlistArtwork(provider, url))} size={200} />
        : <CollectionArt tracks={tracks} />}
      tracks={tracks}
      source={{ kind: "playlist", id }}
      packages={ambra?.packages}
      loading={provider ? !contents && !adding && !error : library.loading && !ambra}
      error={error ?? (!provider && !ambra && !library.loading ? "This playlist was deleted." : null)}
      onRefresh={() => provider ? setReload(count => count + 1) : refreshLibrary()}
      remove={remove}
      collectionActions={actions}
      onReorder={ambra && !offlineActive() ? ids => reorderPlaylist(id, ids) : undefined}
      header={improving || status ? <Text accessibilityRole="alert" style={styles.status}>{improving ? `Checking ${improving.done} of ${improving.total} songs…` : status}</Text> : undefined}
    />
  </>;
}

const mixDetail = (provider: MixSource) => `${provider === "ambra" ? "AMBRA" : musicProviderName(provider)} mix`;

/** One of a service's mixes from its home, or one of Ambra's own (desktop's mix view). */
export function MixScreen({ provider, mix }: { provider: MixSource; mix: RecommendationMix }) {
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void recommendationMix(provider, mix.id, abort.signal).then(value => { setTracks(value); setError(null); })
      .catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't load this mix.")); });
    return () => abort.abort();
  }, [provider, mix.id, attempt]);
  const shown = tracks ?? [];
  return <TrackListScreen
    title={mix.title}
    subtitle={mixDetail(provider)}
    art={mix.imageUrl ? <CollectionArt image={mix.imageUrl} /> : <CollectionArt tracks={shown} />}
    tracks={shown}
    source={{ kind: "search", id: `mix:${provider}:${mix.id}` }}
    loading={!tracks && !error}
    error={error}
    onRefresh={() => setAttempt(count => count + 1)}
    collectionActions={offlineActive() ? [] : [{ label: "Download Mix", icon: "download", disabled: !shown.length, run: () => openDownloadSheet(shown, mix.title, { id: `${provider}:${mix.id}`, kind: "mix" }) }]}
  />;
}

/** An album's songs from its service, or from the library for albums no catalog knows. */
export function AlbumScreen({ album, reveal }: { album: CatalogAlbum; reveal?: string }) {
  const library = useLibrary();
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const fromLibrary = () => tracksForEntity({ kind: "album", album }, library.tracks);
    void albumTracks(album, abort.signal).then(value => setTracks(sortAlbumTracks(value))).catch(failure => {
      if (abort.signal.aborted) return;
      const known = fromLibrary();
      if (known.length) setTracks(known); else setError(reason(failure, "Couldn't load this album."));
    });
    return () => abort.abort();
    // The library only fills in when the catalog can't answer; it isn't a reason to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [album]);
  const shown = tracks ?? [];
  // Desktop's AlbumAbout: asked once the tracklist is in, since a recording helps find the release.
  const [info, setInfo] = useState<AlbumInfo | null>(null);
  const [expanded, setExpanded] = useState(false);
  const first = tracks?.[0];
  useEffect(() => {
    if (!tracks || offlineActive()) return;
    const abort = new AbortController();
    void albumInfo(album, first, abort.signal).then(setInfo).catch(() => {});
    return () => abort.abort();
  }, [album, first, tracks]);
  const about = useMemo(() => artistBiography(info?.description).join("\n\n"), [info?.description]);
  const release = [info?.label, info?.copyright].filter(Boolean).join(" · ");
  return <TrackListScreen
    title={album.title}
    albumLayout={albumLayout(album, shown)}
    subtitle={[album.artist, album.releaseDate?.slice(0, 4)].filter(Boolean).join(" · ")}
    art={<CollectionArt image={album.imageUrl ?? (shown[0] ? thumbnailArtwork(shown[0]) : null)} size={220} />}
    tracks={shown}
    source={{ kind: "search", id: `album:${album.id}` }}
    reveal={reveal}
    loading={!tracks && !error}
    error={error}
    collectionActions={offlineActive() ? [] : [
      { label: "Download Album", icon: "download", disabled: !shown.length, run: () => openDownloadSheet(shown, album.title, { id: album.id, kind: "album" }) },
      ...(info?.credits.length && canAny(library.connected, "credits") ? [{ label: "Credits", icon: "credits" as const, run: () => openAlbumCredits(album, info) }] : []),
    ]}
    footer={info?.source && (about || release) ? <View style={styles.about}>
      {!!about && <Touchable accessibilityRole="button" accessibilityLabel={expanded ? "Show less" : "Read more"} haptic="tick" scale={0.98} onPress={() => setExpanded(value => !value)}>
        <Text style={styles.biography} numberOfLines={expanded ? undefined : 4}>{about}</Text>
      </Touchable>}
      {!!release && <Text style={styles.release}>{release}</Text>}
    </View> : undefined}
  />;
}

/** An artist's popular songs, then their albums, as desktop's artist page. */
export function ArtistScreen({ artist }: { artist: CatalogArtist }) {
  const { push } = useNavigation();
  const run = useRun();
  const settled = useSettled();
  const [profile, setProfile] = useState<ArtistProfile | null>(() => cachedArtistProfile(artist) ?? null);
  const [albums, setAlbums] = useState<CatalogAlbum[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void artistProfile(artist, abort.signal).then(setProfile).catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't load this artist.")); });
    return () => abort.abort();
  }, [artist]);
  useEffect(() => {
    if (!settled) return;
    const abort = new AbortController();
    // Every release, a page at a time (as desktop's More releases), so each kind gets its own row.
    void (async () => {
      let offset: number | null = 0;
      const found: CatalogAlbum[] = [];
      for (let page = 0; offset !== null && page < 8; page++) {
        const next: Awaited<ReturnType<typeof artistAlbums>> = await artistAlbums(artist, offset, abort.signal);
        found.push(...next.albums);
        if (abort.signal.aborted) return;
        const batch = [...found];
        startTransition(() => setAlbums(batch));
        offset = next.nextOffset;
      }
    })().catch(() => {});
    return () => abort.abort();
  }, [artist, settled]);
  const shown = profile?.artist ?? artist;
  const popular = profile?.popularTracks ?? [];
  const library = useLibrary();
  const trackCards = useTrackCards();
  const sections = useMemo(() => artistReleaseSections(albums), [albums]);
  // Desktop's Saved songs: this artist's songs in the library.
  const saved = useMemo(() => {
    if (!settled) return [];
    const name = shown.name.toLowerCase();
    return library.tracks.filter(track => trackArtistCredits(track).some(credit => credit.name.toLowerCase() === name));
  }, [library.tracks, shown.name, settled]);
  return <TrackListScreen
    title={shown.name}
    subtitle={musicProviderName(shown.provider)}
    art={<CardArt image={shown.imageUrl ?? artist.imageUrl} label={shown.name} round size={180} />}
    deferRows
    tracks={popular}
    source={{ kind: "search", id: `artist:${artist.id}` }}
    loading={!profile && !error}
    error={error ?? profile?.popularTracksError}
    header={<>
      {profile?.biography && <Touchable accessibilityRole="button" accessibilityLabel={expanded ? "Show less" : "Read more"} haptic="tick" scale={0.98} onPress={() => setExpanded(value => !value)}>
        <Text style={styles.biography} numberOfLines={expanded ? undefined : 4}>{profile.biography}</Text>
      </Touchable>}
      {sections.map(section => <View key={section.title} style={styles.bleed}><CardRow title={section.title} cards={section.albums.map(album => albumCard(album, push, run))} /></View>)}
      {saved.length > 0 && <View style={styles.bleed}><CardRow title="In Your Library" cards={trackCards(saved, `artist-saved:${artist.id}`)} /></View>}
      {settled && popular.length > 0 && <Text style={styles.listHeading}>Popular</Text>}
    </>}
  />;
}

/** Library › Tracks, Artists or Albums. */
export function SectionScreen({ section }: { section: "artists" | "albums" | "tracks" }) {
  const library = useLibrary();
  const { push, bottomInset } = useNavigation();
  const run = useRun();
  const scroll = useAnimatedValue(0);
  const cards = useMemo(() => section === "artists"
    ? libraryArtists(library.tracks).map(artist => artistCard(artist, push, run))
    : section === "albums" ? libraryAlbums(library.tracks).map(album => albumCard(album, push, run)) : [], [section, library.tracks, push, run]);
  const [query, setQuery] = useState("");
  const terms = useMemo(() => filterTerms(query), [query]);
  const shown = useMemo(() => cards.filter(card => textMatches([card.title, card.subtitle].filter(Boolean).join("\n"), terms)), [cards, terms]);
  const [length, setLength] = useState(0);
  const tucks = !terms.length && pillTucks(length + bottomInset);
  if (section === "tracks") {
    return <TrackListScreen
      title="Songs"
      art={<CollectionArt tracks={library.tracks} />}
      tracks={library.tracks}
      source={{ kind: "library", id: "library" }}
      loading={library.loading}
      error={library.error}
      onRefresh={refreshLibrary}
      remove={{ label: "Remove from Library", run: track => removeFromLibrary([track]) }}
      onReorder={offlineActive() ? undefined : reorderLibrary}
      collectionActions={offlineActive() ? [] : [{ label: "Download", icon: "download", disabled: !library.tracks.length, run: () => openDownloadSheet(library.tracks, "your library") }]}
    />;
  }
  const title = section === "artists" ? "Artists" : "Albums";
  return <View style={styles.screen}>
    <CardGrid cards={shown} bottomInset={tucks ? bottomInset - space.lg : bottomInset + DOCK_FIELD_ROOM} onEnd={setLength} scroll={scroll} empty={terms.length ? `No ${section} match “${query.trim()}”.` : undefined}
      header={<PageHeader title={title} subtitle={`${shown.length} ${shown.length === 1 ? section.slice(0, -1) : section}`} scroll={scroll} />} />
    <CompactBar title={title} scroll={scroll} />
    {cards.length > 0 && <DockBar><DockField pill="Filter" value={query} onChangeText={setQuery} placeholder={`Filter ${cards.length} ${section}`} accessibilityLabel={`Filter ${section}`} rest={bottomInset} tuck={tucks ? { scroll, end: length + bottomInset - space.lg } : undefined} /></DockBar>}
  </View>;
}

/**
 * Songs saved on this phone, which play with or without a server: the playlists, albums and
 * mixes sent here first, each as one, then every song. Given a collection, just its songs.
 */
const ALL_DOWNLOADED = "all";
const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes > 1024 ** 3 ? 1 : 2)} GB`;

/**
 * What's on this phone, grouped by where it came from, as Qobuz does: every song together, then
 * the playlists and albums downloaded. A library playlist counts once all its songs are here,
 * wherever the download was started.
 */
function useDownloaded() {
  const { phone, active, collections } = useDownloads();
  const library = useLibrary();
  const all = useMemo(() => new Map([...phone.values()].map(entry => [entry.id, phoneTrack(entry)])), [phone]);
  const shown = useMemo(() => {
    const remembered = collections.map(collection => ({ ...collection, tracks: collection.trackIds.flatMap(id => all.get(id) ?? []) }));
    const known = new Set(remembered.map(collection => `${collection.kind}:${collection.id}`));
    const complete = library.playlists
      .filter(playlist => playlist.trackIds.length > 0 && !known.has(`playlist:${playlist.id}`) && playlist.trackIds.every(id => all.has(id)))
      .map(playlist => ({ id: playlist.id, kind: "playlist" as const, title: playlist.name, trackIds: playlist.trackIds, tracks: playlist.trackIds.map(id => all.get(id)!) }));
    return [...remembered, ...complete].filter(collection => collection.tracks.length > 0);
  }, [collections, all, library.playlists]);
  const sizeOf = (items: Track[]) => items.reduce((sum, track) => sum + (phone.get(track.globalId)?.sizeBytes ?? 0), 0);
  return { phone, active, all, shown, sizeOf };
}

/** The downloaded collections of some kinds, each a row that opens its songs. */
function DownloadedGroup({ downloaded, kinds, title }: { downloaded: ReturnType<typeof useDownloaded>; kinds: DownloadedCollection["kind"][]; title: string }) {
  const { push } = useNavigation();
  const items = downloaded.shown.filter(collection => kinds.includes(collection.kind));
  return items.length > 0 && <View>
    <Text style={styles.group}>{title}</Text>
    {items.map(collection => <Row key={`${collection.kind}:${collection.id}`} title={collection.title} detail={`${songs(collection.tracks.length)} · ${gigabytes(downloaded.sizeOf(collection.tracks))}`}
      art={<CardArt image={null} images={[...new Set(collection.tracks.map(track => thumbnailArtwork(track)).filter((url): url is string => !!url))].slice(0, 4)} size={48} />}
      onPress={() => push({ kind: "downloads", collection: `${collection.kind}:${collection.id}` })} />)}
  </View>;
}

export function DownloadsScreen({ collection: collectionKey }: { collection?: string }) {
  const downloaded = useDownloaded();
  const { active, all, shown, sizeOf } = downloaded;
  const { push, bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const opened = collectionKey && collectionKey !== ALL_DOWNLOADED ? shown.find(collection => `${collection.kind}:${collection.id}` === collectionKey) : undefined;
  const tracks = useMemo(() => opened ? opened.tracks : [...all.values()], [opened, all]);
  if (!collectionKey) {
    const total = sizeOf(tracks);
    return <View style={styles.screen}>
      <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen} contentContainerStyle={{ paddingBottom: bottomInset + 24 }} scrollEventThrottle={16}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}>
        <PageHeader title="Downloads" scroll={scroll} />
        <Row title="All Downloaded" detail={`${songs(tracks.length)} · ${gigabytes(total)}${active ? ` · ${active.done + 1} of ${active.total}` : ""}`} icon="download"
          onPress={() => push({ kind: "downloads", collection: ALL_DOWNLOADED })} />
        <DownloadedGroup downloaded={downloaded} kinds={["playlist", "mix"]} title="Playlists" />
        <DownloadedGroup downloaded={downloaded} kinds={["album"]} title="Albums" />
      </FrontPageScroll>
      <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
      <CompactBar title="Downloads" scroll={scroll} />
    </View>;
  }
  const size = sizeOf(tracks);
  return <TrackListScreen
    albumLayout={opened?.kind === "album" ? albumLayout(opened, tracks) : undefined}
    title={opened?.title ?? "All Downloaded"}
    subtitle={`${gigabytes(size)}${!opened && active ? ` · ${active.done + 1} of ${active.total}` : ""}`}
    art={<CollectionArt tracks={tracks} />}
    tracks={tracks}
    source={{ kind: "library", id: opened ? `downloads:${collectionKey}` : "downloads" }}
    remove={{ label: "Remove Download", run: track => removePhoneDownloads([track.globalId]) }}
    collectionActions={[{ label: opened ? "Remove Downloads" : "Remove All Downloads", icon: "remove", destructive: true, disabled: !tracks.length,
      run: () => void removePhoneDownloads(tracks.map(track => track.globalId)).then(() => showToast("Downloads removed")) }]}
  />;
}

function Row({ title, detail, icon, art, onPress }: { title: string; detail?: string; icon?: IconName; art?: React.ReactNode; onPress(): void }) {
  return (
    <Touchable accessibilityRole="button" accessibilityLabel={[title, detail].filter(Boolean).join(", ")} highlight haptic="select" scale={0.98} onPress={onPress} style={styles.row}>
      {art ?? (icon && <View style={styles.rowIcon}><Icon name={icon} size={18} color={colors.secondary} /></View>)}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle} numberOfLines={1}>{title}</Text>
        {detail && <Text style={styles.rowDetail} numberOfLines={1}>{detail}</Text>}
      </View>
      <Icon name="back" rotation={180} size={12} color={colors.faint} />
    </Touchable>
  );
}

/** A playlist as one line of a group: its art, name and where it leads. */
type PlaylistEntry = { key: string; id: string; name: string; detail: string; art: React.ReactNode; provider?: Service; editable: boolean };
function PlaylistLine({ entry }: { entry: PlaylistEntry }) {
  return <View style={styles.playlistLine}>
    {entry.art}
    <View style={styles.rowText}>
      <Text style={styles.rowTitle} numberOfLines={1}>{entry.name}</Text>
      <Text style={styles.rowDetail} numberOfLines={1}>{entry.detail}</Text>
    </View>
    <Icon name="back" rotation={180} size={12} color={colors.faint} />
  </View>;
}

/** Memoized, with `PlaylistGroup`: a hold re-renders the page, and every row setting up its gestures again stalled the lift. */
const PlaylistRow = memo(function PlaylistRow({ entry, index, held, reorder, push }: { entry: PlaylistEntry; index: LivePlace; held: number; reorder: RowReorder; push(route: Route): void }) {
  const { id, name, provider, editable } = entry;
  return <ReorderRow index={index} held={held} reorder={reorder} onHold={(_, frame: Frame) => openPlaylistMenu({ id, name, provider, editable }, { frame, node: <PlaylistLine entry={entry} /> })}>
    <PlaylistTouch entry={entry} onPress={() => push(provider ? { kind: "playlist", id, provider, name } : { kind: "playlist", id, name })} />
  </ReorderRow>;
});
/** Inside its ReorderRow, so the row hears when the touch shows as a press (its hold's highlight starts then). */
function PlaylistTouch({ entry, onPress }: { entry: PlaylistEntry; onPress(): void }) {
  const pressShown = useContext(PressShown);
  return <Touchable accessibilityRole="button" accessibilityLabel={`${entry.name}, ${entry.detail}`} accessibilityHint="Hold for options, or drag to reorder." highlight={!pressShown} bleed={!pressShown} scale={1} haptic="select"
    onPressIn={() => pressShown?.()} onPress={onPress} style={styles.playlistTouch}>
    <PlaylistLine entry={entry} />
  </Touchable>;
}

/** One group of playlists, held and dragged into the order every device shares (desktop's sidebar). */
const PLAYLIST_ROW = 64;
const PlaylistGroup = memo(function PlaylistGroup({ group, entries, push, page }: { group: "ambra" | Service; entries: PlaylistEntry[]; push(route: Route): void; /** The page's scroll view, which stays put while a playlist is held up. */ page: RefObject<ComponentRef<typeof ScrollView> | null> }) {
  const [shown, setPending] = useOptimisticOrder(entries, entry => entry.key);
  // Rows take their place from here, so a drop's rows never jump (see `useLivePlaces`).
  const placeOf = useLivePlaces(useMemo(() => shown.map(entry => entry.key), [shown]));
  const reorder = useReorder({
    list: page as never, data: shown, count: shown.length, scrolls: false,
    onMove: (from, to) => {
      const next = moved(shown.map(entry => entry.key), from, to);
      setPending(next);
      void reorderPlaylists(group, next).catch(failure => showToast(reason(failure, "Couldn't save the playlist order."), true));
    },
    renderLifted: index => shown[index] ? <PlaylistLine entry={shown[index]} /> : null,
  });
  const { from, to, controller, ripple } = reorder;
  const rowReorder = useMemo(() => ({ from, to, controller, ripple }), [from, to, controller, ripple]);
  const front = useFront();
  const built = useGradual(shown.length, 8, front ? 3 : 1, front);
  return <View {...reorder.containerProps} style={styles.playlists}>
    {shown.slice(0, built).map((entry, index) => <PlaylistRow key={entry.key} entry={entry} {...placeOf(entry.key, index)} reorder={rowReorder} push={push} />)}
    {built < shown.length && <View style={{ height: (shown.length - built) * PLAYLIST_ROW }} />}
    {reorder.overlay}
  </View>;
});

function RoundButton({ icon, label, onPress }: { icon: IconName; label: string; onPress(): void }) {
  return <Touchable accessibilityRole="button" accessibilityLabel={label} haptic="tap" scale={0.82} onPress={onPress} style={styles.roundButton}><Icon name={icon} size={18} /></Touchable>;
}

type PlaylistTarget = { id: string; name: string; provider?: Service; editable: boolean };
/**
 * Desktop's playlist menu (PlaylistActions), for holding a playlist in a list: rename, duplicate,
 * download and delete without opening it.
 */
function openPlaylistMenu(playlist: PlaylistTarget, lifted: Lifted) {
  if (offlineActive()) return;
  const { id, name, provider, editable } = playlist;
  const ambra = provider ? undefined : librarySnapshot().playlists.find(item => item.id === id);
  const tracks = ambra ? playlistSongs(ambra) : [];
  // A service's playlist loads its songs only once an action needs them.
  const loaded = async () => provider ? (cachedPlaylist(provider, id) ?? await servicePlaylistContents(provider, id)).tracks : tracks;
  openMenu({ lifted, title: name, subtitle: provider ? musicProviderName(provider) : "AMBRA playlist", actions: [
    ...(editable ? [{ label: "Rename", icon: "edit" as const, run: () => openPrompt({ title: "Rename playlist", initial: name, confirmLabel: "Save",
      onSubmit: (value: string) => (provider ? renameServicePlaylist(provider, id, value).then(refreshLibrary) : renamePlaylist(id, value)) }) }] : []),
    ...(ambra || provider ? [
      { label: "Duplicate", icon: "duplicate" as const, run: () => void loaded().then(songs => duplicatePlaylist(name, songs)).then(() => showToast("Playlist duplicated")).catch(failure => showToast(reason(failure, "Couldn't duplicate this playlist."), true)) },
      { label: "Download", icon: "download" as const, disabled: !provider && !tracks.length, run: () => void loaded().then(songs => openDownloadSheet(songs, name, { id: provider ? `${provider}:${id}` : id, kind: "playlist" as const }))
        .catch(failure => showToast(reason(failure, "Couldn't load these songs."), true)) },
    ] : []),
    ...(editable ? [{ label: "Delete", short: "Delete", icon: "remove" as const, destructive: true, run: () => openPrompt({ title: "Delete playlist?", message: `Delete “${name}”? This can't be undone.`, confirmLabel: "Delete", destructive: true,
      onSubmit: () => (provider ? deleteServicePlaylist(provider, id).then(refreshLibrary) : deletePlaylist(id)) }) }] : []),
  ] });
}

/** Between the library's lines coming in at launch: close behind one another, as one list. */
const LINE_TURN_MS = 25;

/** Desktop's library overview and sidebar playlists, together on one page. */
export function LibraryScreen() {
  const library = useLibrary();
  const downloaded = useDownloaded();
  const { phone } = downloaded;
  const { push, bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const [refreshing, setRefreshing] = useState(false);
  const [importing, setImporting] = useState<{ done: number; total: number } | null>(null);
  const offline = offlineActive();
  const overview = useRef<ComponentRef<typeof View>>(null);
  const overviewArrival = useArrival(overview, ROW_TURN_MS);
  const artists = useMemo(() => libraryArtists(library.tracks).length, [library.tracks]);
  const albums = useMemo(() => libraryAlbums(library.tracks).length, [library.tracks]);
  const ambraEntries = useMemo(() => {
    const byId = new Map(library.tracks.map(track => [track.globalId, track]));
    const covers = (trackIds: string[]) => trackIds.map(id => thumbnailArtwork(library.playlistTracks.get(id) ?? byId.get(id))).filter((url): url is string => !!url).slice(0, 4);
    return library.playlists.map((playlist): PlaylistEntry => ({ key: playlist.id, id: playlist.id, name: playlist.name, detail: `AMBRA · ${songs(playlist.trackIds.length)}`, editable: true,
      art: <CardArt image={playlist.artwork?.[0] ?? null} images={covers(playlist.trackIds)} size={48} /> }));
  }, [library.playlists, library.playlistTracks, library.tracks]);
  const known = useProviders();
  const serviceEntries = useMemo(() => known.map(({ id: service }) => ({ service, entries: (library.servicePlaylists[service] ?? []).map((playlist): PlaylistEntry => ({
    key: `service:${service}:${playlist.id}`, id: playlist.id, name: playlist.name, detail: songs(playlist.trackCount), provider: service, editable: playlist.editable,
    art: <CardArt image={null} images={playlist.artwork?.map(url => playlistArtwork(service, url))} size={48} icon={`service:${service}`} /> })) })), [known, library.servicePlaylists]);
  return <View style={styles.screen}>
    <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen} contentContainerStyle={{ paddingBottom: bottomInset + 24 }} scrollEventThrottle={16}
      onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void refreshLibrary().finally(() => setRefreshing(false)); }} tintColor={colors.text} colors={[colors.text]} progressBackgroundColor={colors.raised} />}>
      <Arrive><PageHeader title="Library" scroll={scroll}
        right={<View style={styles.headerButtons}>
          {!offline && <RoundButton icon="add" label="New playlist" onPress={() => openPrompt({ title: "New playlist", initial: "", confirmLabel: "Create", onSubmit: value => createPlaylist(value) })} />}
          <StatusDot />
          <RoundButton icon="settings" label="Settings" onPress={() => push({ kind: "settings" })} />
        </View>} /></Arrive>
      {!offline && <>
        <View ref={overview} style={styles.overview}>
          {([["tracks", "Songs", library.tracks.length], ["artists", "Artists", artists], ["albums", "Albums", albums]] as const).map(([section, label, count], index) => (
            <View key={section} style={styles.overviewSlot}><ArrivingCard arrival={overviewArrival} index={index}><Touchable accessibilityRole="button" accessibilityLabel={`${label}, ${count}`} scale={0.94} haptic="select" onPress={() => push({ kind: "section", section })} style={styles.overviewCard}>
              <Text style={styles.overviewCount}>{count}</Text>
              <Text style={styles.overviewTitle}>{label}</Text>
            </Touchable></ArrivingCard></View>
          ))}
        </View>
        {library.error && <Text accessibilityRole="alert" style={styles.error}>{library.error}</Text>}
      </>}
      <Arrive spend={LINE_TURN_MS}><Row title="Downloads" detail={songs(phone.size)} icon="download" onPress={() => push({ kind: "downloads" })} /></Arrive>
      {!offline && <Arrive spend={LINE_TURN_MS}><Row title="Listening Stats" detail={library.history.length ? `${songs(library.history.length)} played` : undefined}
        art={<View style={styles.rowIcon}><View style={styles.statsGlyph}>{[0.45, 1, 0.7].map(height => <View key={height} style={[styles.statsGlyphBar, { height: `${height * 100}%` }]} />)}</View></View>}
        onPress={() => push({ kind: "stats" })} /></Arrive>}
      {!offline && !directMode && <Arrive spend={LINE_TURN_MS}><Row title={importing ? `Importing ${importing.done} of ${importing.total}…` : "Import Music"} icon="add" onPress={() => {
        if (importing) return;
        void importMusic((done, total) => setImporting({ done, total })).then(({ imported, failed }) => {
          if (failed.length) showToast(`${imported} imported, ${failed.length} failed: ${failed[0]}`, true);
          else if (imported) showToast(`Imported ${songs(imported)}`);
        }).catch(failure => showToast(reason(failure, "Couldn't import music."), true)).finally(() => setImporting(null));
      }} /></Arrive>}
      {!offline && <>
        <Arrive><Text style={styles.group}>Playlists</Text></Arrive>
        {library.loading && !library.loadedAt && <ActivityIndicator color={colors.muted} style={styles.loading} />}
        <Arrive><PlaylistGroup group="ambra" push={push} page={list} entries={ambraEntries} /></Arrive>
        {serviceEntries.map(({ service, entries }) => entries.length > 0 && <Arrive key={service}><View style={library.connected?.[service] === false && styles.away}>
          <Text style={styles.group}>{musicProviderName(service)}</Text>
          {library.connected?.[service] === false && <Text style={styles.awayReason}>{providerProblem(service)}</Text>}
          <PlaylistGroup group={service} push={push} page={list} entries={entries} />
        </View></Arrive>)}
      </>}
      {/* Away from the server, what's on this phone stands where the library's playlists would. */}
      {offline && <>
        <Arrive><DownloadedGroup downloaded={downloaded} kinds={["playlist", "mix"]} title="Playlists" /></Arrive>
        <Arrive><DownloadedGroup downloaded={downloaded} kinds={["album"]} title="Albums" /></Arrive>
      </>}
    </FrontPageScroll>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Library" scroll={scroll} />
  </View>;
}

const mixCard = (provider: MixSource, mix: RecommendationMix, images: string[] | undefined, push: (route: Route) => void, run: Run, subtitle?: string): Card => ({
  key: mix.id, title: mix.title, subtitle, image: mix.imageUrl, images, onPress: () => push({ kind: "mix", provider, mix }),
  onLongPress: collectionHold(run, mix.title, `mix:${provider}:${mix.id}`, () => recommendationMix(provider, mix.id),
    <PlaylistLine entry={{ key: `mix:${provider}:${mix.id}`, id: mix.id, name: mix.title, detail: mixDetail(provider), editable: false, art: <CardArt image={mix.imageUrl} images={images} size={48} /> }} />, { id: `${provider}:${mix.id}`, kind: "mix" }),
});

/** A service's own home: its mixes in their sections, and the albums it suggests. */
const ProviderHome = memo(function ProviderHome({ provider }: { provider: Service }) {
  const { push } = useNavigation();
  const run = useRun();
  const [value, setValue] = useState<ProviderRecommendations | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [art, setArt] = useState<Record<string, { imageUrl: string | null; albumImageUrls?: string[] }>>({});
  useEffect(() => {
    const abort = new AbortController();
    void providerRecommendations(provider, abort.signal).then(found => {
      setValue(found);
      // Mixes without a cover borrow one from the server, as desktop's cards do.
      for (const mix of found.mixes.filter(item => item.artworkFallback && !item.imageUrl)) {
        void recommendationArtwork(provider, mix.id, abort.signal).then(result => setArt(current => ({ ...current, [mix.id]: result }))).catch(() => {});
      }
    }).catch(failure => { if (!abort.signal.aborted) setError(reason(failure, `Couldn't load ${musicProviderName(provider)} recommendations.`)); });
    return () => abort.abort();
  }, [provider]);
  const display = useProviders().find(({ id }) => id === provider)?.display;
  const fallback = display?.mixesTitle ?? "Made for you";
  const sections = new Map<string, RecommendationMix[]>();
  for (const mix of value?.mixes ?? []) sections.set(mix.section || fallback, [...(sections.get(mix.section || fallback) ?? []), mix]);
  const albums = (value?.albums ?? []).filter(album => album.provider === provider)
    .sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title));
  const rows = useGradual(sections.size + 1, 1, 1);
  return <>
    {!sections.size && <CardRow title={fallback} cards={[]} empty={error ?? (value ? undefined : "Loading recommendations…")} />}
    {[...sections].slice(0, rows).map(([title, mixes]) => <CardRow key={title} title={title} cards={mixes.map(mix => {
      const imageUrl = mix.imageUrl ?? art[mix.id]?.imageUrl ?? null;
      const images = art[mix.id]?.albumImageUrls;
      return mixCard(provider, { ...mix, imageUrl }, images, push, run);
    })} />)}
    {albums.length > 0 && rows > sections.size && <CardRow title={display?.albumsTitle ?? "Recommended albums"} cards={albums.map(album => albumCard(album, push, run))} />}
  </>;
});

/** Songs as cards: tap plays from there on; hold for the song's menu. */
function useTrackCards() {
  const run = useRun();
  const { openSong } = useTrackMenus();
  const entriesFor = (tracks: Track[], id: string) => tracks.map((item, index) => ({ globalTrackId: item.globalId, source: { kind: "search" as const, id, entryId: index + 1 } }));
  return (tracks: Track[], id: string): Card[] => tracks.map((track, index) => ({
    key: track.globalId, title: track.name, subtitle: track.artist, image: thumbnailArtwork(track),
    onPress: () => run(() => changeQueue(queue => playEntries(queue, entriesFor(tracks, id).slice(index), tracks), true)),
    // The same menu as a song held in a playlist, the card turning into that song's row to make room for it.
    onLongPress: lift => {
      const view = sessionView();
      const current = currentTrack(view)?.globalId === track.globalId;
      openSong(index, entriesFor(tracks, id), tracks, { ...lift, shaded: current, row: <TrackRow track={track} index={index} active={current} playing={current && !!view?.playing} shade={false} onPress={noop} /> });
    },
  }));
}

/** Desktop's home: what you played, your playlists, what to discover; or a service's own home. */
export function HomeScreen() {
  const library = useLibrary();
  const { phone } = useDownloads();
  const { push, bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const [source, setSource] = useState<"ambra" | Service>("ambra");
  const [found, setFound] = useState<Discover | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const offline = offlineActive();
  const known = useProviders();
  const connected = known.filter(item => library.connected?.[item.id] && can(item, "recommendations")).map(({ id }) => id);
  const shownSource = source !== "ambra" && connected.includes(source) ? source : "ambra";
  // Each source's home stays built once opened, so going back to one shows it at once. The
  // services' homes are built ahead, out of sight, once this one has had a moment to settle:
  // building one as it was picked (and waiting on the service) held the switch up for seconds.
  const [built, setBuilt] = useState<ReadonlySet<Service>>(() => new Set());
  const connectedKey = connected.join(",");
  useEffect(() => {
    if (offline || !connectedKey) return;
    // One at a time, and never under a finger: each holds the screen up a moment.
    let cancel = () => {};
    const build = ([service, ...rest]: Service[], wait: number) => {
      cancel = whenQuiet(() => { startTransition(() => setBuilt(current => new Set([...current, service]))); if (rest.length) build(rest, 700); }, wait);
    };
    build(connectedKey.split(",") as Service[], 3500);
    return () => cancel();
  }, [offline, connectedKey]);
  // Segmented makes this a transition: the pill moves at once while the page builds.
  const pick = (next: "ambra" | Service) => {
    setSource(next);
    if (next !== "ambra") setBuilt(current => current.has(next) ? current : new Set([...current, next]));
  };
  useEffect(() => {
    if (offline) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The server makes the day's mixes in the background; ask again until they're in.
    const load = () => void discover(abort.signal).then(async value => {
      await entranceOver();
      if (abort.signal.aborted) return;
      setFound(value);
      setDiscoverError(null);
      if (value.status === "loading") timer = setTimeout(load, value.refreshAfterMs ?? 2000);
    }).catch(failure => { if (!abort.signal.aborted) setDiscoverError(reason(failure, "Couldn't load recommendations.")); });
    load();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [offline, library.loadedAt]);
  const run = useRun();
  const trackCards = useTrackCards();
  const ordered = useMemo(() => [...library.history].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt), [library.history]);
  // Desktop's split: the last month, and older songs worth coming back to.
  const [cutoff] = useState(() => Date.now() - 30 * 24 * 60 * 60 * 1000);
  const recent = useMemo(() => ordered.filter(entry => entry.lastPlayedAt > cutoff).slice(0, 20).map(entry => entry.track), [ordered, cutoff]);
  // Only saved songs: one played once and never kept is not worth coming back to.
  const saved = useMemo(() => new Set([...library.tracks.map(track => track.globalId), ...library.playlistTracks.keys()]), [library.tracks, library.playlistTracks]);
  const older = useMemo(() => ordered.filter(entry => entry.lastPlayedAt <= cutoff && saved.has(entry.track.globalId)).reverse().slice(0, 20).map(entry => entry.track), [ordered, cutoff, saved]);
  const downloaded = useMemo(() => [...phone.values()].map(phoneTrack), [phone]);
  const covers = (trackIds: string[]) => trackIds.map(id => library.playlistTracks.get(id)).map(track => thumbnailArtwork(track)).filter((url): url is string => !!url).slice(0, 4);
  return (
    <View style={styles.screen}>
      <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen} contentContainerStyle={{ paddingBottom: bottomInset + 24 }} scrollEventThrottle={16}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}>
        <Arrive><PageHeader title="Home" scroll={scroll}
          right={<View style={styles.homeHeaderButtons}>
            <StatusDot />
            <RoundButton icon="settings" label="Settings" onPress={() => push({ kind: "settings" })} />
          </View>} /></Arrive>
        {!offline && connected.length > 0 && <Arrive><Segmented<"ambra" | Service> label="Recommendations from" value={shownSource} onChange={pick}
          items={[{ value: "ambra" as const, label: "AMBRA" }, ...connected.map(service => ({ value: service, label: musicProviderName(service) }))]} /></Arrive>}
        {offline ? <CardRow title="Downloads" cards={trackCards(downloaded, "downloads")} />
          : <>
          {connected.filter(service => built.has(service) || service === shownSource).map(service => (
            <View key={service} style={service === shownSource ? null : styles.hidden}><ProviderHome provider={service} /></View>
          ))}
          <View style={shownSource === "ambra" ? null : styles.hidden}>
            <CardRow title="Recently Played" cards={trackCards(recent, "recent")} />
            <CardRow title="Your Playlists" cards={[
              ...library.playlists.map(playlist => ({ key: playlist.id, title: playlist.name, subtitle: songs(playlist.trackIds.length), image: playlist.artwork?.[0] ?? null, images: covers(playlist.trackIds), onPress: () => push({ kind: "playlist", id: playlist.id, name: playlist.name }),
                // The card turns into its row in the library as its menu opens, as it is held there.
                onLongPress: (lift: Lifted) => openPlaylistMenu({ id: playlist.id, name: playlist.name, editable: true }, { ...lift, row: <PlaylistLine entry={{ key: playlist.id, id: playlist.id, name: playlist.name, detail: `AMBRA · ${songs(playlist.trackIds.length)}`, editable: true,
                  art: <CardArt image={playlist.artwork?.[0] ?? null} images={covers(playlist.trackIds)} size={48} /> }} /> }) })),
              ...known.flatMap(({ id: service }) => (library.servicePlaylists[service] ?? []).map(playlist => ({ key: `${service}:${playlist.id}`, title: playlist.name, subtitle: musicProviderName(service), image: null, images: playlist.artwork?.map(url => playlistArtwork(service, url)), icon: `service:${service}` as const, onPress: () => push({ kind: "playlist", id: playlist.id, provider: service, name: playlist.name }),
                onLongPress: (lift: Lifted) => openPlaylistMenu({ id: playlist.id, name: playlist.name, provider: service, editable: playlist.editable }, { ...lift, row: <PlaylistLine entry={{ key: `service:${service}:${playlist.id}`, id: playlist.id, name: playlist.name, detail: songs(playlist.trackCount), provider: service, editable: playlist.editable,
                  art: <CardArt image={null} images={playlist.artwork?.map(url => playlistArtwork(service, url))} size={48} icon={`service:${service}`} /> }} /> }) }))),
            ]} />
            {older.length > 0 && <CardRow title="Haven’t Played in a While" cards={trackCards(older, "older")} />}
            {(!found || found.status === "loading" || found.mixes.length > 0) && <CardRow title="Made for You" empty={discoverError ?? "Making your mixes…"}
              cards={(found?.mixes ?? []).map(({ id, title, albumImageUrls, detail }) => mixCard("ambra", { id, title, imageUrl: null }, albumImageUrls, push, run, detail))} />}
            {downloaded.length > 0 && <CardRow title="On This Phone" cards={trackCards(downloaded, "downloads")} />}
          </View>
          </>}
      </FrontPageScroll>
      <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
      <CompactBar title="Home" scroll={scroll} />
    </View>
  );
}

export { albumCard, artistCard };

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  hidden: { display: "none" },
  /** A signed-out service's playlists, dimmed as desktop dims them. */
  away: { opacity: 0.38 },
  awayReason: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, marginHorizontal: 20, marginBottom: 8 },
  headerButtons: { flexDirection: "row", gap: 8, paddingBottom: 6 },
  homeHeaderButtons: { flexDirection: "row", gap: 8 },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: colors.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  overview: { flexDirection: "row", gap: 10, paddingHorizontal: 20, marginBottom: 14 },
  overviewSlot: { flex: 1 },
  overviewCard: { borderRadius: radius.lg, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, backgroundColor: colors.raised, padding: 14, gap: 2 },
  overviewTitle: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail },
  overviewCount: { color: colors.text, fontFamily: fonts.serif, fontSize: 30, fontVariant: ["tabular-nums"] },
  // Held rows' frame sits in from the phone's sides, as a song's does, so the lift looks the same.
  playlists: { marginHorizontal: 12 },
  playlistTouch: { height: PLAYLIST_ROW },
  playlistLine: { flexDirection: "row", alignItems: "center", gap: 14, height: PLAYLIST_ROW, paddingHorizontal: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 64, paddingHorizontal: 20, paddingVertical: 8 },
  statsGlyph: { flexDirection: "row", alignItems: "flex-end", gap: 2, height: 14 },
  statsGlyphBar: { width: 3, borderRadius: 1, backgroundColor: colors.secondary },
  rowIcon: { width: 48, height: 48, borderRadius: radius.md, borderCurve: "continuous", alignItems: "center", justifyContent: "center", backgroundColor: colors.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  rowText: { flex: 1, gap: 3 },
  rowTitle: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row },
  rowDetail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption },
  group: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 20, paddingTop: 26, paddingBottom: 6 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.detail, paddingHorizontal: 20, paddingBottom: 8 },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, paddingHorizontal: 20, paddingVertical: 8 },
  loading: { padding: 16 },
  bleed: { marginHorizontal: -12 },
  release: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 17, paddingHorizontal: 8, paddingBottom: 8 },
  about: { paddingTop: space.lg },
  biography: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 21, paddingHorizontal: 8, paddingBottom: 4 },
  status: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 19, paddingHorizontal: 12, paddingBottom: 8 },
  listHeading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 8, paddingTop: 20, paddingBottom: 8 },
});
