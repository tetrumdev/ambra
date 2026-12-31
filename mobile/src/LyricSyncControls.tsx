import { useEffect, useState } from "react";
import { BlurView } from "expo-blur";
import { BackHandler, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming, type EntryAnimationsValues } from "react-native-reanimated";
import type { LyricSync } from "./lyricSync";
import { lyricsSources, type LyricsSource } from "../../desktop/src/utils/lyricsWire";

import { Touchable } from "./Touchable";
import { Icon } from "./Icons";
import { colors, fill, fonts, radius, raised, raisedStrong, space, textSize } from "./theme";

const sourceNames: Record<LyricsSource, string> = { amll: "AMLL TTML DB", "lrc.red": "lrc.red", lrclib: "LRCLIB" };

/** Desktop's lyricsControlsFade and lyricsResumeAppear: a 250 ms fade, rising `rise` points as it comes. */
const controlsAppear = (rise: number) => (_values: EntryAnimationsValues) => {
  "worklet";
  const timing = { duration: 250, easing: Easing.bezier(0.25, 0.1, 0.25, 1) };
  return {
    initialValues: { opacity: 0, transform: [{ translateY: rise }] },
    animations: { opacity: withTiming(1, timing), transform: [{ translateY: withTiming(0, timing) }] },
  };
};

