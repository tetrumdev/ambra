import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { ActivityIndicator, Animated, ScrollView, StyleSheet, Text, View, useAnimatedValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MAX_OUTPUT_LATENCY_MS, MAX_TARGET_LUFS, MIN_TARGET_LUFS } from "../../desktop/src/utils/audioLimits";
import type { AudioSettings, OutputSettings } from "../../desktop/src/utils/audioSettings";
import { endpointRequest, endpoints, type Endpoint } from "./client";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { CompactBar, PageHeader, reason, useFrontPageScroll, useNavigation } from "./navigation";
import { phoneEndpointInfo, subscribePhoneEndpoint } from "./phoneEndpoint";
import { Toggle } from "./SettingsScreen";
import { Segmented } from "./shell/Segmented";
import { colors, fonts, haptic, radius, space, textSize } from "./theme";
import { Touchable } from "./Touchable";

/**
 * Desktop's settings for the outputs on other computers (SettingsView's RemoteOutputs): each
 * computer keeps its own outputs' settings and DSP presets, and this phone changes them there.
 * Presets themselves are made on that computer.
 */
export function AudioScreen() {
  const { bottomInset } = useNavigation();
  const phone = useSyncExternalStore(subscribePhoneEndpoint, phoneEndpointInfo);
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const front = useFrontPageScroll(list);
  const [computers, setComputers] = useState<Endpoint[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void endpoints(abort.signal).then(setComputers).catch(failure => { if (!abort.signal.aborted) setError(reason(failure, "Couldn't load the computers using this server.")); });
    return () => abort.abort();
  }, []);
  const shown = computers?.filter(endpoint => endpoint.id !== phone?.id) ?? [];
  return <View style={styles.screen}>
    <Animated.ScrollView ref={list} scrollsToTop={front} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
      <PageHeader title="Audio" scroll={scroll} />
      <View style={styles.body}>
        <Text style={styles.note}>Each computer keeps its own outputs’ settings and DSP presets. Make presets on that computer; pick them here.</Text>
        {!computers && !error && <ActivityIndicator color={colors.muted} style={styles.loading} />}
        {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
        {computers && !shown.length && <Text style={styles.note}>No computers are online. Open Ambra on a computer to set up its outputs.</Text>}
        {shown.map(endpoint => <Computer key={endpoint.id} endpoint={endpoint} />)}
      </View>
    </Animated.ScrollView>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Audio" scroll={scroll} />
  </View>;
}

