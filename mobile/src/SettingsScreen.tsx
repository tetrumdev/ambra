import { useEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { ActivityIndicator, Animated, StyleSheet, Text, View, useAnimatedValue, ScrollView } from "react-native";
import Reanimated, { interpolateColor, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import Constants from "expo-constants";
import type { ServiceAuthStatus, VocalTimingStatus } from "../../desktop/src/api/server";
import { installedChanges, isManageable, neededChange, providerChangeRequest, providerChanges, providerStateText, uninstallWarning, type ProviderChange } from "../../desktop/src/utils/providerManagement";
import { playbackProvider, provider as describe, providerCan, type ProviderDescriptor } from "../../desktop/src/utils/providers";
import { musicProviderName } from "../../desktop/src/utils/musicProviderName";
import { serverInfo, serviceStatus } from "./catalog";
import { connectionMethod, currentSession, directMode, networkStatus, playingOutputs, request, sessions as readSessions, setConnectionMethod, setSession, syncSessionSettings, type ConnectionMethod, type Session } from "./client";
import { preferredService, subscribePreferredService, type PreferredService } from "../../desktop/src/utils/servicePreference";
import { refreshServerProviders, useProviders } from "./providers";
import { askFirst, openMenu } from "./shell/ContextMenu";
import { Segmented } from "./shell/Segmented";

import { loadServicePreferences, savePreferredService, serviceAllowed, servicePreferences, setServiceEnabled, subscribeServicePreferences, type Service } from "./servicePreferences";
import { Button, Field, settingsGroup } from "./DesignControls";
import { Icon, type IconName } from "./Icons";
import { Touchable } from "./Touchable";
import { CompactBar, PageHeader, FrontPageScroll, useNavigation } from "./navigation";
import { useDownloads } from "./downloads";
import { signIn, signOut } from "./playlistTools";
import { refreshLibrary } from "./library";
import { setLyricBlur, useLyricBlur } from "./lyricBlur";
import { colors, fonts, radius, space, springs, textSize } from "./theme";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { useSafeAreaInsets } from "react-native-safe-area-context";

// As desktop's Server settings name them. pwnat needs raw sockets, which phones don't allow.
const methodItems: { value: ConnectionMethod | "auto"; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "Lan", label: "Local network" },
  { value: "Public", label: "Internet (direct)" },
  { value: "HyperDHT", label: "HyperDHT" },
  { value: "TcpPunch", label: "Direct TCP (Nostr)" },
  { value: "Tailcat", label: "Tailcat" },
];

export function SettingsScreen({ onChangeServer }: { onChangeServer: () => void }) {
  const { push, bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const { phone, active, paused } = useDownloads();
  const lyricBlur = useLyricBlur();
  const downloadedBytes = [...phone.values()].reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const enabled = useSyncExternalStore(subscribeServicePreferences, servicePreferences);
  const [server, setServer] = useState("Selected server");
  const [connection, setConnection] = useState("Checking connection…");
  const [method, setMethod] = useState<ConnectionMethod | "auto">(() => connectionMethod() ?? "auto");
  const [connected, setConnected] = useState<ServiceAuthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Service | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void loadServicePreferences().catch(reason => { if (!abort.signal.aborted) setError(String(reason)); });
    void refreshServerProviders();
    void Promise.allSettled([serverInfo(abort.signal), serviceStatus(abort.signal), networkStatus()]).then(results => {
      if (abort.signal.aborted) return;
      const [info, status, network] = results;
      if (info.status === "fulfilled") setServer(info.value.name || "Ambra server");
      if (status.status === "fulfilled") setConnected(status.value);
      if (network.status === "fulfilled") setConnection(network.value.state.startsWith("Connected") ? `Connected${network.value.method ? ` · ${network.value.method}` : ""}` : network.value.error ?? "Server offline");
      if (info.status === "rejected" || status.status === "rejected") setError("Couldn't read server settings. Check the connection and retry.");
      setLoading(false);
    });
    return () => abort.abort();
  }, [attempt]);
  // Desktop's Services page: sign in through an in-app browser; credentials stay on the server.
  const [signingIn, setSigningIn] = useState<Service | null>(null);
  const [paste, setPaste] = useState<((url: string) => Promise<void>) | null>(null);
  const [pasted, setPasted] = useState("");
  const [serviceMessage, setServiceMessage] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const startSignIn = (service: Service) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setSigningIn(service); setServiceMessage(null); setError(null); setPasted("");
    void signIn(service, controller.signal, submit => setPaste(() => submit))
      .then(() => {
        setConnected(current => ({ ...current, [service]: true }));
        setServiceMessage(`${musicProviderName(service)} connected.`);
        void refreshLibrary();
      })
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); })
      .finally(() => { if (pending.current === controller) { pending.current = null; setSigningIn(null); setPaste(null); } });
  };
  const cancelSignIn = () => { pending.current?.abort(); pending.current = null; setSigningIn(null); setPaste(null); setServiceMessage("Sign-in cancelled."); };
  const disconnect = (service: Service) => {
    setBusy(service); setError(null);
    void signOut(service).then(() => setConnected(current => current && { ...current, [service]: false }))
      .catch(failure => setError(failure instanceof Error ? failure.message : "Couldn't sign out.")).finally(() => setBusy(null));
  };
  const providers = useProviders();
  const [changing, setChanging] = useState<{ id: Service; change: ProviderChange } | null>(null);
  const changeProvider = (service: Service, change: ProviderChange) => {
    if (changing) return;
    const name = musicProviderName(service);
    setChanging({ id: service, change }); setError(null); setServiceMessage(null);
    // An install reports how far it is in the services' descriptions.
    const progress = setInterval(() => void refreshServerProviders(), 2000);
    const { path, body } = providerChangeRequest(service, change);
    void request(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}), timeoutMs: 360_000 })
      .then(() => setServiceMessage(providerChanges[change].done(name)), failure => setError(failure instanceof Error ? failure.message : String(failure)))
      // Read again either way: a failed update can still have changed what is installed.
      .then(async () => {
        clearInterval(progress);
        await refreshServerProviders();
        await serviceStatus(new AbortController().signal).then(setConnected).catch(() => {});
        void refreshLibrary();
      })
      .finally(() => setChanging(null));
  };
  const manage = (provider: ProviderDescriptor) => openMenu({
    title: provider.name, subtitle: `Version ${provider.version}${provider.availableVersion ? `. ${provider.availableVersion} is available` : ""}`,
    actions: installedChanges(provider).map(change => ({
      label: providerChanges[change].label, icon: changeIcons[change], destructive: change === "uninstall",
      run: () => change === "uninstall"
        ? askFirst(`Uninstall ${provider.name}?`, uninstallWarning(provider.name, server), { label: "Uninstall", icon: "remove", destructive: true, run: () => changeProvider(provider.id, change) })
        : changeProvider(provider.id, change),
    })),
  });
  const accounts = (provider: ProviderDescriptor) => {
    const { id, name } = provider;
    const needed = neededChange(provider);
    if (!connected) return null;
    if (connected[id]) return <Button title="Sign out" accessibilityLabel={`Sign out of ${name}`} disabled={busy !== null || signingIn !== null || changing !== null} onPress={() => disconnect(id)} />;
    if (changing?.id === id) return <Button title={providerChanges[changing.change].busy} disabled onPress={() => {}} />;
    // Only an admin of the server can get a service going; anyone else sees why it isn't.
    if (needed) return directMode ? null : <Button title={providerChanges[needed].label} accessibilityLabel={`${providerChanges[needed].label} ${name}`} disabled={changing !== null} onPress={() => changeProvider(id, needed)} />;
    return <Button title={signingIn === id ? "Waiting…" : "Sign in"} accessibilityLabel={`Sign in to ${name}`} disabled={signingIn !== null || changing !== null} onPress={() => startSignIn(id)} />;
  };
  const toggle = (service: Service, value: boolean) => {
    setBusy(service);
    setError(null);
    void setServiceEnabled(service, value).catch(reason => setError(reason instanceof Error ? reason.message : "Couldn't save this setting.")).finally(() => setBusy(null));
  };
  return <View style={styles.screen}><FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen} scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}
    contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
    <View style={styles.offset}><PageHeader title="Settings" scroll={scroll} /></View>
    <View style={styles.body}>
    <Text accessibilityRole="header" style={styles.sectionTitle}>Server</Text>
    <View style={styles.card}>
      <PageRow title={server} detail={`${connection}${directMode ? " · Expo Go" : ""}`} onPress={directMode ? undefined : () => push({ kind: "serverAdmin" })} label={`Server settings for ${server}, devices and pairing code`} />
      {!directMode && <View style={[styles.choice, styles.divider]}>
        <Text style={styles.name}>Connection type</Text>
        <View style={styles.methods}>
          <Segmented<ConnectionMethod | "auto"> label="Connection type" value={method} items={methodItems} onChange={next => {
            setMethod(next);
            setConnection("Reconnecting…");
            void setConnectionMethod(next === "auto" ? null : next).catch(failure => setError(String(failure))).finally(() => setAttempt(value => value + 1));
          }} />
        </View>
      </View>}
      <PageRow title="Change server" onPress={onChangeServer} label="Connect to a different server" divided />
    </View>
    <Text accessibilityRole="header" style={styles.sectionTitle}>Music services</Text>
    <View style={styles.card}>
      {providers.map((provider, index) => {
        const { id, name } = provider;
        const allowed = serviceAllowed(id, enabled);
        return <View key={id} style={[styles.service, index > 0 && styles.divider]}>
          <View style={styles.serviceText}>
            <Text style={styles.name}>{name}</Text>
            <Text style={styles.detail}>{allowed ? providerStateText(provider, connected ? connected[id] === true : undefined) : "Off on this phone"}</Text>
          </View>
          {accounts(provider)}
          {!directMode && isManageable(provider) && <Touchable accessibilityRole="button" accessibilityLabel={`Manage ${name}`} haptic="tap" scale={0.85} disabled={changing !== null} onPress={() => manage(provider)} style={styles.manage}>
            <Icon name="more" size={18} color={colors.muted} /></Touchable>}
          <Toggle accessibilityLabel={`Use ${name} on this phone`} value={allowed} disabled={busy !== null} onValueChange={value => toggle(id, value)} />
        </View>;
      })}
      {connected && playbackProvider(providers, connected) && <PageRow title={`${playbackProvider(providers, connected)!.name} playback`} detail="Lossless playback and playing on other devices, on the server." onPress={() => push({ kind: "servicePlayback" })} divided />}
      <PreferredServiceSetting />
    </View>
    {signingIn && <View style={styles.signIn}>
      <Text style={styles.note}>Finish signing in to {musicProviderName(signingIn)} in the browser.</Text>
      {paste && <>
        <Text style={styles.note}>After signing in to {musicProviderName(signingIn)}, copy the final address from the browser’s address bar and paste it here.</Text>
        <Field value={pasted} onChangeText={setPasted} placeholder={`${describe(signingIn)?.login.redirects[0] ?? "https://…"}?code=…`} autoCapitalize="none" autoCorrect={false} style={styles.input} accessibilityLabel={`${musicProviderName(signingIn)} sign-in address`} />
        <Button title="Finish sign-in" disabled={!pasted.trim()} onPress={() => void paste(pasted).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))} style={styles.button} />
      </>}
      <Button title="Cancel" onPress={cancelSignIn} style={styles.button} />
    </View>}
    {serviceMessage && <Text accessibilityRole="alert" style={styles.note}>{serviceMessage}</Text>}
    <Sessions />
    <Text accessibilityRole="header" style={styles.sectionTitle}>Audio</Text>
    <View style={styles.card}>
      <PageRow title="Computers’ outputs" detail="DSP preset, mode, resync delay and sync latency, as desktop sets them." onPress={() => push({ kind: "audio" })} />
    </View>
    <Text accessibilityRole="header" style={styles.sectionTitle}>Lyrics</Text>
    <View style={styles.card}>
      <View style={styles.service}>
        <View style={styles.serviceText}>
          <Text style={styles.name}>Blur distant lines</Text>
          <Text style={styles.detail}>As on desktop. Turn off if lyrics stutter on this phone.</Text>
        </View>
        <Toggle accessibilityLabel="Blur distant lyric lines" value={lyricBlur} onValueChange={value => { void setLyricBlur(value).catch(() => {}); }} />
      </View>
      <VocalTimingSetting />
    </View>
    <Text accessibilityRole="header" style={styles.sectionTitle}>Downloads</Text>
    <View style={styles.card}>
      <PageRow title={`${phone.size} ${phone.size === 1 ? "song" : "songs"} on this phone`} detail={`${(downloadedBytes / 1024 ** 3).toFixed(2)} GB, encrypted${active ? ` · ${paused ? "paused at" : "downloading"} ${active.done + 1} of ${active.total}` : ""}`} onPress={() => push({ kind: "downloads" })} />
    </View>
    {loading && <ActivityIndicator color={colors.muted} style={styles.loading} />}
    {error && <View style={styles.errorBox}><Text accessibilityRole="alert" style={styles.error}>{error}</Text><Touchable accessibilityRole="button" onPress={() => { setLoading(true); setError(null); setAttempt(value => value + 1); }} style={styles.retry}><Text style={styles.buttonText}>Retry</Text></Touchable></View>}
    <Text style={styles.version}>AMBRA {Constants.expoConfig?.version ?? ""}</Text>
    </View>
  </FrontPageScroll><ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} /><CompactBar title="Settings" scroll={scroll} /></View>;
}

