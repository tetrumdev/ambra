import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, Alert, Animated, Platform, ScrollView, Share, StyleSheet, Text, View, useAnimatedValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import type { LocalServerConfig, ServerUpdateStatus } from "../../desktop/src/api/localServer";
import { serverInfo } from "./catalog";
import { request } from "./client";
import { Button, Field } from "./DesignControls";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { CompactBar, PageHeader, reason, FrontPageScroll, useNavigation } from "./navigation";
import { Toggle } from "./SettingsScreen";
import { colors, fonts, haptic, radius, space, textSize } from "./theme";

type PairingLink = { payload: string; svg: string | null };
type Pairing = { pending: { code: string; clientName: string; address: string }[]; paired: { id: string; name: string; pairedAtMs: number }[] };
type NetworkStatus = { publicKey: string; listening: string | null; secureListening: string | null; authenticatedConnectedDevices: number; lanError?: string; discoveryError?: string };
type Editable = Pick<LocalServerConfig, "name" | "bind" | "discovery" | "p2p" | "tailcat" | "pwnat" | "publicEndpoint">;

// As desktop's server Configuration names them.
const switches = [
  { id: "discovery", label: "Local network discovery", help: "Let other Ambra devices find this server on the local network." },
  { id: "p2p", label: "Remote networking", help: "Let paired devices connect from outside the local network." },
  { id: "tailcat", label: "Tailcat fallback", help: "Allow a direct or relayed connection when other remote routes fail." },
  { id: "pwnat", label: "pwnat fallback", help: "Allow a raw ICMP route when the server has a compatible helper." },
] as const;

const post = <T,>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

const RESTART_TIMEOUT_MS = 120_000;