export function LyricSyncControls({ timed, source, using, onSource, value, loaded, error, following, plain, height, playing, onResume, onResync, onNudge, onReset, onToggle }: {
  /** Untimed lyrics offer only the choice of source, as desktop's Source menu. */
  timed: boolean; source?: LyricsSource; using: LyricsSource | null; onSource: (source: LyricsSource | undefined) => void;
  value: LyricSync & { auto?: boolean }; loaded: boolean; error: string | null; following: boolean; plain: boolean; height: number; playing: boolean;
  onResume: () => void; onResync: () => Promise<void>; onNudge: (delta: number) => void; onReset: () => void; onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Steps back while the song plays, so the lyrics have the stage.
  const quiet = useSharedValue(1);
  useEffect(() => { quiet.set(withTiming(playing && !open ? 0.45 : 1, { duration: 400, easing: Easing.out(Easing.cubic) })); }, [playing, open, quiet]);
  const quietStyle = useAnimatedStyle(() => ({ opacity: quiet.get() }));
  useEffect(() => {
    if (!open) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { setOpen(false); return true; });
    return () => back.remove();
  }, [open]);
  const resync = async () => {
    setBusy(true);
    setFailure(null);
    try { await onResync(); setOpen(false); }
    catch (error) { setFailure(error instanceof Error ? error.message : "Couldn’t refresh playback. Try again."); }
    finally { setBusy(false); }
  };
  const timing = value.correctionMs === 0 ? "Original timing" : `${value.auto ? "Auto-synced · " : ""}${(Math.abs(value.correctionMs) / 1000).toFixed(1)} s ${value.correctionMs > 0 ? "earlier" : "later"}`;
  return <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
    {open && <>
      <Pressable accessibilityLabel="Close lyric timing" accessibilityRole="button" style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} />
      <Animated.View entering={controlsAppear(0)} accessibilityViewIsModal onAccessibilityEscape={() => setOpen(false)} style={styles.panel}>
        <ScrollView scrollsToTop={false} style={{ maxHeight: Math.max(120, height - 72) }} contentContainerStyle={styles.panelContent}>
          {timed && <>
          <Text style={styles.title}>Lyric timing</Text>
          <Text style={styles.detail}>{timing}</Text>
          <Touchable accessibilityRole="button" disabled={busy} onPress={() => { void resync(); }} style={styles.action}><Text style={styles.label}>{busy ? "Re-syncing…" : "Re-sync to playback"}</Text></Touchable>
          </>}
          {!plain && <>
            <View style={styles.nudges}>{[-500, -100, 100, 500].map(delta => <Touchable key={delta} accessibilityRole="button" accessibilityLabel={`Show lyrics ${Math.abs(delta) / 1000} seconds ${delta > 0 ? "earlier" : "later"}`} disabled={!loaded} onPress={() => onNudge(delta)} style={styles.nudge}><Text style={styles.label}>{delta > 0 ? "+" : "−"}{Math.abs(delta) / 1000}</Text></Touchable>)}</View>
            <Touchable accessibilityRole="button" disabled={!loaded} onPress={onReset} style={styles.action}><Text style={styles.label}>Reset timing</Text></Touchable>
          </>}
          {timed && <Touchable accessibilityRole="button" disabled={!loaded} onPress={() => { onToggle(); setOpen(false); }} style={styles.action}><Text style={styles.label}>{value.unsynced ? "Turn sync back on" : "Turn sync off for this song"}</Text></Touchable>}
          <Text style={styles.title}>Source</Text>
          {([undefined, ...lyricsSources] as const).map(option => <Touchable key={option ?? "auto"} accessibilityRole="radio" accessibilityState={{ checked: source === option }} disabled={!loaded}
            onPress={() => { onSource(option); setOpen(false); }} style={[styles.action, styles.choice, source === option && styles.chosen]}>
            <Text style={styles.label}>{option ? sourceNames[option] : "Automatic"}</Text>
            {!option && !source && using && <Text style={styles.detail}>{sourceNames[using]}</Text>}
          </Touchable>)}
          {!!(failure || error) && <Text accessibilityRole="alert" style={styles.failure}>{failure || error}</Text>}
        </ScrollView>
      </Animated.View>
    </>}
    {!plain && !following && <Animated.View entering={controlsAppear(5)} style={styles.resumeSlot} pointerEvents="box-none"><Touchable accessibilityRole="button" accessibilityLabel="Return to current lyric" scale={0.96} onPress={onResume} style={styles.resume}>{Platform.OS === "ios" && <BlurView pointerEvents="none" tint="dark" intensity={40} style={StyleSheet.absoluteFill} />}<Icon name="play" size={12} /><Text style={styles.label}>Live lyrics</Text></Touchable></Animated.View>}
    {/* The fade in and the step back while playing are separate layers, so neither undoes the other. */}
    <Animated.View entering={controlsAppear(0)} style={styles.sync}>
      <Animated.View style={quietStyle}>
        <Touchable accessibilityRole="button" accessibilityLabel={timed ? "Adjust lyric sync" : "Choose lyrics source"} accessibilityState={{ expanded: open }} hitSlop={8} scale={0.9} onPress={() => setOpen(value => !value)} style={styles.control}><Text style={styles.small}>{timed ? "Sync" : "Source"}</Text></Touchable>
      </Animated.View>
    </Animated.View>
  </View>;
}

const styles = StyleSheet.create({
  resumeSlot: { position: "absolute", bottom: 8, alignSelf: "center" },
  resume: { minHeight: 40, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: space.sm, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge, backgroundColor: Platform.OS === "ios" ? "rgba(30,30,30,0.35)" : "rgba(30,30,30,0.92)", overflow: "hidden" },
  sync: { position: "absolute", bottom: 12, right: 18 },
  control: { minHeight: 28, paddingHorizontal: 11, justifyContent: "center", borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge, backgroundColor: "rgba(30,30,30,0.6)" },
  small: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "500" },
  panel: { position: "absolute", bottom: 52, right: 14, width: 280, maxWidth: "94%", backgroundColor: "#181818", borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, borderColor: fill.faint, borderTopColor: fill.edge, overflow: "hidden" },
  panelContent: { padding: 16, gap: space.md },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.title, fontWeight: "600" },
  detail: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 17 },
  label: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.detail, fontWeight: "500" },
  action: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderRadius: radius.field, ...raised },
  choice: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  chosen: raisedStrong,
  nudges: { flexDirection: "row", gap: 6 },
  nudge: { flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 9, ...raised },
  failure: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 17 },
});