const changeIcons = { install: "download", enable: "check", disable: "close", update: "download", rollback: "back", restart: "play", uninstall: "remove" } as const satisfies Record<ProviderChange, IconName>;

/** Desktop's Preferred service: whose copy shows when several services have a song or album in the same quality. */
function PreferredServiceSetting() {
  const service = useSyncExternalStore(subscribePreferredService, preferredService);
  const items: { value: PreferredService; label: string }[] = [{ value: "off", label: "Off" },
    ...useProviders().filter(({ id }) => providerCan(id, "search")).map(({ id, name }) => ({ value: id, label: name }))];
  return <View style={[styles.choice, styles.divider]}>
    <Text style={styles.name}>Preferred service</Text>
    <Text style={styles.detail}>Shown when several services have a song or album in the same quality. Songs and their albums always come from the same service.</Text>
    <View style={styles.methods}>
      <Segmented<PreferredService> label="Preferred service" value={service} items={items} onChange={next => { void savePreferredService(next).catch(() => {}); }} />
    </View>
  </View>;
}

/**
 * The server's vocal model, which lines lyrics up with the singing (desktop's Precise lyric
 * timing). It downloads once and runs on the server.
 */
function VocalTimingSetting() {
  const [status, setStatus] = useState<VocalTimingStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshInterval = status?.model.state === "downloading" || status?.pending ? 2_000 : 10_000;
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const value = await request<VocalTimingStatus>("/api/vocal-timing", { timeoutMs: 10_000 });
        if (!cancelled) { setStatus(value); setProblem(null); }
      } catch (failure) {
        if (!cancelled) setProblem((failure as { status?: number }).status === 404 ? "Update your server to use precise lyric timing." : failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!cancelled) timer = setTimeout(load, refreshInterval);
      }
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [busy, refreshInterval]);
  const model = status?.model;
  const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;
  const hint = problem
    ?? (model?.state === "downloading" ? `Downloading the vocal model, ${megabytes(model.received)} of ${megabytes(model.total)}`
      : model?.state === "failed" ? model.error
        : model?.state === "ready" && status?.pending ? `Analyzing ${status.pending} ${status.pending === 1 ? "song" : "songs"}`
          : `The server listens for the vocals, so lyrics end with the singing. Downloads a ${status ? megabytes(status.modelBytes) : "30 MB"} model to the server; each song is analyzed once.`);
  return <View style={[styles.service, styles.divider]}>
    <View style={styles.serviceText}>
      <Text style={styles.name}>Precise lyric timing</Text>
      <Text style={[styles.detail, problem && styles.error]}>{hint}</Text>
    </View>
    <Toggle accessibilityLabel="Precise lyric timing" value={Boolean(status?.enabled)} disabled={!status || busy} onValueChange={enabled => {
      setBusy(true);
      setProblem(null);
      void request<VocalTimingStatus>("/api/vocal-timing", { method: "PUT", body: JSON.stringify({ enabled }), timeoutMs: 10_000 })
        .then(setStatus, failure => setProblem(failure instanceof Error ? failure.message : String(failure)))
        .finally(() => setBusy(false));
    }} />
  </View>;
}

