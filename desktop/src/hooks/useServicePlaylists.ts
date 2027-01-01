import { getServerConnection, subscribeServerConnection, serverBaseUrl } from "../api/serverConnection";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { serviceAuthStatus, type StreamingProvider } from "../api/server";
import { changeServicePlaylist, deleteServicePlaylist, servicePlaylistContents, servicePlaylists, setServicePlaylistCover, type ServicePlaylist } from "../api/playlists";
import type { Playlist, Track } from "../types/music";
import { musicProviderName } from "../utils/musicProviderName";
import { loadServicePlaylistCache, outdatedContents, saveServicePlaylistCache, TRACK_DETAILS_VERSION, type CachedPlaylistContents } from "../utils/servicePlaylistCache";
import { restoredOrder } from "../utils/playlists";
import { can, providerCan } from "../utils/providers";
import { isTrackAvailable, useProviders, useServerOnline, useServiceAvailability } from "./useServiceAvailability";

export type PlaylistServiceGroup = {
  provider: StreamingProvider;
  playlists: Playlist[];
  error: string | null;
};

const emptyTracks: readonly Track[] = [];
// A background fetch replaces one contents object at a time. Reuse all other ID lists.
const cachedIds = new WeakMap<CachedPlaylistContents, string[]>();
function trackIdsFor(result: CachedPlaylistContents) {
  let ids = cachedIds.get(result);
  if (!ids) {
    ids = [...new Set(result.tracks.map(track => track.globalId))];
    cachedIds.set(result, ids);
  }
  return ids;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const playlistId = (provider: StreamingProvider, id: string) => `service:${provider}:${id}`;
/** An open playlist cached longer than this is quietly checked for changes. */
const OPEN_REVALIDATE_MS = 5 * 60_000;

/**
 * How a playlist's cached contents are reused: "preload" refetches only when the service
 * lists a different name or track count, "open" also when the copy is old, "force" always.
 */
type LoadMode = "preload" | "open" | "force";

function needsFetch(cached: CachedPlaylistContents | undefined, playlist: Playlist, mode: LoadMode) {
  if (!cached || mode === "force" || outdatedContents(cached)) return true;
  if (cached.playlist.name !== playlist.name || cached.playlist.trackCount !== playlist.trackCount) return true;
  return mode === "open" && Date.now() - cached.fetchedAt > OPEN_REVALIDATE_MS;
}

function samePlaylistListing(previous: Playlist[], next: ServicePlaylist[]) {
  return previous.length === next.length && next.every(({ id, name, editable, trackCount, artwork }, index) => {
    const old = previous[index];
    return old.remoteId === id && old.name === name && old.editable === editable && old.trackCount === trackCount
      && (old.artwork ?? []).join("\n") === (artwork ?? []).join("\n");
  });
}

export function useServicePlaylists(
  selectedId: string | null,
  enabled: boolean,
  preloadHome = false,
  libraryStatsPlaylists?: Readonly<Partial<Record<StreamingProvider, boolean>>>,
  sidebarArtworkSources?: Readonly<Partial<Record<StreamingProvider, boolean>>>,
) {
  const connection = useSyncExternalStore(subscribeServerConnection, getServerConnection);
  const serverKey = connection?.baseUrl ?? serverBaseUrl;
  const cacheServer = useRef(serverKey);
  const connectedServices = useServiceAvailability();
  const online = useServerOnline();
  const known = useProviders();
  const playlistProviders = known.filter(provider => can(provider, "playlists")).map(({ id }) => id).join();
  const [groups, setGroups] = useState<PlaylistServiceGroup[]>([]);
  const [contents, setContents] = useState<Record<string, CachedPlaylistContents>>({});
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const currentGroups = useRef(groups);
  currentGroups.current = groups;
  const currentContents = useRef(contents);
  currentContents.current = contents;
  const selection = useRef(selectedId);
  selection.current = selectedId;
  const statsSources = useRef(libraryStatsPlaylists);
  statsSources.current = libraryStatsPlaylists;
  const requests = useRef(new Map<string, { controller: AbortController; promise: Promise<void> }>());
  const mutations = useRef(new Set<string>());
  const additions = useRef(new Map<string, Track[]>());
  /** Each playlist's last additions, done once they are all sent and the playlist is reloaded. */
  const sending = useRef(new Map<string, Promise<void>>());
  const [pending, setPending] = useState(new Map<string, Track[]>());
  const alive = useRef(true);
  const [hydrated, setHydrated] = useState(false);

  // A service that is signed out, turned off or gone keeps its playlists here; they only can't be loaded or changed.
  useEffect(() => {
    if (!connectedServices) return;
    for (const [id, request] of requests.current) {
      if (!connectedServices[id.split(":", 2)[1]]) request.controller.abort();
    }
  }, [connectedServices]);

  const load = useCallback((playlist: Playlist, mode: LoadMode = "open"): Promise<void> => {
    if (!enabled) return Promise.resolve();
    if (!playlist.provider || !playlist.remoteId) return Promise.resolve();
    if (!isTrackAvailable(`${playlist.provider}:`)) return Promise.resolve();
    const existing = requests.current.get(playlist.id);
    if (existing && mode !== "force") return existing.promise;
    const cached = currentContents.current[playlist.id];
    if (!needsFetch(cached, playlist, mode)) return Promise.resolve();
    existing?.controller.abort();
    const controller = new AbortController();
    // A cached copy stays on screen while it is revalidated, without a loading state.
    if (!cached) setLoading(current => new Set(current).add(playlist.id));
    const promise = servicePlaylistContents(playlist.provider, playlist.remoteId, AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]))
      .then(result => {
        if (!alive.current || controller.signal.aborted || !isTrackAvailable(`${playlist.provider}:`)) return;
        currentContents.current = { ...currentContents.current, [playlist.id]: { ...result, fetchedAt: Date.now(), detailsVersion: TRACK_DETAILS_VERSION } };
        setContents(currentContents.current);
        setErrors(current => { const next = { ...current }; delete next[playlist.id]; return next; });
      })
      .catch(reason => {
        if (!alive.current || controller.signal.aborted) return;
        // A failed check keeps showing the cached copy, and the next refresh tries again.
        if (currentContents.current[playlist.id]) {
          console.warn(`Could not refresh ${playlist.name}:`, reason);
          return;
        }
        setErrors(current => ({ ...current, [playlist.id]: message(reason) }));
      })
      .finally(() => {
        if (requests.current.get(playlist.id)?.controller !== controller) return;
        requests.current.delete(playlist.id);
        if (alive.current) setLoading(current => { if (!current.has(playlist.id)) return current; const next = new Set(current); next.delete(playlist.id); return next; });
      });
    requests.current.set(playlist.id, { controller, promise });
    return promise;
  }, [enabled, serverKey]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!enabled) return;
    try {
      const connected = await serviceAuthStatus();
      const signedIn = Object.keys(connected).filter(provider => connected[provider] && providerCan(provider, "playlists"));
      await Promise.all(signedIn.map(async provider => {
        try {
          const remote = await servicePlaylists(provider, signal);
          if (!alive.current || signal?.aborted || !isTrackAvailable(`${provider}:`)) return;
          const toPlaylist = (playlist: ServicePlaylist): Playlist => ({
            ...playlist, id: playlistId(provider, playlist.id), remoteId: playlist.id, provider, trackIds: [],
          });
          setGroups(current => {
            const old = current.find(group => group.provider === provider);
            const unchanged = old && samePlaylistListing(old.playlists, remote);
            if (unchanged && old.error === null) {
              // Stats also recheck unchanged listings after a failed fetch or a same-size edit.
              const needsStatsRefresh = statsSources.current?.[provider] && old.playlists.some(playlist =>
                playlist.trackCount !== 0 && needsFetch(currentContents.current[playlist.id], playlist, "open"));
              if (!needsStatsRefresh) return current;
            }
            const playlists = unchanged ? old.playlists : remote.map(toPlaylist);
            const next = [...current.filter(group => group.provider !== provider), { provider, playlists, error: null }];
            currentGroups.current = next;
            return next;
          });
          const selected = selection.current;
          const prefix = playlistId(provider, "");
          if (selected?.startsWith(prefix) && !mutations.current.has(selected)) {
            const active = remote.find(playlist => playlist.id === selected.slice(prefix.length));
            if (active) void load(toPlaylist(active));
          }
        } catch (reason) {
          if (!alive.current || signal?.aborted || !isTrackAvailable(`${provider}:`)) return;
          console.warn(`Could not refresh ${provider} playlists:`, reason);
          setGroups(current => {
            const old = current.find(group => group.provider === provider);
            const error = message(reason);
            // Only worth saying where it leaves nothing to show.
            if (old?.playlists.length || old?.error === error) return current;
            const next = [...current.filter(group => group.provider !== provider), { provider, playlists: [], error }];
            currentGroups.current = next;
            return next;
          });
        }
      }));
      if (!alive.current || signal?.aborted) return;
      setError(null);
    } catch (reason) {
      // Nobody asked for this check, and it runs again within a minute.
      if (alive.current && !signal?.aborted) console.warn("Could not refresh service playlists:", reason);
    }
    // Another service, or one that gained playlists, is asked at once.
  }, [load, enabled, playlistProviders]);

  // Cached playlists show at once; anything a refresh already fetched takes precedence.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void loadServicePlaylistCache().then(cache => {
      if (cancelled) return;
      if (cache) {
        const groups = [...currentGroups.current, ...cache.groups
          .filter(group => !currentGroups.current.some(current => current.provider === group.provider))
          .map(group => ({ ...group, error: null }))];
        currentGroups.current = groups;
        setGroups(groups);
        currentContents.current = { ...cache.contents, ...currentContents.current };
        setContents(currentContents.current);
      }
      setHydrated(true);
    });
    return () => { cancelled = true; };
  }, [enabled, serverKey]);

  useEffect(() => {
    if (!hydrated || cacheServer.current !== serverKey) return;
    saveServicePlaylistCache({ version: 1, groups: groups.map(({ provider, playlists }) => ({ provider, playlists })), contents });
  }, [hydrated, groups, contents, serverKey]);

  useEffect(() => {
    if (cacheServer.current === serverKey) return;
    cacheServer.current = serverKey;
    additions.current.clear();
    mutations.current.clear();
    setBusy(new Set());
    setPending(new Map());
    currentGroups.current = []; currentContents.current = {};
    setGroups([]); setContents({}); setHydrated(false); setError(null); setErrors({});
    for (const request of requests.current.values()) request.controller.abort();
    requests.current.clear();
  }, [serverKey]);

  useEffect(() => {
    if (!enabled) return;
    alive.current = true;
    let controller = new AbortController();
    const update = () => {
      if (document.hidden) return;
      controller.abort();
      controller = new AbortController();
      void refresh(controller.signal);
    };
    update();
    const interval = setInterval(update, 60_000);
    window.addEventListener("focus", update);
    window.addEventListener("online", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      alive.current = false;
      controller.abort();
      clearInterval(interval);
      window.removeEventListener("focus", update);
      window.removeEventListener("online", update);
      document.removeEventListener("visibilitychange", update);
      for (const request of requests.current.values()) request.controller.abort();
      requests.current.clear();
    };
  }, [refresh, enabled, serverKey]);

  useEffect(() => {
    const playlist = currentGroups.current.flatMap(group => group.playlists).find(playlist => playlist.id === selectedId);
    if (playlist) void load(playlist);
  }, [selectedId, load, hydrated]);

  // Contents cached before the server described tracks differently refetch quietly, so stale
  // details (like a publisher listed as an artist) don't outlive the change. The cached copy
  // stays on screen meanwhile.
  useEffect(() => {
    if (!enabled || !hydrated) return;
    const outdated = groups.flatMap(group => group.playlists).filter(playlist => outdatedContents(currentContents.current[playlist.id]));
    let cancelled = false;
    let next = 0;
    const workers = Array.from({ length: Math.min(2, outdated.length) }, async () => {
      while (!cancelled && next < outdated.length) {
        await load(outdated[next++], "preload");
      }
    });
    void Promise.all(workers);
    return () => { cancelled = true; };
  }, [enabled, hydrated, groups, load]);

  const statsPlaylists = useMemo(() => {
    if (!enabled || !libraryStatsPlaylists) return [];
    return groups.flatMap(group => libraryStatsPlaylists[group.provider]
      ? group.playlists.filter(playlist => playlist.trackCount !== 0)
      : []);
  }, [enabled, groups, libraryStatsPlaylists]);

  useEffect(() => {
    if (!enabled || (!preloadHome && !sidebarArtworkSources && statsPlaylists.length === 0)) return;
    const coverPlaylists = groups.flatMap(({ provider, playlists: items }) => {
      if (preloadHome) return items;
      return sidebarArtworkSources && sidebarArtworkSources[provider] !== false ? items.filter(playlist => !playlist.artwork?.length) : [];
    });
    const playlists = [...new Set([...statsPlaylists, ...coverPlaylists])].flatMap(playlist => {
      const mode: LoadMode = playlist.provider && libraryStatsPlaylists?.[playlist.provider] ? "open" : "preload";
      return playlist.trackCount !== 0 && needsFetch(currentContents.current[playlist.id], playlist, mode)
        ? [{ playlist, mode }]
        : [];
    });
    let cancelled = false;
    let next = 0;
    // The overview and cover grids need metadata even for playlists the user hasn't opened.
    const workers = Array.from({ length: Math.min(3, playlists.length) }, async () => {
      while (!cancelled && next < playlists.length) {
        const { playlist, mode } = playlists[next++];
        await load(playlist, mode);
      }
    });
    void Promise.all(workers);
    return () => { cancelled = true; };
  }, [enabled, preloadHome, groups, statsPlaylists, libraryStatsPlaylists, sidebarArtworkSources, load]);

  const statsTracks = useMemo(() => {
    if (statsPlaylists.length === 0) return emptyTracks;
    const byId = new Map<string, Track>();
    for (const playlist of statsPlaylists) {
      for (const track of contents[playlist.id]?.tracks ?? []) byId.set(track.globalId, track);
    }
    return [...byId.values()];
  }, [statsPlaylists, contents]);

  // In the services' order, and read-only while a service can't take changes.
  const shownGroups = useMemo(() => {
    const rank = new Map(known.map(({ id }, index) => [id, index]));
    const order = (group: PlaylistServiceGroup) => rank.get(group.provider) ?? known.length;
    return [...groups].sort((a, b) => order(a) - order(b)).map(group => {
      const changeable = isTrackAvailable(`${group.provider}:`, connectedServices) && providerCan(group.provider, "playlistEdit");
      return changeable || !group.playlists.some(playlist => playlist.editable) ? group
        : { ...group, playlists: group.playlists.map(playlist => ({ ...playlist, editable: false })) };
    });
  }, [groups, known, connectedServices, online]);

  // Keep speculative rows out of the persistent cache and provider revisions.
  const playlists = useMemo(() => shownGroups.flatMap(group => group.playlists).map(playlist => {
    const result = contents[playlist.id];
    const extra = pending.get(playlist.id);
    if (!result && !extra) return playlist;
    if (result && !extra) return { ...playlist, trackIds: trackIdsFor(result), trackCount: result.playlist.trackCount };
    const ids = new Set(result && trackIdsFor(result));
    const before = ids.size;
    for (const track of extra ?? []) ids.add(track.globalId);
    return { ...playlist, trackIds: [...ids], trackCount: (result?.playlist.trackCount ?? playlist.trackCount ?? 0) + ids.size - before };
  }), [shownGroups, contents, pending]);
  const catalog = useMemo(() => {
    const byId = new Map<string, Track>();
    for (const { tracks } of Object.values(contents)) {
      for (const track of tracks) byId.set(track.globalId, track);
    }
    return { byId, tracks: [...byId.values()] };
  }, [contents]);
  const tracks = useMemo(() => {
    const extra = new Map<string, Track>();
    for (const queue of pending.values()) {
      for (const track of queue) if (!catalog.byId.has(track.globalId)) extra.set(track.globalId, track);
    }
    return extra.size ? [...catalog.tracks, ...extra.values()] : catalog.tracks;
  }, [catalog, pending]);

  function addTracks(id: string, items: Track[]) {
    const playlist = playlists.find(item => item.id === id);
    if (!playlist?.provider || !playlist.remoteId || !playlist.editable) return false;
    const { provider, remoteId } = playlist;
    const existing = additions.current.get(id);
    if (!existing && mutations.current.has(id)) return false;
    const queue = existing ?? [];
    const known = new Set(playlist.trackIds);
    for (const track of queue) known.add(track.globalId);
    const start = queue.length;
    for (const track of items) {
      if (known.has(track.globalId)) continue;
      known.add(track.globalId);
      queue.push(track);
    }
    if (queue.length === start) return true;
    additions.current.set(id, queue);
    const publish = () => setPending(new Map([...additions.current].map(([key, rows]) => [key, rows.slice()])));
    publish();
    if (existing) return true;
    mutations.current.add(id);
    setBusy(new Set(mutations.current));
    setError(null);
    const active = () => additions.current.get(id) === queue && cacheServer.current === serverKey;
    // Serialize writes per playlist. A burst needs just one contents read after it drains.
    sending.current.set(id, (async () => {
      let index = 0;
      do {
        while (index < queue.length) {
          if ((getServerConnection()?.baseUrl ?? serverBaseUrl) !== serverKey) return;
          try {
            await changeServicePlaylist(provider, remoteId, { action: "add", track: queue[index] });
            if (!active()) return;
            index++;
          } catch (reason) {
            if (!active()) return;
            const [failed] = queue.splice(index, 1);
            publish();
            setError(`${musicProviderName(provider)}: Couldn't add ${failed.name} to ${playlist.name}. ${message(reason)}`);
          }
        }
        if (!alive.current || !active()) break;
        await load(playlist, "force");
      } while (active() && index < queue.length);
      if (!active()) return;
      additions.current.delete(id);
      mutations.current.delete(id);
      publish();
      setBusy(new Set(mutations.current));
    })());
    return true;
  }

  /** Takes songs just added back out, once they have arrived there. */
  async function undoAdd(id: string, trackIds: string[]) {
    await sending.current.get(id);
    const there = currentContents.current[id]?.tracks;
    if (!there?.some(track => trackIds.includes(track.globalId))) return false;
    return change(id, { action: "remove", trackIds });
  }

  /** Puts songs just removed back where they were in `before`. */
  async function restoreTracks(id: string, before: string[], removed: Track[]) {
    if (!addTracks(id, removed)) return false;
    await sending.current.get(id);
    const now = currentContents.current[id]?.tracks.map(track => track.globalId) ?? [];
    const order = restoredOrder(now.filter(trackId => !removed.some(track => track.globalId === trackId)), before, removed.map(track => track.globalId))
      .filter(trackId => now.includes(trackId));
    return removed.some(track => now.includes(track.globalId)) && change(id, { action: "reorder", trackIds: order });
  }

  async function change(id: string, request: { action: "remove" | "reorder"; trackIds: string[] }): Promise<boolean> {
    const playlist = playlists.find(item => item.id === id);
    if (!playlist?.provider || !playlist.remoteId || !playlist.editable || mutations.current.has(id)) return false;
    mutations.current.add(id);
    setBusy(new Set(mutations.current));
    setError(null);
    try {
      const result = currentContents.current[id];
      if (!result) throw new Error("Load the playlist before changing its songs.");
      const byId = new Map(result.tracks.map(track => [track.globalId, track]));
      const tracks = request.trackIds.flatMap(trackId => byId.get(trackId) ?? []);
      // An order from before other songs were added (an undo) keeps those, at the end.
      if (request.action === "reorder") tracks.push(...result.tracks.filter(track => !request.trackIds.includes(track.globalId)));
      if (request.action === "reorder") {
        // The new order shows at once; the reload after the change confirms it.
        currentContents.current = { ...currentContents.current, [id]: { ...result, tracks } };
        setContents(currentContents.current);
      }
      await changeServicePlaylist(playlist.provider, playlist.remoteId, { action: request.action, trackIds: tracks.map(track => track.providerTrackId), revision: result.revision });
      await load(playlist, "force");
      return true;
    } catch (reason) {
      setError(`${musicProviderName(playlist.provider)}: ${message(reason)}`);
      void load(playlist, "force");
      throw reason;
    } finally {
      mutations.current.delete(id);
      if (alive.current) setBusy(new Set(mutations.current));
    }
  }

  async function edit(id: string, name?: string): Promise<boolean> {
    const playlist = playlists.find(item => item.id === id);
    if (!playlist?.provider || !playlist.remoteId || !playlist.editable || mutations.current.has(id)) return false;
    mutations.current.add(id);
    setBusy(new Set(mutations.current));
    setError(null);
    try {
      if (name === undefined) await deleteServicePlaylist(playlist.provider, playlist.remoteId);
      else await changeServicePlaylist(playlist.provider, playlist.remoteId, { action: "rename", name });
      if (!alive.current) return true;
      setGroups(current => {
        const next = current.map(group => group.provider !== playlist.provider ? group : {
          ...group,
          playlists: name === undefined
            ? group.playlists.filter(item => item.id !== id)
            : group.playlists.map(item => item.id === id ? { ...item, name: name.trim() } : item),
        });
        currentGroups.current = next;
        return next;
      });
      if (name === undefined) {
        const { [id]: _, ...rest } = currentContents.current;
        currentContents.current = rest;
        setContents(rest);
      } else void load({ ...playlist, name: name.trim() }, "force");
      return true;
    } catch (reason) {
      setError(`${musicProviderName(playlist.provider)}: ${message(reason)}`);
      return false;
    } finally {
      mutations.current.delete(id);
      if (alive.current) setBusy(new Set(mutations.current));
    }
  }

  /** Changes a playlist's cover (`null` puts the service's own back); see setServicePlaylistCover. */
  async function setCover(id: string, image: Blob | null): Promise<boolean> {
    const playlist = playlists.find(item => item.id === id);
    if (!playlist?.provider || !playlist.remoteId || mutations.current.has(id)) return false;
    // A cover the service keeps is its owner's to change; AMBRA keeps its own for the other services' playlists.
    const kept = providerCan(playlist.provider, "playlistCover");
    if (kept && !playlist.editable) return false;
    mutations.current.add(id);
    setBusy(new Set(mutations.current));
    setError(null);
    try {
      await setServicePlaylistCover(playlist.provider, playlist.remoteId, image);
      if (!alive.current) return true;
      // Shown at once: a service takes a moment to make its own copy of a new cover.
      if (image) {
        const shown = [URL.createObjectURL(image)];
        setGroups(current => {
          const next = current.map(group => group.provider !== playlist.provider ? group : {
            ...group,
            playlists: group.playlists.map(item => item.id === id ? { ...item, artwork: shown } : item),
          });
          currentGroups.current = next;
          return next;
        });
      }
      if (kept) setTimeout(() => { if (alive.current) void refresh(); }, 10_000);
      else void refresh();
      return true;
    } catch (reason) {
      setError(`${musicProviderName(playlist.provider)}: ${message(reason)}`);
      return false;
    } finally {
      mutations.current.delete(id);
      if (alive.current) setBusy(new Set(mutations.current));
    }
  }

  return { setCover, restoreTracks, groups: shownGroups, playlists, tracks, statsTracks, contents, loading, busy, errors, error, refresh, load, rename: (id: string, name: string) => edit(id, name), deletePlaylist: (id: string) => edit(id), addTracks, addTrack: (id: string, track: Track) => addTracks(id, [track]), undoAdd, removeTracks: (id: string, trackIds: string[]) => change(id, { action: "remove", trackIds }), reorderTracks: (id: string, trackIds: string[]) => change(id, { action: "reorder", trackIds }) };
}
