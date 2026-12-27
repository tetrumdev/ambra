import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Keyboard, StyleSheet, Text, View } from "react-native";
import type { AlbumInfo, CatalogAlbum } from "../../desktop/src/api/server";
import type { Track } from "../../desktop/src/types/music";
import { trackRanges } from "../../desktop/src/utils/trackCredits";
import { musicProviderName } from "../../desktop/src/utils/musicProviderName";
import { nativeNetworkAvailable } from "../modules/ambra-network/src";
import { clientId } from "./client";
import { downloadClients, downloadQualities, isDownloadable, rememberCollection, requestDownloads, useDownloads, type DownloadClient, type DownloadedCollection, type DownloadQuality } from "./downloads";
import { Icon } from "./Icons";
import { addToPlaylist, addToServicePlaylist, createPlaylist, trackCredits, useLibrary, type CreditGroup } from "./library";
import { reason, showToast } from "./navigation";
import { Sheet, SheetScrollView } from "./Sheet";
import { colors, fonts, haptic, radius, space, textSize } from "./theme";
import { Button, Field } from "./DesignControls";
import { Touchable } from "./Touchable";
import { TYPING_CONTROLS } from "./shell/keyboard";

type DownloadRequest = { tracks: Track[]; title: string; collection?: Omit<DownloadedCollection, "title" | "trackIds"> };
let downloadRequest: DownloadRequest | null = null;
const downloadListeners = new Set<() => void>();
const setDownloadRequest = (next: DownloadRequest | null) => { downloadRequest = next; for (const listener of downloadListeners) listener(); };

/**
 * Opens the download menu for these songs, as every desktop Download action does. A playlist,
 * album or mix names itself, so on this phone its downloads list as one.
 */
export function openDownloadSheet(tracks: Track[], title: string, collection?: DownloadRequest["collection"]) {
  const unique = new Map(tracks.filter(track => isDownloadable(track.globalId)).map(track => [track.globalId, track]));
  setDownloadRequest({ tracks: [...unique.values()], title, collection });
}

const songs = (count: number) => `${count} ${count === 1 ? "song" : "songs"}`;

type Credits = { source: string | null; credits: CreditGroup[] };
type CreditsRequest = { title: string; detail: string; load: (signal: AbortSignal) => Promise<Credits> };
type Picker = { kind: "playlist"; tracks: Track[] } | ({ kind: "credits" } & CreditsRequest);
let picker: (Picker & { id: number }) | null = null;
const setPicker = (next: Picker | null) => { picker = next && { ...next, id: Date.now() }; for (const listener of downloadListeners) listener(); };
/** Desktop's Add to Playlist submenu, as a sheet over everything. */
export const openPlaylistPicker = (tracks: Track[]) => setPicker({ kind: "playlist", tracks });
export const openCredits = (track: Track) => setPicker({ kind: "credits", title: "Credits", detail: `${track.name} · ${track.artist}`, load: signal => trackCredits(track, signal) });
/** Everyone credited across the album, with the tracks they worked on, as desktop's album Credits. */
export const openAlbumCredits = (album: CatalogAlbum, info: AlbumInfo) => setPicker({ kind: "credits", title: "Album Credits", detail: `${album.title} · ${album.artist}`, load: async () => ({
  source: info.source,
  credits: info.credits.map(group => ({ role: group.role, names: group.contributors.map(contributor => contributor.tracks.length
    ? `${contributor.name} (${contributor.tracks.length === 1 ? "Track" : "Tracks"} ${trackRanges(contributor.tracks)})` : contributor.name) })),
}) });
type PromptRequest = Omit<Parameters<typeof PromptSheet>[0], "onClose">;
let prompt: (PromptRequest & { id: number }) | null = null;
const setPrompt = (next: PromptRequest | null) => { prompt = next && { ...next, id: Date.now() }; for (const listener of downloadListeners) listener(); };
/** A rename, new-playlist or delete prompt, over the player and tab bar like the other sheets. */
export const openPrompt = (request: PromptRequest) => setPrompt(request);
const subscribeSheets = (listener: () => void) => { downloadListeners.add(listener); return () => { downloadListeners.delete(listener); }; };