function describeSession(session: Session, all: Session[]) {
  const syncedWith = session.settingsFrom && all.find(other => other.id === session.settingsFrom)?.name;
  const track = session.track ? [session.track.title, session.track.artist].filter(Boolean).join(" · ") : "Nothing queued";
  const outputs = playingOutputs(session);
  const output = outputs.length ? `${session.playing ? "Playing" : "Paused"} on ${outputs.map(output => output.deviceName).join(", ")}` : "No output";
  return [track, output, syncedWith && `Settings synced with ${syncedWith}`].filter(Boolean).join(" — ");
}

/**
 * Desktop's Sessions: each is a profile with its own queue, stages and settings. Follow one, or
 * have it share another's settings. New sessions, renaming and removal are in the output picker.
 */
function Sessions() {
  const [list, setList] = useState<Session[]>([]);
  const [following, setFollowing] = useState(currentSession);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => readSessions().then(value => { if (!cancelled) setList(value); }).catch(() => {});
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);
  // A server from before sessions has none, and one session has nothing to choose between.
  if (list.length < 2) return null;
  const act = (work: () => Promise<Session[]>) => {
    setProblem(null);
    void work().then(setList, failure => setProblem(failure instanceof Error ? failure.message : String(failure)));
  };
  return <>
    <Text accessibilityRole="header" style={styles.sectionTitle}>Sessions</Text>
    <View style={styles.card}>
      {list.map((session, index) => <View key={session.id} style={[styles.session, index > 0 && styles.divider]}>
        <Text style={styles.name}>{session.name}</Text>
        <Text style={styles.detail} numberOfLines={3}>{describeSession(session, list)}</Text>
        <View style={styles.actions}>
          {session.id === following
            ? <Text style={styles.chip}>Following</Text>
            : <Button title="Follow" onPress={() => { setSession(session.id); setFollowing(session.id); }} />}
          {session.settingsFrom
            ? <Button title="Stop syncing" onPress={() => act(() => syncSessionSettings(session.id, null))} />
            : <Button title="Sync settings with…" onPress={() => openMenu({
              title: `Sync ${session.name}’s settings with`,
              actions: list.filter(other => other.id !== session.id && (other.settingsFrom ?? other.id) !== session.id).map(other => ({
                label: other.name, icon: "duplicate", run: () => act(() => syncSessionSettings(session.id, other.id)),
              })),
            })} />}
        </View>
      </View>)}
    </View>
    <Text style={styles.help}>Each session is a profile: its own queue, stages and settings, so different rooms can play different music at once. Make, rename or remove sessions in the output picker.</Text>
    {problem && <Text accessibilityRole="alert" style={styles.error}>{problem}</Text>}
  </>;
}

