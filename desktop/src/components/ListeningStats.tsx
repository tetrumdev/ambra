import { useMemo, useState } from "react";
import "./ListeningStats.css";
import type { ListeningEntry } from "../hooks/useListeningHistory";
import type { Track } from "../types/music";
import { trackArtistCredits } from "../utils/trackArtists";
import { formatTotalDuration } from "../utils/totalDuration";
import { Segmented } from "./settings/SettingsControls";
import { TrackArtwork } from "./TrackArtwork";

type Timeframe = "day" | "week" | "month" | "year" | "all";
const DAY_MS = 86_400_000;
const timeframes: { value: Timeframe; label: string; days?: number }[] = [
  { value: "day", label: "Today", days: 1 },
  { value: "week", label: "Week", days: 7 },
  { value: "month", label: "Month", days: 30 },
  { value: "year", label: "Year", days: 365 },
  { value: "all", label: "All Time" },
];
const TOP_COUNT = 8;
const GENRE_COUNT = 8;

type Tally = { name: string; plays: number; seconds: number };
type Stats = {
  plays: number;
  seconds: number;
  songCount: number;
  artistCount: number;
  tracks: { track: Track; plays: number }[];
  artists: Tally[];
  albums: (Tally & { track: Track })[];
  genres: Tally[];
  /** Plays per time slot, oldest first; empty when no play in range has a time. */
  activity: { label: string; plays: number }[];
};

function tally<T extends Tally>(map: Map<string, T>, key: string, make: () => T, plays: number, seconds: number) {
  const current = map.get(key) ?? make();
  current.plays += plays;
  current.seconds += seconds;
  map.set(key, current);
}

const byPlays = (left: Tally, right: Tally) => right.plays - left.plays || right.seconds - left.seconds;

/** Slots for the activity chart: hours of today, days of a week or month, months of a year or all time. */
function activitySlots(timeframe: Timeframe, now: number, times: number[]) {
  const date = new Date(now);
  if (timeframe === "day") {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() - 23).getTime();
    return Array.from({ length: 24 }, (_, index) => {
      const at = new Date(start + index * 3_600_000);
      return { start: at.getTime(), label: at.toLocaleTimeString(undefined, { hour: "numeric" }) };
    });
  }
  if (timeframe === "week" || timeframe === "month") {
    const days = timeframe === "week" ? 7 : 30;
    return Array.from({ length: days }, (_, index) => {
      const at = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1 - index));
      return { start: at.getTime(), label: at.toLocaleDateString(undefined, timeframe === "week" ? { weekday: "short" } : { month: "short", day: "numeric" }) };
    });
  }
  const first = timeframe === "year" ? now - 365 * DAY_MS : times.reduce((oldest, time) => Math.min(oldest, time), now);
  const firstMonth = new Date(first);
  const months = (date.getFullYear() - firstMonth.getFullYear()) * 12 + date.getMonth() - firstMonth.getMonth() + 1;
  return Array.from({ length: Math.max(1, months) }, (_, index) => {
    const at = new Date(firstMonth.getFullYear(), firstMonth.getMonth() + index);
    return { start: at.getTime(), label: at.toLocaleDateString(undefined, months > 12 ? { month: "short", year: "2-digit" } : { month: "short" }) };
  });
}

/**
 * When each of a song's plays happened. Plays from before times were kept (`playCount` beyond
 * `playedAt`) are spread evenly between the first play on record and the song's first timed
 * one, so every range that covers when they could have happened still counts them.
 */
function playTimes(entry: ListeningEntry, start: number) {
  // The last play's time was always kept, even before each play's was.
  const known = entry.playedAt?.length ? entry.playedAt : [entry.lastPlayedAt];
  const untimed = Math.max(0, (entry.playCount ?? 1) - known.length);
  const end = Math.max(start, known[0]);
  return [...Array.from({ length: untimed }, (_, index) => Math.round(start + (end - start) * (index + 1) / (untimed + 1))), ...known];
}