/** Sheets any menu can open: Download (`desktop/src/components/DownloadDialog.tsx`), Add to Playlist, Credits, prompts. */
export const SheetHosts = memo(function SheetHosts() {
  const request = useSyncExternalStore(subscribeSheets, () => downloadRequest);
  const open = useSyncExternalStore(subscribeSheets, () => picker);
  const asked = useSyncExternalStore(subscribeSheets, () => prompt);
  return <>
    {request && <DownloadSheet key={request.title + request.tracks.length} request={request} onClose={() => setDownloadRequest(null)} />}
    {open?.kind === "playlist" && <PlaylistPicker key={open.id} tracks={open.tracks} onClose={() => { if (picker === open) setPicker(null); }} />}
    {open?.kind === "credits" && <CreditsSheet key={open.id} request={open} onClose={() => setPicker(null)} />}
    {asked && <PromptSheet key={asked.id} {...asked} onClose={() => { if (prompt === asked) setPrompt(null); }} />}
  </>;
});

function DownloadSheet({ request, onClose }: { request: DownloadRequest; onClose: () => void }) {
  const { jobs } = useDownloads();
  const [step, setStep] = useState<"target" | "clients" | "started">("target");
  const [quality, setQuality] = useState<DownloadQuality>("max");
  const [clients, setClients] = useState<DownloadClient[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [self, setSelf] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<number[]>([]);
  useEffect(() => { void clientId().then(setSelf); }, []);
  useEffect(() => {
    if (step !== "clients") return;
    const abort = new AbortController();
    const refresh = () => void downloadClients(abort.signal).then(list => {
      setClients(list);
      setChosen(current => new Set([...current].filter(id => list.some(client => client.id === id))));
    }).catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't find open apps.")); });
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [step]);

  const start = async (target: Parameters<typeof requestDownloads>[2], close?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await requestDownloads(request.tracks, quality, target);
      if (request.collection && self && target.kind === "clients" && target.clientIds.includes(self)) {
        void rememberCollection({ ...request.collection, title: request.title, trackIds: request.tracks.map(track => track.globalId) });
      }
      haptic.success();
      // To this phone alone: the island at the top follows it, as in Qobuz.
      if (close) { close(); return; }
      setStarted(created.map(job => job.id));
      setStep("started");
    } catch (failure) {
      haptic.error();
      setError(reason(failure, "Couldn't start the download."));
    } finally { setBusy(false); }
  };
  const progress = jobs.filter(job => started.includes(job.id));
  return (
    <Sheet label={`Download ${request.title}`} onClose={onClose} grip={<View style={styles.heading}>
      <Text style={styles.title} numberOfLines={2}>Download {request.title}</Text>
      <Text style={styles.detail}>{songs(request.tracks.length)}</Text>
    </View>}>
      {close => <SheetScrollView scrollsToTop={false} style={styles.body} contentContainerStyle={styles.bodyContent}>
        {request.tracks.length === 0 ? <Text style={styles.error}>None of these songs can be downloaded. Only songs from a streaming service can.</Text>
          : step === "started" ? <>
            {progress.length === 0 && <Text style={styles.detail}>Download started.</Text>}
            {progress.map(job => <View key={job.id} style={styles.job}>
              <Text style={styles.label}>{job.target === "server" ? "Server" : job.targetName}</Text>
              <Text style={styles.detail}>{job.finished ? job.failed ? `${job.done} downloaded, ${job.failed} failed` : "Done" : `${job.done + job.failed} of ${job.total}`}</Text>
              {job.error && <Text style={styles.error}>{job.error}</Text>}
            </View>)}
            <Button title="Done" variant="primary" onPress={close} style={styles.primary} />
          </> : <>
            <Text style={styles.section}>Quality</Text>
            {downloadQualities.map(option => <Touchable key={option.id} accessibilityRole="radio" accessibilityState={{ checked: quality === option.id }} highlight haptic="select" onPress={() => setQuality(option.id)} style={styles.option}>
              <Text style={[styles.label, quality === option.id && styles.selected]}>{option.label}</Text>
              {quality === option.id && <Icon name="check" size={14} />}
            </Touchable>)}
            {step === "target" ? <>
              <Text style={styles.section}>Download to</Text>
              {nativeNetworkAvailable && self && <Touchable accessibilityRole="button" highlight disabled={busy} onPress={() => void start({ kind: "clients", clientIds: [self] }, close)} style={styles.option}>
                <Icon name="download" size={18} /><Text style={styles.label}>This Phone</Text>
              </Touchable>}
              <Touchable accessibilityRole="button" highlight disabled={busy} onPress={() => void start({ kind: "server" })} style={styles.option}>
                <Icon name="download" size={18} /><Text style={styles.label}>Server</Text>
              </Touchable>
              <Touchable accessibilityRole="button" highlight disabled={busy} onPress={() => { setError(null); setStep("clients"); }} style={styles.option}>
                <Icon name="download" size={18} /><Text style={styles.label}>Other Devices</Text>
              </Touchable>
            </> : <>
              <Touchable accessibilityRole="button" haptic="tap" onPress={() => setStep("target")} style={styles.backRow}><Icon name="back" size={14} color={colors.secondary} /><Text style={styles.detail}>Back</Text></Touchable>
              <Text style={styles.section}>Download to</Text>
              {clients === null && <ActivityIndicator color={colors.muted} style={styles.loading} />}
              {clients?.length === 0 && <Text style={styles.detail}>No apps are open on this server.</Text>}
              {clients?.map(client => <Touchable key={client.id} accessibilityRole="checkbox" accessibilityState={{ checked: chosen.has(client.id) }} highlight haptic="select"
                onPress={() => setChosen(current => { const next = new Set(current); if (next.has(client.id)) next.delete(client.id); else next.add(client.id); return next; })} style={styles.option}>
                <View style={[styles.box, chosen.has(client.id) && styles.boxChecked]}>{chosen.has(client.id) && <Icon name="check" size={12} color={colors.base} />}</View>
                <Text style={styles.label}>{client.name}{client.id === self ? " (this phone)" : ""}</Text>
              </Touchable>)}
              <Button title={busy ? "Starting…" : "Download"} variant="primary" disabled={busy || chosen.size === 0} haptic="firm" onPress={() => void start({ kind: "clients", clientIds: [...chosen] })} style={styles.primary} />
            </>}
          </>}
        {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      </SheetScrollView>}
    </Sheet>
  );
}

/** Desktop's Add to Playlist submenu: AMBRA playlists, editable service playlists, or a new one. */
export function PlaylistPicker({ tracks, onClose }: { tracks: Track[]; onClose: () => void }) {
  const library = useLibrary();
  const [name, setName] = useState("");
  /** Naming a new playlist: its field leaves the sheet for just above the keyboard. */
  const [naming, setNaming] = useState(false);
  // Shown as done at once; the save follows, and only a failure says anything more.
  const add = (close: () => void, work: () => Promise<unknown>, playlist: string) => {
    Keyboard.dismiss();
    haptic.success();
    showToast(`Added to ${playlist}`);
    close();
    void work().catch(failure => { haptic.error(); showToast(reason(failure, "Couldn't save this playlist."), true); });
  };
  const single = tracks.length === 1 ? tracks[0] : null;
  const create = (close: () => void) => { if (name.trim()) add(close, () => createPlaylist(name, tracks), name.trim()); };
  return (
    <Sheet label="Add to Playlist" tall onClose={onClose} grip={<View style={styles.heading}><Text style={styles.title}>Add to Playlist</Text></View>}
      dock={naming ? close => <View nativeID={TYPING_CONTROLS} style={styles.create}>
        <Field autoFocus value={name} onChangeText={setName} onBlur={() => setNaming(false)} onSubmitEditing={() => create(close)} returnKeyType="done" placeholder="New playlist" style={styles.input} accessibilityLabel="New AMBRA playlist name" />
        <Button title="Create" variant="primary" disabled={!name.trim()} onPress={() => create(close)} />
      </View> : undefined}>
      {close => <SheetScrollView scrollsToTop={false} style={styles.body} contentContainerStyle={styles.bodyContent} keyboardShouldPersistTaps="handled">
        <Touchable accessibilityRole="button" highlight onPress={() => setNaming(true)} style={styles.option}>
          <Icon name="add" size={16} />
          <Text style={styles.label} numberOfLines={1}>New Playlist</Text>
        </Touchable>
        <Text style={styles.section}>AMBRA</Text>
        {library.playlists.length === 0 && <Text style={styles.detail}>No playlists yet. Create one above.</Text>}
        {library.playlists.map(playlist => {
          const ids = new Set(playlist.trackIds);
          const added = tracks.length > 0 && tracks.every(track => ids.has(track.globalId));
          return <Touchable key={playlist.id} accessibilityRole="button"
            accessibilityLabel={added ? `${playlist.name}, already added` : playlist.name}
            accessibilityState={{ disabled: added }} highlight disabled={added} onPress={() => add(close, () => addToPlaylist(playlist.id, tracks), playlist.name)} style={styles.option}>
            <Text style={styles.label} numberOfLines={2}>{playlist.name}</Text>
            {added && <Icon name="check" size={14} />}
          </Touchable>;
        })}
        {single && [single.provider].map(service => {
          const editable = (library.servicePlaylists[service] ?? []).filter(playlist => playlist.editable);
          if (!editable.length) return null;
          return <View key={service}>
            <Text style={styles.section}>{musicProviderName(service)}</Text>
            {editable.map(playlist => <Touchable key={playlist.id} accessibilityRole="button" highlight onPress={() => add(close, () => addToServicePlaylist(service, playlist.id, single), playlist.name)} style={styles.option}>
              <Text style={styles.label} numberOfLines={1}>{playlist.name}</Text>
            </Touchable>)}
          </View>;
        })}
      </SheetScrollView>}
    </Sheet>
  );
}

export function CreditsSheet({ request, onClose }: { request: CreditsRequest; onClose: () => void }) {
  const [credits, setCredits] = useState<Credits | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void request.load(abort.signal).then(setCredits).catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't load credits.")); });
    return () => abort.abort();
  }, [request]);
  return (
    <Sheet label="Credits" recede={false} onClose={onClose} grip={<View style={styles.heading}>
      <Text style={styles.title} numberOfLines={2}>{request.title}</Text>
      <Text style={styles.detail} numberOfLines={1}>{request.detail}</Text>
    </View>}>
      {() => <SheetScrollView scrollsToTop={false} style={styles.body} contentContainerStyle={styles.bodyContent}>
        {!credits && !error && <ActivityIndicator color={colors.muted} style={styles.loading} />}
        {error && <Text style={styles.error}>{error}</Text>}
        {credits?.credits.length === 0 && <Text style={styles.detail}>No credits are available.</Text>}
        {credits?.credits.map(group => <View key={group.role} style={styles.credit}>
          <Text style={styles.section}>{group.role}</Text>
          <Text style={styles.label}>{group.names.join(", ")}</Text>
        </View>)}
        {credits?.source && <Text style={styles.detail}>From {musicProviderName(credits.source)}</Text>}
      </SheetScrollView>}
    </Sheet>
  );
}