/** A setting that opens a page of its own: its name and state, with a chevron, as the library's rows. */
function PageRow({ title, detail, onPress, label, divided }: { title: string; detail?: string; onPress?: () => void; label?: string; divided?: boolean }) {
  return <Touchable accessibilityRole={onPress && "button"} accessibilityLabel={label ?? title} haptic={onPress ? "tap" : null} scale={onPress ? 0.98 : 1} onPress={onPress} style={[styles.service, divided && styles.divider]}>
    <View style={styles.serviceText}>
      <Text style={styles.name}>{title}</Text>
      {detail ? <Text style={styles.detail}>{detail}</Text> : null}
    </View>
    {onPress && <View style={styles.chevron}><Icon name="back" size={12} color={colors.muted} /></View>}
  </Touchable>;
}

/** The app's switch, drawn as desktop's (.settingsToggle) rather than by the phone, so it's the same on every device. */
export function Toggle({ value, disabled, onValueChange, accessibilityLabel }: { value: boolean; disabled?: boolean; onValueChange: (value: boolean) => void; accessibilityLabel: string }) {
  const on = useSharedValue(value ? 1 : 0);
  useEffect(() => { on.set(withSpring(value ? 1 : 0, springs.bouncy)); }, [on, value]);
  const track = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(on.get(), [0, 1], [colors.control, colors.text]) }));
  // Drawn out like a drop as it crosses, round again at either end.
  const knob = useAnimatedStyle(() => {
    const at = Math.min(1, Math.max(0, on.get()));
    const width = KNOB + 24 * at * (1 - at);
    return { width, backgroundColor: interpolateColor(at, [0, 1], [colors.text, colors.base]), transform: [{ translateX: at * (TOGGLE_WIDTH - 2 * TOGGLE_PAD - width) }] };
  });
  return <Touchable accessibilityRole="switch" accessibilityLabel={accessibilityLabel} accessibilityState={{ checked: value }} disabled={disabled} haptic="tick" scale={0.92} onPress={() => onValueChange(!value)}>
    <Reanimated.View style={[styles.toggle, track]}><Reanimated.View style={[styles.knob, knob]} /></Reanimated.View>
  </Touchable>;
}
const TOGGLE_WIDTH = 48;
const TOGGLE_PAD = 3;
const KNOB = 22;