function listeningStats(entries: readonly ListeningEntry[], timeframe: Timeframe, now: number): Stats {
  const days = timeframes.find(option => option.value === timeframe)!.days;
  const since = days === undefined ? 0 : now - days * DAY_MS;
  const artists = new Map<string, Tally>();
  const albums = new Map<string, Tally & { track: Track }>();
  const genres = new Map<string, Tally>();
  const tracks: Stats["tracks"] = [];
  const times: number[] = [];
  let plays = 0;
  let seconds = 0;
  const start = entries.reduce((earliest, entry) => Math.min(earliest, entry.playedAt?.[0] ?? entry.lastPlayedAt), now);
  for (const entry of entries) {
    const inRange = playTimes(entry, start).filter(time => time >= since);
    times.push(...inRange);
    const count = inRange.length;
    if (count === 0) continue;
    const { track } = entry;
    const time = count * track.durationSeconds;
    plays += count;
    seconds += time;
    tracks.push({ track, plays: count });
    for (const artist of trackArtistCredits(track)) {
      tally(artists, artist.name.toLowerCase(), () => ({ name: artist.name, plays: 0, seconds: 0 }), count, time);
    }
    const albumArtist = track.albumArtists[0]?.name ?? track.artist;
    tally(albums, `${track.provider}:${track.albumId ?? `${albumArtist}:${track.album}`}`,
      () => ({ name: track.album, plays: 0, seconds: 0, track }), count, time);
    // A song in several genres splits its time between them, so the shares add up to the whole.
    for (const genre of track.genres) {
      tally(genres, genre.toLowerCase(), () => ({ name: genre, plays: 0, seconds: 0 }), count / track.genres.length, time / track.genres.length);
    }
  }
  let activity: Stats["activity"] = [];
  if (times.length > 0) {
    const slots = activitySlots(timeframe, now, times);
    const counts = slots.map(() => 0);
    for (const time of times) {
      let index = slots.length - 1;
      while (index > 0 && slots[index].start > time) index--;
      if (time >= slots[0].start) counts[index]++;
    }
    activity = slots.map((slot, index) => ({ label: slot.label, plays: counts[index] }));
  }
  return {
    plays,
    seconds,
    songCount: tracks.length,
    artistCount: artists.size,
    tracks: tracks.sort((left, right) => right.plays - left.plays).slice(0, TOP_COUNT),
    artists: [...artists.values()].sort(byPlays).slice(0, TOP_COUNT),
    albums: [...albums.values()].sort(byPlays).slice(0, TOP_COUNT),
    genres: [...genres.values()].sort((left, right) => right.seconds - left.seconds),
    activity,
  };
}

const plural = (count: number, unit: string) => `${count.toLocaleString()} ${unit}${count === 1 ? "" : "s"}`;

function TopList({ title, rows }: { title: string; rows: { key: string; track?: Track; name: string; detail?: string; plays: number }[] }) {
  const most = rows[0]?.plays ?? 1;
  return <section className="statsPanel">
    <h2 className="uiSectionLabel">{title}</h2>
    {rows.length === 0 ? <p className="statsEmpty uiMessage">Nothing yet.</p> : <ol className="statsTopList">
      {rows.map((row, index) => <li key={row.key}>
        <span className="statsRank">{index + 1}</span>
        {row.track && <TrackArtwork className="statsArtwork" track={row.track} alt="" loading="lazy" />}
        <span className="statsTopName">
          <span data-tooltip={row.name} data-tooltip-overflow="">{row.name}</span>
          {row.detail && <span className="statsTopDetail">{row.detail}</span>}
        </span>
        <span className="statsTopPlays">{plural(row.plays, "play")}</span>
        <span className="statsTopBar" aria-hidden="true" style={{ width: `${(row.plays / most) * 100}%` }} />
      </li>)}
    </ol>}
  </section>;
}

