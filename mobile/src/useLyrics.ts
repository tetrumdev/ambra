import { useEffect, useState } from "react";
import { needsLyricsRetry, type LyricsSource, type TrackLyrics } from "../../desktop/src/utils/lyricsWire";
import { lyricOffset, serverAddress, trackLyrics, type Track } from "./client";
import { lyricsKey } from "./lyricsModel";

const cache = new Map<string, { lyrics: TrackLyrics; expires: number }>();
/** Requests under way, shared: opening lyrics joins the one a song change already started. */
const loading = new Map<string, Promise<TrackLyrics>>();
type Result = { key: string; attempt: number; lyrics?: TrackLyrics; error?: string };

const keyOf = (track: Track, source?: LyricsSource) => `${serverAddress()}:${source ?? ""}:${lyricsKey(track)}`;

function cachedLyrics(key: string) {
  const entry = cache.get(key);
  return entry && entry.expires > Date.now() ? entry.lyrics : undefined;
}

function load(track: Track, key: string, source?: LyricsSource): Promise<TrackLyrics> {
  const pending = loading.get(key);
  if (pending) return pending;
  // Not cancelled when a screen closes: another may be waiting on it, and the answer is kept.
  const request = trackLyrics(track, new AbortController().signal, source).then(lyrics => {
    if (!needsLyricsRetry(lyrics)) {
      cache.delete(key);
      cache.set(key, { lyrics, expires: Date.now() + 30 * 60_000 });
      if (cache.size > 12) cache.delete(cache.keys().next().value!);
    }
    return lyrics;
  }).finally(() => loading.delete(key));
  loading.set(key, request);
  return request;
}

const VOCAL_POLL_MS = 5_000;

/** Loads lyrics ahead of being shown: the playing song's and the next one's. */
export function prefetchLyrics(track: Track | null | undefined) {
  if (!track) return;
  const key = keyOf(track);
  if (!cachedLyrics(key)) void load(track, key).catch(() => {});
}

/** `source` is the provider chosen for this song in the lyric menu; none picks automatically. */
export function useLyrics(track: Track | null, active: boolean, source?: LyricsSource) {
  const key = track ? keyOf(track, source) : "";
  const [result, setResult] = useState<Result>({ key: "", attempt: 0 });
  const [retry, setRetry] = useState({ key: "", attempt: 0 });
  const attempt = retry.key === key ? retry.attempt : 0;
  useEffect(() => {
    if (!track || !active || cachedLyrics(key)) return;
    let disposed = false;
    void load(track, key, source).then(lyrics => {
      if (!disposed) setResult({ key, attempt, lyrics });
    }).catch(error => {
      if (!disposed) setResult({ key, attempt, error: error instanceof Error ? error.message : "Couldn't load lyrics." });
    });
    return () => { disposed = true; };
    // The key includes every piece of lookup metadata; position reports do not restart a request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active, attempt]);
  const cached = cachedLyrics(key);
  const current = result.key === key && result.attempt === attempt ? result : undefined;
  // Once up, a song's lyrics stay up: the cache letting them go mid-song mustn't bring back "Finding lyrics…".
  const found = cached ?? current?.lyrics;
  const [held, setHeld] = useState<{ key: string; lyrics?: TrackLyrics }>({ key: "" });
  if (found && held.lyrics !== found) setHeld({ key, lyrics: found });
  const lyrics = found ?? (held.key === key ? held.lyrics : undefined);
  // While the server measures the song's vocals, check back, then load the lyrics again so their
  // timing comes from the vocals, as desktop does (lyricsCache.ts).
  const measuring = active && lyrics?.vocalTiming === "pending";
  useEffect(() => {
    if (!measuring || !track) return;
    let timer: ReturnType<typeof setTimeout>;
    const abort = new AbortController();
    const check = () => { timer = setTimeout(() => void lyricOffset(track, [], abort.signal).then(async state => {
      if (abort.signal.aborted) return;
      if (state === "pending") return check();
      if (state === null) return;
      // The ones showing stay until these take their place.
      const timed = await load(track, key, source);
      if (abort.signal.aborted) return;
      setResult({ key, attempt, lyrics: timed });
      if (timed.vocalTiming === "pending") check();
    }).catch(() => { if (!abort.signal.aborted) check(); }), VOCAL_POLL_MS); };
    check();
    return () => { abort.abort(); clearTimeout(timer); };
    // The key names the track; a new object for the same song doesn't restart the wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measuring, key]);
  return { key, lyrics, error: current?.error, loading: active && !lyrics && !current,
    retry: () => { cache.delete(key); setHeld({ key: "" }); setRetry(value => ({ key, attempt: value.key === key ? value.attempt + 1 : 1 })); } };
}