/** A name to type (rename, new playlist) or a yes/no question (delete). */
export function PromptSheet({ title, message, initial, confirmLabel, destructive = false, onSubmit, onClose }: {
  title: string;
  message?: string;
  /** A text field starts with this; leave out for a plain confirmation. */
  initial?: string;
  confirmLabel: string;
  destructive?: boolean;
  onSubmit(value: string): Promise<unknown>;
  onClose(): void;
}) {
  const [value, setValue] = useState(initial ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Sheet label={title} onClose={onClose} grip={<View style={styles.heading}><Text style={styles.title}>{title}</Text></View>}>
      {close => <View style={styles.bodyContent}>
        {message && <Text style={styles.detail}>{message}</Text>}
        {initial !== undefined && <Field autoFocus value={value} onChangeText={setValue} selectTextOnFocus accessibilityLabel={title} />}
        {error && <Text style={styles.error}>{error}</Text>}
        <Button title={busy ? "Saving…" : confirmLabel} variant={destructive ? "destructive" : "primary"} disabled={busy || (initial !== undefined && !value.trim())} haptic={destructive ? "warning" : "firm"}
          onPress={() => { setBusy(true); setError(null); void onSubmit(value).then(close).catch(failure => { setError(reason(failure, "Couldn't save this change.")); setBusy(false); }); }}
          style={styles.primary} />
      </View>}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  heading: { paddingHorizontal: 8, paddingTop: 6, paddingBottom: 10, gap: space.xs },
  title: { color: colors.text, fontFamily: fonts.serif, fontSize: textSize.display, fontWeight: "500" },
  body: { flexGrow: 0 },
  bodyContent: { paddingHorizontal: 8, paddingBottom: 12, gap: space.xs },
  section: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600", letterSpacing: 0.7, textTransform: "uppercase", paddingTop: 16, paddingBottom: 6 },
  option: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 50, paddingHorizontal: 10, borderRadius: radius.md, borderCurve: "continuous" },
  label: { flex: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row },
  selected: { fontWeight: "600" },
  detail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 19 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 19, paddingTop: 8 },
  primary: { marginTop: 16 },
  job: { paddingVertical: 8, gap: 2 },
  backRow: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 },
  box: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: colors.control, alignItems: "center", justifyContent: "center" },
  boxChecked: { backgroundColor: colors.text, borderColor: colors.text },
  loading: { padding: 16 },
  create: { flexDirection: "row", gap: space.sm, alignItems: "center", paddingTop: 4 },
  input: { flex: 1 },
  credit: { gap: 2 },
});
