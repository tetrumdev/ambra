import { useDeferredValue, useMemo, useState, type LiHTMLAttributes, type ReactNode } from "react";
import "./ListeningStats.css";
import type { ListeningEntry } from "../hooks/useListeningHistory";
import type { Track } from "../types/music";
import { formatTotalDuration } from "../utils/totalDuration";
import { listenedFigure, listeningChange, listeningStats, plural, timeframes, type ListeningStats as Stats, type Timeframe } from "../utils/listeningStats";
import { Segmented } from "./settings/SettingsControls";
import { TrackArtwork } from "./TrackArtwork";
import { ArtworkImage } from "./ArtworkImage";
import { MenuDotsIcon } from "./MenuDotsIcon";
import { useSongMenus, type OnAction, type SongMenuOptions } from "./HomeView";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { albumForTrack, artistForTrack, type BrowseEntity } from "../utils/browse";
import { trackArtistCredits } from "../utils/trackArtists";
import { ArtistLinks } from "./ArtistLinks";
import { playSongOnDoubleClick } from "../utils/trackMenu";

/** Plays over the period as columns; pointing at one reads it out above the chart. */
function Activity({ activity }: { activity: Stats["activity"] }) {
  const [pointed, setPointed] = useState<number | null>(null);
  const busiest = activity.reduce((best, slot, index) => slot.plays > activity[best].plays ? index : best, 0);
  const most = activity[busiest].plays;
  const shown = activity[pointed ?? busiest];
  const middle = activity[Math.floor((activity.length - 1) / 2)];
  return <section className="statsPanel statsWide statsActivityPanel">
    <header className="statsPanelHeader">
      <h2 className="uiSectionLabel">Activity</h2>
      {most > 0 && <p className="statsReadout" aria-live="polite">
        <span>{pointed === null ? "Busiest" : shown.label}</span>
        {pointed === null && <span className="statsReadoutWhen">{shown.label}</span>}
        <strong>{plural(shown.plays, "play")}</strong>
      </p>}
    </header>
    {most === 0 ? <p className="statsEmpty uiMessage">No plays in this period.</p> : <>
      <div className="statsActivity" role="img" aria-label={`Plays over time. Busiest: ${activity[busiest].label}, ${plural(most, "play")}.`}
        onPointerLeave={() => setPointed(null)}>
        {activity.map((slot, index) => <div key={index} className="statsActivitySlot" data-pointed={pointed === index || undefined}
          data-peak={pointed === null && index === busiest || undefined} onPointerEnter={() => setPointed(index)}>
          <span className="statsActivityBar" data-empty={slot.plays === 0 || undefined} style={{ height: `${(slot.plays / most) * 100}%` }} />
        </div>)}
      </div>
      <div className="statsActivityAxis" aria-hidden="true">
        <span>{activity[0].label}</span>
        {activity.length > 4 && <span>{middle.label}</span>}
        <span>{activity[activity.length - 1].label}</span>
      </div>
    </>}
  </section>;
}

/** The page of an artist these stats name, from the credit on one of their songs. */
function artistEntity(track: Track, name: string): BrowseEntity {
  return { kind: "artist", artist: artistForTrack(track, trackArtistCredits(track).find(credit => credit.name.toLowerCase() === name.toLowerCase())) };
}

/** The period's favourite, large, over a glow of its own artwork. */
function Spotlight({ kicker, name, detail, plays, track, imageUrl, round = false, onOpen }: {
  kicker: string; name: string; detail: string; plays: number; track: Track; imageUrl?: string | null; round?: boolean; onOpen: () => void;
}) {
  const art = imageUrl
    ? <ArtworkImage src={imageUrl} alt="" loading="lazy" />
    : <TrackArtwork track={track} alt="" loading="lazy" />;
  return <article className="statsSpotlight" data-round={round || undefined}>
    <div className="statsSpotlightGlow" aria-hidden="true">{art}</div>
    <div className="statsSpotlightArt">{art}</div>
    <div className="statsSpotlightText">
      <span className="uiSectionLabel">{kicker}</span>
      <h3 className="statsSpotlightName" data-tooltip={name} data-tooltip-overflow=""><button type="button" className="entityLink statsLink" onClick={onOpen}>{name}</button></h3>
      <span className="statsSpotlightDetail">{detail}</span>
      <span className="statsSpotlightPlays">{plural(plays, "play")}</span>
    </div>
  </article>;
}

type Row = { key: string; track?: Track; imageUrl?: string | null; name: string; detail?: ReactNode; plays: number; onOpen?: () => void };