function Computer({ endpoint }: { endpoint: Endpoint }) {
  const [settings, setSettings] = useState<AudioSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const call = useCallback(<T,>(command: string, args: Record<string, unknown> = {}) =>
    endpointRequest<T>(endpoint.id, "command", { method: "POST", body: JSON.stringify({ command, args }) }), [endpoint.id]);
  const load = useCallback(() => call<AudioSettings>("native_audio_settings").then(value => { setSettings(value); setError(null); }), [call]);
  useEffect(() => { void load().catch(failure => setError(reason(failure, "Couldn't read this computer's audio settings."))); }, [load]);
  // Made on that computer, which checks each change; read back after, so what shows is what it kept.
  const change = (output: OutputSettings, update: Partial<OutputSettings>) => {
    haptic.tick();
    setSettings(current => current && { ...current, outputs: current.outputs.map(item => item.id === output.id ? { ...item, ...update } : item) });
    void call("set_output_settings", { outputId: output.id, change: update })
      .then(() => setError(null), failure => { haptic.error(); setError(reason(failure, "This computer didn't take that change.")); })
      .finally(() => { void load().catch(() => {}); });
  };
  const setTarget = (lufs: number) => {
    setSettings(current => current && { ...current, normalizationTargetLufs: lufs });
    void call("set_loudness_target", { lufs }).catch(failure => setError(reason(failure, "Couldn't set the target loudness."))).finally(() => { void load().catch(() => {}); });
  };
  const connected = new Set(["", ...endpoint.devices.map(device => device.id)]);
  // Desktop lists enabled outputs first.
  const outputs = (settings?.outputs ?? []).filter(output => connected.has(output.id)).sort((a, b) => Number(b.enabled) - Number(a.enabled));
  return <>
    <Text accessibilityRole="header" style={styles.sectionTitle}>{endpoint.name}</Text>
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {!settings && !error && <ActivityIndicator color={colors.muted} style={styles.loading} />}
    {settings && settings.normalization !== "off" && <View style={styles.card}>
      <Stepper label="Target loudness" value={settings.normalizationTargetLufs} unit="LUFS" step={1} min={MIN_TARGET_LUFS} max={MAX_TARGET_LUFS} onChange={setTarget} />
    </View>}
    {outputs.map(output => <View key={output.id} style={[styles.card, styles.output]}>
      <View style={styles.line}>
        <Text style={[styles.name, styles.grow]} numberOfLines={1}>{output.name}</Text>
        <Toggle accessibilityLabel={`Show ${output.name} in player`} value={output.enabled} onValueChange={enabled => change(output, { enabled })} />
      </View>
      <Text style={styles.label}>DSP preset</Text>
      <View style={styles.bleed}>
        <Segmented label={`DSP preset for ${output.name}`} value={output.presetId ?? ""} onChange={presetId => change(output, { presetId: presetId || null })}
          items={[{ value: "", label: "None" }, ...settings!.presets.map(preset => ({ value: preset.id, label: preset.name }))]} />
      </View>
      <Text style={styles.label}>Mode</Text>
      <View style={styles.bleed}>
        <Segmented label={`Output mode for ${output.name}`} value={output.exclusiveMode ? "exclusive" : "shared"} onChange={mode => change(output, { exclusiveMode: mode === "exclusive" })}
          items={[{ value: "shared", label: "Shared" }, { value: "exclusive", label: "Exclusive" }]} />
      </View>
      <Stepper label="Resync delay" value={output.resyncDelayMs} unit="ms" step={50} min={0} max={10_000} onChange={resyncDelayMs => change(output, { resyncDelayMs })} />
      <Stepper label="Sync latency" value={output.latencyMs ?? 0} unit="ms" step={10} min={0} max={MAX_OUTPUT_LATENCY_MS} onChange={latencyMs => change(output, { latencyMs })} />
    </View>)}
  </>;
}

/** − value + ; holding a button takes five steps at once. */
function Stepper({ label, value, unit, step, min, max, onChange }: { label: string; value: number; unit: string; step: number; min: number; max: number; onChange(value: number): void }) {
  const set = (by: number) => { const next = Math.max(min, Math.min(max, value + by)); if (next !== value) onChange(next); };
  return <View style={styles.line}>
    <Text style={[styles.label, styles.grow]}>{label}</Text>
    <Touchable accessibilityRole="button" accessibilityLabel={`Less ${label.toLowerCase()}`} disabled={value <= min} haptic="tick" scale={0.85} onPress={() => set(-step)} onLongPress={() => set(-step * 5)} style={styles.stepButton}><Text style={styles.stepSign}>−</Text></Touchable>
    <Text accessibilityLiveRegion="polite" style={styles.stepValue}>{value} {unit}</Text>
    <Touchable accessibilityRole="button" accessibilityLabel={`More ${label.toLowerCase()}`} disabled={value >= max} haptic="tick" scale={0.85} onPress={() => set(step)} onLongPress={() => set(step * 5)} style={styles.stepButton}><Text style={styles.stepSign}>+</Text></Touchable>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  body: { paddingHorizontal: 20 },
  sectionTitle: { color: colors.text, fontFamily: fonts.sans, fontSize: 18, fontWeight: "600", marginTop: 28, marginBottom: 12 },
  card: { backgroundColor: colors.raised, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: "continuous", paddingHorizontal: 16, paddingVertical: 8, marginBottom: 12 },
  output: { gap: space.sm, paddingVertical: 12 },
  // Segmented brings its own side margins.
  bleed: { marginHorizontal: -16 },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  grow: { flex: 1 },
  name: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, fontWeight: "600" },
  label: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail },
  note: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, marginTop: 12 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small, marginBottom: 8 },
  loading: { marginTop: 16 },
  stepButton: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: "#1a1a1a" },
  stepSign: { fontFamily: fonts.sans, color: colors.text, fontSize: 18, fontWeight: "600" },
  stepValue: { minWidth: 76, textAlign: "center", fontFamily: fonts.sans, color: colors.text, fontSize: textSize.small, fontVariant: ["tabular-nums"] },
});
