import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Animated as RNAnimated, StyleSheet, Text, View, useAnimatedValue } from "react-native";
import Animated, { Easing, FadeIn, FadeOut, LinearTransition, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { RemoteTrack } from "../../../desktop/src/api/server";
import type { Track } from "../../../desktop/src/types/music";
import { Artwork } from "../Artwork";
import { request } from "../client";
import { pauseDownloads, resumeDownloads, stopDownloads, useDownloads, type DownloadJob } from "../downloads";
import { Icon } from "../Icons";
import { playableTrack } from "../library";
import { ListScrollbar, useScrollFrame } from "../ListScrollbar";
import { CompactBar, FrontPageScroll, PageHeader, useNavigation } from "../navigation";
import { askFirst } from "../shell/ContextMenu";
import { colors, fonts, radius, space, springs, textSize } from "../theme";
import { Touchable } from "../Touchable";

/** Rows shown at once; the rest are counted below them. */
const SHOWN = 30;
const ROW = 64;
/** The slim player's wash (Player.tsx MiniProgress): a faint lift of the ink, its leading edge fading out. */
const WASH_ALPHA = 0.15;
const WASH_EDGE = 56;
const WASH_STOPS = Array.from({ length: 9 }, (_, i) => i / 8) as unknown as readonly [number, number, ...number[]];
const WASH_FADE = WASH_STOPS.map(t => `rgba(235, 235, 235, ${Math.round(WASH_ALPHA * (1 - t * t * (3 - 2 * t)) * 1000) / 1000})`) as unknown as readonly [string, string, ...string[]];
/** Rows close up as springs, the way the queue's do. */
const CLOSE_UP = LinearTransition.springify().damping(springs.settle.damping).stiffness(springs.settle.stiffness).mass(springs.settle.mass);

/** Songs looked up once each, shared by every visit to the page. */
const known = new Map<string, Promise<Track | null>>();
function lookUp(id: string) {
  let found = known.get(id);
  if (!found) {
    const [provider, ...rest] = id.split(":");
    found = request<RemoteTrack>(`/api/providers/${encodeURIComponent(provider)}/tracks/${encodeURIComponent(rest.join(":"))}/metadata`, { timeoutMs: 10_000 })
      .then(playableTrack, () => { known.delete(id); return null; });
    known.set(id, found);
  }
  return found;
}
function useTrack(id: string) {
  const [track, setTrack] = useState<Track | null>(null);
  useEffect(() => {
    let live = true;
    void lookUp(id).then(found => { if (live) setTrack(found); });
    return () => { live = false; };
  }, [id]);
  return track;
}

/**
 * What's downloading now, one row a song: the one arriving fills with the slim player's wash,
 * and once saved it leaves, the next rising into its place at the top.
 */
export function DownloadProgressScreen() {
  const { active, jobs, paused } = useDownloads();
  const { bottomInset } = useNavigation();
  const insets = useSafeAreaInsets();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof RNAnimated.ScrollView>>(null);
  const bar = useScrollFrame();
  const server = jobs.filter(job => job.target === "server" && !job.finished);
  const songs = active?.current ? [active.current, ...active.upcoming] : [];
  const more = songs.length - SHOWN;
  return <View style={styles.screen}>
    <FrontPageScroll as={RNAnimated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen}
      contentContainerStyle={{ paddingBottom: bottomInset + 24 }} scrollEventThrottle={16}
      onScroll={RNAnimated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}>
      <PageHeader title="Downloading" subtitle={active ? `${paused ? "Paused at " : ""}${active.done + 1} of ${active.total} on this phone` : undefined} scroll={scroll} />
      {active && <View style={styles.controls}>
        <Touchable accessibilityRole="button" accessibilityLabel={paused ? "Resume downloads" : "Pause downloads"} haptic="firm" scale={0.95} onPress={paused ? resumeDownloads : pauseDownloads} style={styles.control}>
          <Icon name={paused ? "play" : "pause"} size={14} /><Text style={styles.controlLabel}>{paused ? "Resume" : "Pause"}</Text>
        </Touchable>
        <Touchable accessibilityRole="button" accessibilityLabel="Stop downloads" haptic="select" scale={0.95} style={styles.control}
          onPress={() => askFirst("Stop downloading?", "Songs already saved stay on this phone.", { label: "Stop Downloading", icon: "close", destructive: true, run: stopDownloads })}>
          <Icon name="close" size={13} /><Text style={styles.controlLabel}>Stop</Text>
        </Touchable>
      </View>}
      {server.map(job => <JobRow key={`server:${job.id}`} job={job} />)}
      {songs.slice(0, SHOWN).map((id, index) => <SongRow key={id} id={id} progress={index === 0 ? active!.progress : 0} waiting={index > 0} paused={paused} />)}
      {more > 0 && <Animated.Text layout={CLOSE_UP} style={styles.more}>{more === 1 ? "1 more song" : `${more} more songs`}</Animated.Text>}
      {!songs.length && !server.length && <Animated.Text entering={FadeIn.duration(200)} style={styles.more}>Nothing is downloading.</Animated.Text>}
    </FrontPageScroll>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Downloading" scroll={scroll} />
  </View>;
}

function SongRow({ id, progress, waiting, paused }: { id: string; progress: number; waiting: boolean; paused: boolean }) {
  const track = useTrack(id);
  return <ProgressRow progress={progress} art={<Artwork track={track} size={44} />}
    title={track?.name ?? " "} detail={waiting ? `${track?.artist ?? ""}` : `${paused ? "Paused" : `${Math.round(progress * 100)}%`} · ${track?.artist ?? ""}`} />;
}

function JobRow({ job }: { job: DownloadJob }) {
  const processed = Math.min(job.total, job.done + job.failed);
  return <ProgressRow progress={job.total ? processed / job.total : 0}
    art={<View style={styles.jobArt}><Text style={styles.jobArtText}>{Math.round(processed / Math.max(1, job.total) * 100)}%</Text></View>}
    title={`To ${job.targetName || "the server"}`} detail={`${processed} of ${job.total} songs`} />;
}

function ProgressRow({ progress, art, title, detail }: { progress: number; art: ReactNode; title: string; detail: string }) {
  const [width, setWidth] = useState(0);
  const fill = useSharedValue(progress);
  useEffect(() => {
    // Readings come every half second (downloads.ts): each eases over the time to the next.
    fill.set(withTiming(progress, { duration: 500, easing: Easing.out(Easing.quad) }));
  }, [progress, fill]);
  const washStyle = useAnimatedStyle(() => ({ transform: [{ translateX: (fill.get() - 1) * (width + WASH_EDGE) }] }));
  return <Animated.View entering={FadeIn.duration(220)} exiting={FadeOut.duration(180)} layout={CLOSE_UP}
    onLayout={event => setWidth(event.nativeEvent.layout.width)} style={styles.row}>
    <View pointerEvents="none" style={styles.washClip}>
      <Animated.View style={[styles.wash, { width: width + WASH_EDGE }, washStyle]}>
        <View style={styles.washBody} />
        <LinearGradient colors={WASH_FADE} locations={WASH_STOPS} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }} style={styles.washEdge} />
      </Animated.View>
    </View>
    {art}
    <View style={styles.text}>
      <Text numberOfLines={1} style={styles.title}>{title}</Text>
      <Text numberOfLines={1} style={styles.detail}>{detail}</Text>
    </View>
  </Animated.View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  // As a collection's Shuffle button (TrackListScreen).
  controls: { flexDirection: "row", gap: 10, paddingHorizontal: 20, paddingTop: space.xs, paddingBottom: space.lg },
  control: { flex: 1, height: 48, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, borderRadius: radius.pill, borderWidth: 1, borderColor: "rgba(255, 255, 255, 0.35)" },
  controlLabel: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row, fontWeight: "600" },
  row: { height: ROW, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, overflow: "hidden" },
  washClip: { ...StyleSheet.absoluteFill, overflow: "hidden" },
  wash: { position: "absolute", left: 0, top: 0, bottom: 0, flexDirection: "row" },
  washBody: { flex: 1, backgroundColor: `rgba(235, 235, 235, ${WASH_ALPHA})` },
  washEdge: { width: WASH_EDGE },
  text: { flex: 1, minWidth: 0 },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row, fontWeight: "500" },
  detail: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 2, fontVariant: ["tabular-nums"] },
  jobArt: { width: 44, height: 44, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255, 255, 255, 0.07)" },
  jobArtText: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  more: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, paddingHorizontal: space.lg, paddingVertical: space.md },
});
