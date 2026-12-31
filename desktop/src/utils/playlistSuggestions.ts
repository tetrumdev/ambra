import type { Track } from "../types/music";
import { serverCacheKey } from "../api/serverConnection";
import { normalizeCachedTracks } from "./libraryCache";
import { getPersistentItem, removePersistentItem, setPersistentItem } from "./persistentStorage";

/** Songs shown at a time. */
export const SUGGESTIONS_SHOWN = 5;
/** With fewer than this standing by, the next page is asked for: two refreshes always show at once. */
const STANDBY_LOW = 2 * SUGGESTIONS_SHOWN;
/** Enough songs to tell a playlist's taste; a longer one sends an even spread of itself. */
const SEED_SONGS = 300;
/** Pages in a row with nothing new before the server isn't asked for more. */
const EMPTY_PAGES = 2;

export type SuggestionPage<T> = { songs: T[]; more: boolean };
/** What is kept between sessions. */
type SavedSuggestions = { shown: Track[]; standby: Track[]; page: number; more: boolean };
export type SuggestionsView = {
  shown: Track[];
  /** New songs are on their way to the places shown. */
  loading: boolean;
  error: boolean;
};

const keysOf = (track: Track) => [track.globalId, `${track.name}\n${track.artist}`.toLowerCase()];

/** What the server needs of the playlist's songs to suggest others. */
export function suggestionSeeds(songs: Track[]) {
  const step = Math.max(1, Math.ceil(songs.length / SEED_SONGS));
  return songs.filter((_, index) => index % step === 0)
    .map(({ globalId, provider, name, artist, artists, isrc, genres }) => ({ globalId, provider, name, artist, artists, isrc, genres }));
}

/**
 * New songs that suit a playlist (server: `discover.rs`): a few shown, and more standing by behind
 * them, so a refresh or a song added to the playlist fills its place at once.
 */
export class PlaylistSuggestions {
  private view: SuggestionsView = { shown: [], loading: false, error: false };
  private listeners = new Set<() => void>();
  private standby: Track[] = [];
  private playlist: Track[] = [];
  private inPlaylist = new Set<string>();
  private seen = new Set<string>();
  private page = 0;
  private more = true;
  private filling = false;
  /** A refresh is waiting for enough songs to stand by. */
  private turning = false;

  constructor(private load: (songs: Track[], page: number) => Promise<SuggestionPage<Track>>, saved?: SavedSuggestions | null) {
    if (!saved) return;
    this.view = { ...this.view, shown: saved.shown };
    this.standby = saved.standby;
    this.page = saved.page;
    this.more = saved.more;
    this.seen = new Set([...saved.shown, ...saved.standby].flatMap(keysOf));
  }

  saved = (): SavedSuggestions => ({ shown: this.view.shown, standby: this.standby, page: this.page, more: this.more });

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.view;

  /** The playlist as it is now: a suggestion that joined it makes way for the next one. */
  update(playlist: Track[]) {
    if (playlist === this.playlist) return;
    this.playlist = playlist;
    this.inPlaylist = new Set(playlist.flatMap(keysOf));
    this.standby = this.standby.filter(track => !this.added(track));
    if (this.view.shown.some(track => this.added(track))) this.replace(track => this.added(track));
  }

  /** Asks for the first songs, once the listener is near them. */
  start() {
    if (!this.view.shown.length && !this.view.error) void this.fill();
  }

  /** A song was added under another copy's name: it makes way too. */
  take(id: string) { this.replace(track => track.globalId === id); }

  refresh() {
    // Every one has been shown: around again.
    if (!this.more && !this.standby.length) {
      this.page = 0;
      this.more = true;
      this.seen = new Set(this.view.shown.flatMap(keysOf));
    }
    this.turning = true;
    this.show();
    void this.fill();
  }

  private added(track: Track) { return keysOf(track).some(key => this.inPlaylist.has(key)); }

  private replace(gone: (track: Track) => boolean) {
    this.publish({ shown: this.view.shown.flatMap(track => gone(track) ? this.standby.splice(0, 1) : [track]) });
    void this.fill();
  }

  private publish(change: Partial<SuggestionsView>) {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Puts songs standing by into the places shown: all of them for a refresh, otherwise the free ones. */
  private show() {
    let { shown } = this.view;
    if (!this.turning) shown = [...shown, ...this.standby.splice(0, SUGGESTIONS_SHOWN - shown.length)];
    else if (this.standby.length >= SUGGESTIONS_SHOWN || !this.more) {
      this.turning = false;
      if (this.standby.length) shown = this.standby.splice(0, SUGGESTIONS_SHOWN);
    }
    this.publish({ shown, loading: this.more && (this.turning || shown.length < SUGGESTIONS_SHOWN) });
  }

  private async fill() {
    if (this.filling) return;
    this.filling = true;
    this.publish({ error: false });
    let empty = 0;
    try {
      while (this.more && this.standby.length < STANDBY_LOW) {
        this.show();
        const { songs, more } = await this.load(this.playlist, this.page);
        this.page += 1;
        const fresh = songs.filter(track => !this.added(track) && !keysOf(track).some(key => this.seen.has(key)));
        for (const track of fresh) for (const key of keysOf(track)) this.seen.add(key);
        this.standby.push(...fresh);
        empty = fresh.length ? 0 : empty + 1;
        this.more = more && empty < EMPTY_PAGES;
        this.show();
      }
    } catch {
      // What was standing by still shows; the next refresh asks again.
      const shown = this.turning && this.standby.length ? this.standby.splice(0, SUGGESTIONS_SHOWN) : this.view.shown;
      this.turning = false;
      this.publish({ shown, loading: false, error: true });
    } finally {
      this.filling = false;
    }
  }
}

const STORAGE_KEY = "ambra.playlist-suggestions.v1";
/** Playlists whose suggestions are kept between sessions, at some 30 KB each. */
const SAVED_PLAYLISTS = 40;

function restore(storageKey: string): SavedSuggestions | null {
  try {
    const value = JSON.parse(getPersistentItem(storageKey) ?? "null");
    const shown = normalizeCachedTracks(value?.shown);
    return shown.length
      ? { shown, standby: normalizeCachedTracks(value.standby), page: Number(value.page) || 0, more: value.more !== false }
      : null;
  } catch {
    return null;
  }
}

function save(storageKey: string, suggestions: PlaylistSuggestions) {
  const { shown, loading } = suggestions.snapshot();
  if (loading || !shown.length) return;
  try {
    if (localStorage.getItem(storageKey) === null) {
      // shortcut: drops any other playlist's, not the oldest; keep an order if 40 proves too few.
      const others = Object.keys(localStorage).filter(key => key.startsWith(STORAGE_KEY));
      for (const key of others.slice(SAVED_PLAYLISTS - 1)) removePersistentItem(key);
    }
    setPersistentItem(storageKey, JSON.stringify(suggestions.saved()));
  } catch {
    // Without room to save, they are found again next session.
  }
}

const kept = new Map<string, PlaylistSuggestions>();
/** The playlist's suggestions, kept between sessions so going back to it finds them as they were. */
export function suggestionsFor(key: string, load: (songs: Track[], page: number) => Promise<SuggestionPage<Track>>) {
  const storageKey = serverCacheKey(`${STORAGE_KEY}.${key}`);
  let suggestions = kept.get(storageKey);
  if (!suggestions) {
    const created = suggestions = new PlaylistSuggestions(load, restore(storageKey));
    created.subscribe(() => save(storageKey, created));
    kept.set(storageKey, created);
    if (kept.size > 20) kept.delete(kept.keys().next().value!);
  }
  return suggestions;
}