/** The server's version and its update, as on desktop's Connection page. */
function ServerUpdate() {
  const [version, setVersion] = useState<string | null>(null);
  /** Null before the first check, and for a server too old to update from here. */
  const [update, setUpdate] = useState<ServerUpdateStatus | null>(null);
  const [phase, setPhase] = useState<"checking" | "installing" | "restarting" | null>("checking");
  const [error, setError] = useState<string | null>(null);
  const closed = useRef(new AbortController());
  const check = useCallback(async () => {
    setPhase("checking");
    setVersion((await serverInfo(closed.current.signal)).version ?? null);
    setUpdate(await request<ServerUpdateStatus>("/api/local/update", { timeoutMs: 30_000, signal: closed.current.signal }).catch(failure => {
      if ((failure as { status?: number }).status === 404) return null;
      throw failure;
    }));
  }, []);
  const work = useCallback(async (task: () => Promise<void>) => {
    setError(null);
    try { await task(); }
    catch (failure) { if (!closed.current.signal.aborted) setError(reason(failure, "Couldn't check for updates.")); }
    finally { setPhase(null); }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    closed.current = controller;
    void work(check);
    return () => controller.abort();
  }, [work, check]);
  const install = () => void work(async () => {
    const { signal } = closed.current;
    setPhase("installing");
    const target = (await request<{ version: string }>("/api/local/update", { method: "POST", timeoutMs: 360_000 })).version;
    setPhase("restarting");
    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    while (!signal.aborted && (await serverInfo(signal).catch(() => null))?.version !== target) {
      if (Date.now() > deadline) throw new Error("The server hasn't come back since the update. Check the computer it runs on.");
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (signal.aborted) return;
    haptic.tick();
    await check();
  });
  const status = phase === "installing" ? "Downloading the update…"
    : phase === "restarting" ? "Restarting the server…"
    : phase === "checking" ? "Checking for updates…"
    : error ? error
    : !update ? "Too old to update from here. Run `ambra update` on its computer once."
    : !update.available ? "Up to date"
    : `${update.latest} is available${update.blocked ? `. ${update.blocked}` : ""}`;
  return <View style={styles.card}>
    <View style={styles.row}>
      <View style={styles.grow}>
        <Text style={styles.name}>{version ? `Ambra Server ${version}` : "Ambra Server"}</Text>
        <Text accessibilityLiveRegion="polite" style={styles.detail}>{status}</Text>
      </View>
      {update?.available && !update.blocked
        ? <Button title="Update server" variant="primary" disabled={phase !== null} onPress={() => Alert.alert("Update the server?",
          `This installs Ambra Server ${update.latest}. Shared playback stops and connected devices reconnect while the server restarts.`,
          [{ text: "Cancel", style: "cancel" }, { text: "Update server", onPress: install }])} />
        : <Button title="Check" accessibilityLabel="Check for server updates" disabled={phase !== null} onPress={() => void work(check)} />}
    </View>
  </View>;
}

/** Desktop's server settings (Configuration, Devices, Network diagnostics), changed on the server from this phone. */
export function ServerAdminScreen() {
  const { bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const [config, setConfig] = useState<LocalServerConfig | null>(null);
  const [edits, setEdits] = useState<Partial<Editable>>({});
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [link, setLink] = useState<PairingLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadConfig = useCallback(() => request<LocalServerConfig>("/api/local/config").then(setConfig), []);
  useEffect(() => { void loadConfig().catch(failure => setError(reason(failure, "Couldn't read the server's settings."))); }, [loadConfig]);
  // Pairing requests wait about a minute, so poll as desktop's Devices panel does.
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const [devices, status] = await Promise.allSettled([request<Pairing>("/api/local/pairing"), request<NetworkStatus>("/api/local/network")]);
      if (disposed) return;
      if (devices.status === "fulfilled") setPairing(devices.value);
      if (status.status === "fulfilled") setNetwork(status.value);
      timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, []);
  const act = async (work: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await work();
      haptic.tick();
      setMessage(done);
    } catch (failure) { haptic.error(); setError(reason(failure, "The server didn't take that change.")); }
    finally { setBusy(false); }
  };
  const draft = config && { ...config, ...edits };
  const changed = Boolean(config && Object.entries(edits).some(([key, value]) => value !== config[key as keyof Editable]));
  const save = () => void act(async () => {
    const change: Record<string, unknown> = Object.fromEntries(Object.entries(edits).filter(([key, value]) => value !== config![key as keyof Editable]));
    if (typeof change.publicEndpoint === "string") change.publicEndpoint = change.publicEndpoint.trim() || null;
    const saved = await post<LocalServerConfig>("/api/local/config", change);
    setConfig(saved); setEdits({});
  }, "Server settings saved. A new listen address applies after the server restarts.");
  const refreshDevices = async () => setPairing(await request<Pairing>("/api/local/pairing"));
  const revoke = (device: Pairing["paired"][number]) => Alert.alert(`Revoke access for ${device.name}?`, "The device will disconnect and need to pair again to use this server.", [
    { text: "Cancel", style: "cancel" },
    { text: "Revoke access", style: "destructive", onPress: () => void act(async () => { await post("/api/local/pairing/revoke", { client: device.id }); await refreshDevices(); }, `Access revoked for ${device.name}.`) },
  ]);
  const set = <K extends keyof Editable>(key: K, value: Editable[K]) => setEdits(current => ({ ...current, [key]: value }));
  return <View style={styles.screen}>
    <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
      <PageHeader title="Server" scroll={scroll} />
      <View style={styles.body}>
        {message && <Text accessibilityRole="alert" style={styles.note}>{message}</Text>}
        {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}

        <Text accessibilityRole="header" style={styles.sectionTitle}>Version</Text>
        <ServerUpdate />

        <Text accessibilityRole="header" style={styles.sectionTitle}>Pair a new device</Text>
        <View style={styles.card}>
          <Text style={styles.note}>Scan the QR code or open the pairing link in Ambra on another device, then approve its request below.</Text>
          <Button title={link ? "Hide pairing code" : "Show pairing code"} disabled={busy} style={styles.button}
            onPress={() => link ? setLink(null) : void act(async () => setLink(await request<PairingLink>("/api/local/pairing/qr")), "Pairing is open for a few minutes.")} />
          {link && <>
            {link.svg && <View style={styles.qr}><SvgXml xml={link.svg} width="100%" height="100%" accessibilityLabel="Ambra pairing QR code" /></View>}
            <Text selectable style={styles.mono}>{link.payload}</Text>
            <Button title="Share link" onPress={() => void Share.share({ message: link.payload })} style={styles.button} />
          </>}
        </View>

        <Text accessibilityRole="header" style={styles.sectionTitle}>Pairing requests</Text>
        <View style={styles.card}>
          {!pairing ? <ActivityIndicator color={colors.muted} style={styles.loading} />
            : !pairing.pending.length ? <Text style={styles.detail}>No devices are waiting to pair.</Text>
            : pairing.pending.map(({ code, clientName, address }) => <View key={code} style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.name}>{clientName}</Text>
                <Text style={styles.detail}>Code {code.slice(0, 3)} {code.slice(3)} · {address}</Text>
              </View>
              <Button title="Approve" variant="primary" disabled={busy} accessibilityLabel={`Approve ${clientName}`}
                onPress={() => void act(async () => { await post("/api/local/pairing/approve", { code }); await refreshDevices(); }, `${clientName} paired.`)} />
              <Button title="Deny" disabled={busy} accessibilityLabel={`Deny ${clientName}`}
                onPress={() => void act(async () => { await post("/api/local/pairing/deny", { code }); await refreshDevices(); }, `Request from ${clientName} denied.`)} />
            </View>)}
        </View>

        <Text accessibilityRole="header" style={styles.sectionTitle}>Paired devices</Text>
        <View style={styles.card}>
          {!pairing ? <ActivityIndicator color={colors.muted} style={styles.loading} />
            : !pairing.paired.length ? <Text style={styles.detail}>No devices have been paired yet.</Text>
            : pairing.paired.map(device => <View key={device.id} style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.name}>{device.name}</Text>
                <Text style={styles.detail}>Paired {new Date(device.pairedAtMs).toLocaleDateString()}</Text>
              </View>
              <Button title="Revoke" disabled={busy} accessibilityLabel={`Revoke access for ${device.name}`} onPress={() => revoke(device)} />
            </View>)}
        </View>

        <Text accessibilityRole="header" style={styles.sectionTitle}>Configuration</Text>
        {!draft ? !error && <ActivityIndicator color={colors.muted} style={styles.loading} /> : <View style={styles.card}>
          <Text style={styles.label}>Server name</Text>
          <Field value={draft.name} onChangeText={value => set("name", value)} editable={!busy} accessibilityLabel="Server name" style={styles.input} />
          <Text style={styles.label}>Listen address</Text>
          <Field value={draft.bind} onChangeText={value => set("bind", value)} editable={!busy} autoCapitalize="none" autoCorrect={false} accessibilityLabel="Listen address" style={styles.input} />
          <Text style={styles.help}>lan shares on all interfaces, local keeps it to the server computer, or enter an IP with an optional port. Applies after a restart.</Text>
          {switches.map(({ id, label, help }) => <View key={id} style={styles.row}>
            <View style={styles.grow}>
              <Text style={styles.name}>{label}</Text>
              <Text style={styles.detail}>{help}</Text>
            </View>
            <Toggle accessibilityLabel={label} value={draft[id]} disabled={busy} onValueChange={value => set(id, value)} />
          </View>)}
          <Text style={styles.label}>Public endpoint</Text>
          <Field value={draft.publicEndpoint ?? ""} placeholder="Automatic" onChangeText={value => set("publicEndpoint", value || null)} editable={!busy}
            autoCapitalize="none" autoCorrect={false} keyboardType="numbers-and-punctuation" accessibilityLabel="Public endpoint" style={styles.input} />
          <Text style={styles.help}>A public IP and port, if automatic discovery needs a hint.</Text>
          <Text selectable style={styles.help}>Settings file {draft.path}</Text>
          <View style={styles.row}>
            <Button title={busy ? "Saving…" : "Save changes"} variant="primary" disabled={busy || !changed || !draft.name.trim() || !draft.bind.trim()} onPress={save} />
            {changed && <Button title="Discard" disabled={busy} onPress={() => setEdits({})} />}
          </View>
        </View>}

        <Text accessibilityRole="header" style={styles.sectionTitle}>Network</Text>
        <View style={styles.card}>
          {!network ? <ActivityIndicator color={colors.muted} style={styles.loading} /> : <>
            <Text style={styles.label}>Public server identity</Text>
            <Text selectable style={styles.mono}>{network.publicKey}</Text>
            <Text style={styles.label}>HTTP listener</Text>
            <Text selectable style={styles.detail}>{network.listening ?? "Unavailable"}</Text>
            <Text style={styles.label}>Encrypted listener</Text>
            <Text selectable style={styles.detail}>{network.secureListening ?? "Unavailable"}</Text>
            <Text style={styles.label}>Connected devices</Text>
            <Text style={styles.detail}>{network.authenticatedConnectedDevices} active</Text>
            {(network.lanError || network.discoveryError) && <Text accessibilityRole="alert" style={styles.error}>{[network.lanError, network.discoveryError].filter(Boolean).join(" · ")}</Text>}
          </>}
        </View>
      </View>
    </FrontPageScroll>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Server" scroll={scroll} />
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  body: { paddingHorizontal: 20 },
  sectionTitle: { color: colors.text, fontFamily: fonts.sans, fontSize: 18, fontWeight: "600", marginTop: 28, marginBottom: 12 },
  card: { backgroundColor: colors.raised, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: "continuous", paddingHorizontal: 16, paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 64, paddingVertical: 6 },
  grow: { flex: 1 },
  name: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body },
  label: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 12 },
  detail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 4, marginBottom: 4 },
  help: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 18, marginTop: 6 },
  mono: { color: colors.text, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: textSize.caption, marginTop: 6, marginBottom: 4 },
  note: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, marginTop: 8 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small, marginTop: 8 },
  input: { marginTop: 6 },
  button: { marginVertical: 8 },
  // The QR's own quiet zone needs a light ground to scan.
  qr: { alignSelf: "center", width: 220, height: 220, padding: 12, marginVertical: 8, backgroundColor: "#ebebeb", borderRadius: radius.md },
  loading: { marginVertical: 16 },
});
