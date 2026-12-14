import type { Track } from "../types/music";
import { trackArtistCredits } from "./trackArtists";

/**
 * One song's place in listening history, as both apps read it from the server's shared state.
 * `playCount` started being kept after listening history did; older entries count one play.
 * `playedAt` (oldest first) came later still, so it can hold fewer plays than `playCount`.
 */
export type ListeningEntry = { track: Track; lastPlayedAt: number; playCount?: number; playedAt?: number[] };

export type Timeframe = "day" | "week" | "month" | "year" | "all";
const DAY_MS = 86_400_000;
/** `period` and `before` finish "Time listened …" and "… vs. …". */
export const timeframes: { value: Timeframe; label: string; days?: number; period: string; before?: string }[] = [
  { value: "day", label: "Today", days: 1, period: "in the last 24 hours", before: "the day before" },
  { value: "week", label: "Week", days: 7, period: "in the last 7 days", before: "the week before" },
  { value: "month", label: "Month", days: 30, period: "in the last 30 days", before: "the 30 days before" },
  { value: "year", label: "Year", days: 365, period: "in the last year", before: "the year before" },
  { value: "all", label: "All Time", period: "in total" },
];
const TOP_COUNT = 8;
const GENRE_COUNT = 8;

export type Tally = { name: string; plays: number; seconds: number };
export type ListeningStats = {
  plays: number;
  seconds: number;
  /** Time listened in the period just before this one, or null for all time. */
  previousSeconds: number | null;
  songCount: number;
  artistCount: number;
  tracks: { track: Track; plays: number }[];
  /** An artist's picture when a credit has one, and their most played song, for its artwork. */
  artists: (Tally & { imageUrl: string | null; track: Track })[];
  albums: (Tally & { track: Track })[];
  /** By share of time, the ones past the first few folded into "Other". */
  genres: (Tally & { share: number })[];
  /** Plays per time slot, oldest first; empty when no play in range has a time. */
  activity: { label: string; plays: number }[];
};

function tally<T extends Tally>(map: Map<string, T>, key: string, make: () => T, plays: number, seconds: number) {
  const current = map.get(key) ?? make();
  current.plays += plays;
  current.seconds += seconds;
  map.set(key, current);
  return current;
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

export function listeningStats(entries: readonly ListeningEntry[], timeframe: Timeframe, now: number): ListeningStats {
  const days = timeframes.find(option => option.value === timeframe)!.days;
  const since = days === undefined ? 0 : now - days * DAY_MS;
  const before = days === undefined ? null : since - days * DAY_MS;
  const artists = new Map<string, ListeningStats["artists"][number] & { trackPlays: number }>();
  const albums = new Map<string, Tally & { track: Track }>();
  const genres = new Map<string, Tally>();
  const tracks: ListeningStats["tracks"] = [];
  const times: number[] = [];
  let plays = 0;
  let seconds = 0;
  let previousSeconds = 0;
  const start = entries.reduce((earliest, entry) => Math.min(earliest, entry.playedAt?.[0] ?? entry.lastPlayedAt), now);
  for (const entry of entries) {
    const all = playTimes(entry, start);
    const { track } = entry;
    if (before !== null) previousSeconds += all.filter(time => time >= before && time < since).length * track.durationSeconds;
    const inRange = all.filter(time => time >= since);
    times.push(...inRange);
    const count = inRange.length;
    if (count === 0) continue;
    const time = count * track.durationSeconds;
    plays += count;
    seconds += time;
    tracks.push({ track, plays: count });
    for (const artist of trackArtistCredits(track)) {
      const row = tally(artists, artist.name.toLowerCase(),
        () => ({ name: artist.name, plays: 0, seconds: 0, imageUrl: null, track, trackPlays: 0 }), count, time);
      row.imageUrl ??= artist.imageUrl ?? null;
      if (count > row.trackPlays) { row.track = track; row.trackPlays = count; }
    }
    const albumArtist = track.albumArtists[0]?.name ?? track.artist;
    tally(albums, `${track.provider}:${track.albumId ?? `${albumArtist}:${track.album}`}`,
      () => ({ name: track.album, plays: 0, seconds: 0, track }), count, time);
    // A song in several genres splits its time between them, so the shares add up to the whole.
    for (const genre of track.genres) {
      tally(genres, genre.toLowerCase(), () => ({ name: genre, plays: 0, seconds: 0 }), count / track.genres.length, time / track.genres.length);
    }
  }
  let activity: ListeningStats["activity"] = [];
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
  const sortedGenres = [...genres.values()].sort((left, right) => right.seconds - left.seconds);
  const genreSeconds = sortedGenres.reduce((total, genre) => total + genre.seconds, 0);
  const otherSeconds = sortedGenres.slice(GENRE_COUNT).reduce((total, genre) => total + genre.seconds, 0);
  const genreRows = [...sortedGenres.slice(0, GENRE_COUNT), ...otherSeconds > 0 ? [{ name: "Other", plays: 0, seconds: otherSeconds }] : []];
  return {
    plays,
    seconds,
    previousSeconds: before === null ? null : previousSeconds,
    songCount: tracks.length,
    artistCount: artists.size,
    tracks: tracks.sort((left, right) => right.plays - left.plays).slice(0, TOP_COUNT),
    artists: [...artists.values()].sort(byPlays).slice(0, TOP_COUNT).map(({ trackPlays: _, ...artist }) => artist),
    albums: [...albums.values()].sort(byPlays).slice(0, TOP_COUNT),
    genres: genreRows.map(genre => ({ ...genre, share: genre.seconds / genreSeconds })),
    activity,
  };
}

/** How this period's listening compares with the one before, as "+12%", or null when there's nothing to compare. */
export function listeningChange(stats: Pick<ListeningStats, "seconds" | "previousSeconds">) {
  if (!stats.previousSeconds) return null;
  const change = Math.round((stats.seconds / stats.previousSeconds - 1) * 100);
  return { change, label: `${change > 0 ? "+" : change < 0 ? "−" : "±"}${Math.abs(change)}%` };
}

/** The big figure: hours once there are some, else minutes. */
export function listenedFigure(seconds: number) {
  const hours = seconds / 3600;
  if (hours >= 1) return { value: hours >= 100 ? Math.round(hours).toLocaleString() : (Math.round(hours * 10) / 10).toLocaleString(), unit: hours === 1 ? "hour" : "hours" };
  const minutes = Math.round(seconds / 60);
  return { value: minutes.toLocaleString(), unit: minutes === 1 ? "minute" : "minutes" };
}

export const plural = (count: number, unit: string) => `${count.toLocaleString()} ${unit}${count === 1 ? "" : "s"}`;