const styles = StyleSheet.create({
  toggle: { width: TOGGLE_WIDTH, height: KNOB + 2 * TOGGLE_PAD, padding: TOGGLE_PAD, borderRadius: radius.pill },
  knob: { height: KNOB, borderRadius: KNOB / 2 },
  screen: { flex: 1, backgroundColor: colors.base },
  offset: { marginHorizontal: 0 },
  body: { paddingHorizontal: 20 },
  sectionTitle: settingsGroup.title,
  methods: { marginHorizontal: -20, marginTop: 10 },
  card: settingsGroup.body,
  name: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  detail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 18, marginTop: 4 },
  choice: { paddingVertical: 14 },
  chevron: { transform: [{ rotate: "180deg" }] },
  note: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, marginTop: 12 },
  button: { marginVertical: 8 },
  buttonText: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "500" },
  service: { flexDirection: "row", alignItems: "center", minHeight: 64, paddingVertical: 12, gap: space.lg },
  serviceText: { flex: 1 },
  manage: { width: 32, height: 44, alignItems: "center", justifyContent: "center" },
  divider: { borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth },
  errorBox: { marginTop: 20, gap: space.sm },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small },
  retry: { alignSelf: "flex-start", paddingVertical: 12, paddingRight: 24 },
  loading: { marginTop: 16 },
  signIn: { marginTop: 12, gap: space.xs },
  input: { marginTop: 8 },
  help: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 18, marginTop: 6 },
  session: { paddingVertical: 14 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, marginTop: 10 },
  chip: { color: colors.accent, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "600", paddingHorizontal: 4, paddingVertical: 8 },
  version: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, marginTop: 32 },
});