function TopList({ title, rows, round = false, rank, end, rowProps, children }: {
  title: string; rows: Row[]; round?: boolean; children?: ReactNode;
  rank?: (row: Row, index: number) => ReactNode;
  end?: (row: Row) => ReactNode;
  rowProps?: (row: Row) => LiHTMLAttributes<HTMLLIElement> & { "data-menu-open"?: true };
}) {
  const most = rows[0]?.plays ?? 1;
  return <section className="statsPanel">
    <h2 className="uiSectionLabel">{title}</h2>
    {rows.length === 0 ? <p className="statsEmpty uiMessage">Nothing yet.</p> : <ol className="statsTopList" data-round={round || undefined}>
      {rows.map((row, index) => <li key={row.key} {...rowProps?.(row)}>
        {rank?.(row, index) ?? <span className="statsRank">{index + 1}</span>}
        {row.imageUrl ? <ArtworkImage className="statsArtwork" src={row.imageUrl} alt="" loading="lazy" />
          : row.track && <TrackArtwork className="statsArtwork" track={row.track} alt="" loading="lazy" />}
        <span className="statsTopName">
          <span data-tooltip={row.name} data-tooltip-overflow="">{row.onOpen
            ? <button type="button" className="entityLink statsLink" onClick={row.onOpen}>{row.name}</button> : row.name}</span>
          {row.detail && <span className="statsTopDetail">{row.detail}</span>}
          <span className="statsTopShare" aria-hidden="true"><span style={{ width: `${(row.plays / most) * 100}%` }} /></span>
        </span>
        <span className="statsTopPlays">{row.plays.toLocaleString()}</span>
        {end?.(row)}
      </li>)}
    </ol>}
    {children}
  </section>;
}

type SongControls = { onAction: OnAction; onOpenEntity: (entity: BrowseEntity) => void; songMenu: SongMenuOptions };

/** Like song rows elsewhere: the rank turns into a play button and options show on hover. */
function TopSongs({ tracks: ranked, onAction, onOpenEntity, songMenu }: SongControls & { tracks: Stats["tracks"] }) {
  const connected = useServiceAvailability();
  const tracks = useMemo(() => ranked.map(({ track }) => track), [ranked]);
  const byKey = useMemo(() => new Map(tracks.map(track => [track.globalId, track])), [tracks]);
  const { openFor, lit, openMenu, menus } = useSongMenus(tracks, onAction, onOpenEntity, songMenu);
  return <TopList title="Top Songs" rows={ranked.map(({ track, plays }) => ({ key: track.globalId, track, name: track.name, detail: <ArtistLinks track={track} onOpenEntity={onOpenEntity} />, plays }))}
    rowProps={row => {
      const track = byKey.get(row.key)!;
      return {
        className: "statsSong",
        "data-menu-open": lit === track.globalId || undefined,
        ...(isTrackAvailable(track, connected) && {
          onContextMenu: event => openMenu(track.globalId, event),
          onDoubleClick: event => playSongOnDoubleClick(event, () => onAction("play", tracks, track.globalId)),
        }),
      };
    }}
    rank={(row, index) => <button type="button" className="statsRank statsPlay" disabled={!isTrackAvailable(byKey.get(row.key)!, connected)}
      aria-label={`Play ${row.name}`} onClick={() => onAction("play", tracks, row.key)}>
      <span aria-hidden="true">{index + 1}</span>
      <img src="/play.svg" alt="" aria-hidden="true" />
    </button>}
    end={row => <button type="button" className="statsOptions" disabled={!isTrackAvailable(byKey.get(row.key)!, connected)} aria-haspopup="menu"
      aria-expanded={openFor === row.key} aria-label={`Options for ${row.name} by ${byKey.get(row.key)!.artist}`}
      onClick={event => openMenu(row.key, event)}>
      <MenuDotsIcon />
    </button>}>
    {menus}
  </TopList>;
}

/** Kept while the app is open, so returning to the page shows the period last picked. */
let lastTimeframe: Timeframe = "month";