export function ListeningStats({ entries, registerScrollElement }: {
  entries: readonly ListeningEntry[];
  registerScrollElement: (element: HTMLDivElement | null) => void;
}) {
  const [timeframe, setTimeframe] = useState<Timeframe>("month");
  const stats = useMemo(() => listeningStats(entries, timeframe, Date.now()), [entries, timeframe]);
  const genreSeconds = stats.genres.reduce((total, genre) => total + genre.seconds, 0);
  const shownGenres = stats.genres.slice(0, GENRE_COUNT);
  const otherSeconds = stats.genres.slice(GENRE_COUNT).reduce((total, genre) => total + genre.seconds, 0);
  const genreRows = otherSeconds > 0 ? [...shownGenres, { name: "Other", plays: 0, seconds: otherSeconds }] : shownGenres;
  const busiest = Math.max(0, ...stats.activity.map(slot => slot.plays));

  return (
    <div className="libraryView smoothScroll listeningStats" ref={registerScrollElement}>
      <div className="libraryHeader">
        <h1 className="libraryTitle uiPageTitle">Listening Stats</h1>
      </div>
      <div className="statsBody">
        <Segmented label="Timeframe" value={timeframe} options={timeframes} onChange={setTimeframe} />
        <div className="statsTiles">
          <div className="statsTile"><span className="statsTileValue">{stats.plays.toLocaleString()}</span><span className="statsTileLabel">Songs played</span></div>
          <div className="statsTile"><span className="statsTileValue">{formatTotalDuration(stats.seconds)}</span><span className="statsTileLabel">Time listened</span></div>
          <div className="statsTile"><span className="statsTileValue">{stats.songCount.toLocaleString()}</span><span className="statsTileLabel">Different songs</span></div>
          <div className="statsTile"><span className="statsTileValue">{stats.artistCount.toLocaleString()}</span><span className="statsTileLabel">Artists</span></div>
        </div>
        {stats.activity.length > 1 && <section className="statsPanel statsWide">
          <h2 className="uiSectionLabel">Activity</h2>
          {busiest === 0 ? <p className="statsEmpty uiMessage">No plays in this period.</p> : <>
            <div className="statsActivity" role="img" aria-label={`Plays over time. Busiest interval: ${plural(busiest, "play")}.`}>
              {stats.activity.map((slot, index) => <div key={index} className="statsActivitySlot" data-tooltip={`${slot.label}: ${plural(slot.plays, "play")}`}>
                <span className="statsActivityBar" style={{ height: `${(slot.plays / busiest) * 100}%` }} />
              </div>)}
            </div>
            <div className="statsActivityAxis" aria-hidden="true">
              <span>{stats.activity[0].label}</span>
              <span>{stats.activity[stats.activity.length - 1].label}</span>
            </div>
          </>}
        </section>}
        <section className="statsPanel statsWide">
          <h2 className="uiSectionLabel">Genres</h2>
          {genreRows.length === 0 ? <p className="statsEmpty uiMessage">No genre information for these plays.</p> : <ul className="statsGenres">
            {genreRows.map(genre => {
              const share = genre.seconds / genreSeconds;
              return <li key={genre.name}>
                <span className="statsGenreName">{genre.name}</span>
                <span className="statsGenreTrack"><span style={{ width: `${share * 100}%` }} /></span>
                <span className="statsGenreShare">{Math.round(share * 100)}%</span>
              </li>;
            })}
          </ul>}
        </section>
        <TopList title="Top Songs" rows={stats.tracks.map(({ track, plays }) => ({ key: track.globalId, track, name: track.name, detail: track.artist, plays }))} />
        <TopList title="Top Artists" rows={stats.artists.map(artist => ({ key: artist.name, name: artist.name, detail: formatTotalDuration(artist.seconds), plays: artist.plays }))} />
        <TopList title="Top Albums" rows={stats.albums.map(album => ({ key: `${album.track.globalId}:album`, track: album.track, name: album.name, detail: album.track.albumArtists[0]?.name ?? album.track.artist, plays: album.plays }))} />
      </div>
    </div>
  );
}