export function ListeningStats({ entries, registerScrollElement, songs }: {
  entries: readonly ListeningEntry[];
  songs: SongControls;
  registerScrollElement: (element: HTMLDivElement | null) => void;
}) {
  const [picked, setPicked] = useState(lastTimeframe);
  // The choice shows at once; the figures follow, dimmed until they're the new period's.
  const timeframe = useDeferredValue(picked);
  // Ranges end when the page opened.
  const [now] = useState(Date.now);
  const stats = useMemo(() => listeningStats(entries, timeframe, now), [entries, timeframe, now]);
  const period = timeframes.find(option => option.value === timeframe)!;
  const figure = listenedFigure(stats.seconds);
  const change = listeningChange(stats);
  const [topTrack] = stats.tracks;
  const [topArtist] = stats.artists;

  return (
    <div className="libraryView smoothScroll listeningStats" ref={registerScrollElement}>
      <div className="libraryHeader statsHeader">
        <h1 className="libraryTitle uiPageTitle">Listening Stats</h1>
        <Segmented label="Timeframe" value={picked} options={timeframes} onChange={value => { lastTimeframe = value; setPicked(value); }} />
      </div>
      <div className="statsBody" aria-busy={picked !== timeframe}>
        <section className="statsHero statsWide" aria-label="Summary">
          <div className="statsHeroMain">
            <span className="statsHeroLabel">Time listened {period.period}</span>
            <p className="statsHeroFigure"><span className="statsHeroValue">{figure.value}</span><span className="statsHeroUnit">{figure.unit}</span></p>
            {change && <span className="statsChange" data-trend={change.change > 0 ? "up" : change.change < 0 ? "down" : undefined}>
              {change.label} <span>vs. {period.before}</span>
            </span>}
          </div>
          <dl className="statsFigures">
            <div><dt>Plays</dt><dd>{stats.plays.toLocaleString()}</dd></div>
            <div><dt>Songs</dt><dd>{stats.songCount.toLocaleString()}</dd></div>
            <div><dt>Artists</dt><dd>{stats.artistCount.toLocaleString()}</dd></div>
          </dl>
        </section>
        {stats.activity.length > 1 && <Activity activity={stats.activity} />}
        {topTrack && <Spotlight kicker="On repeat" name={topTrack.track.name} detail={topTrack.track.artist} plays={topTrack.plays} track={topTrack.track}
          onOpen={() => songs.onOpenEntity({ kind: "album", album: albumForTrack(topTrack.track), revealTrack: { trackId: topTrack.track.globalId } })} />}
        {topArtist && <Spotlight kicker="Top artist" name={topArtist.name} detail={formatTotalDuration(topArtist.seconds)} plays={topArtist.plays}
          track={topArtist.track} imageUrl={topArtist.imageUrl} round onOpen={() => songs.onOpenEntity(artistEntity(topArtist.track, topArtist.name))} />}
        <TopSongs tracks={stats.tracks} {...songs} />
        <TopList title="Top Artists" round rows={stats.artists.map(artist => ({ key: artist.name, track: artist.track, imageUrl: artist.imageUrl, name: artist.name, detail: formatTotalDuration(artist.seconds), plays: artist.plays,
          onOpen: () => songs.onOpenEntity(artistEntity(artist.track, artist.name)) }))} />
        <section className="statsPanel statsWide">
          <h2 className="uiSectionLabel">Top Albums</h2>
          {stats.albums.length === 0 ? <p className="statsEmpty uiMessage">Nothing yet.</p> : <ol className="statsAlbums">
            {stats.albums.map((album, index) => <li key={`${album.track.globalId}:album`}>
              <div className="statsAlbumArt">
                <TrackArtwork track={album.track} alt="" loading="lazy" />
                <span className="statsAlbumRank">{index + 1}</span>
              </div>
              <span className="statsAlbumName" data-tooltip={album.name} data-tooltip-overflow=""><button type="button" className="entityLink statsLink"
                onClick={() => songs.onOpenEntity({ kind: "album", album: albumForTrack(album.track) })}>{album.name}</button></span>
              <span className="statsTopDetail">{album.track.albumArtists[0]?.name ?? album.track.artist} · {plural(album.plays, "play")}</span>
            </li>)}
          </ol>}
        </section>
        <section className="statsPanel statsWide">
          <h2 className="uiSectionLabel">Genres</h2>
          {stats.genres.length === 0 ? <p className="statsEmpty uiMessage">No genre information for these plays.</p> : <ul className="statsGenres">
            {stats.genres.map(genre => <li key={genre.name}>
              <span className="statsGenreName">{genre.name}</span>
              <span className="statsGenreTrack"><span style={{ width: `${genre.share * 100}%` }} /></span>
              <span className="statsGenreShare">{Math.round(genre.share * 100)}%</span>
            </li>)}
          </ul>}
        </section>
      </div>
    </div>
  );
}
