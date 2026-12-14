import { useMemo, useRef, useState, type ComponentRef } from "react";
import { Animated, ScrollView, StyleSheet, Text, View, useAnimatedValue, type GestureResponderEvent } from "react-native";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { formatTotalDuration } from "../../desktop/src/utils/totalDuration";
import { listenedFigure, listeningChange, listeningStats, plural, timeframes, type ListeningStats, type Timeframe } from "../../desktop/src/utils/listeningStats";
import type { Track } from "../../desktop/src/types/music";
import { thumbnailArtwork } from "./client";
import { useLibrary } from "./library";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { CompactBar, FrontPageScroll, PageHeader, useNavigation } from "./navigation";
import { CardArt } from "./screens/Cards";
import { Segmented } from "./shell/Segmented";
import { colors, fill, fonts, haptic, radius, space, textSize } from "./theme";

/** Fades the spotlight's glow into the card, eased so it has no edge. */
const GLOW_FADE = ["rgba(18,18,18,0.05)", "rgba(18,18,18,0.2)", "rgba(18,18,18,0.45)", "rgba(18,18,18,0.7)", "rgba(18,18,18,0.86)", "rgba(18,18,18,0.92)"] as const;
const GLOW_STOPS = [0, 0.2, 0.42, 0.64, 0.84, 1] as const;

/** Desktop's Listening Stats (`desktop/src/components/ListeningStats.tsx`), from the same shared history. */
export function StatsScreen() {
  const { bottomInset } = useNavigation();
  const library = useLibrary();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const [timeframe, setTimeframe] = useState<Timeframe>("month");
  // Ranges end when the page opened.
  const [now] = useState(Date.now);
  const stats = useMemo(() => listeningStats(library.history, timeframe, now), [library.history, timeframe, now]);
  const period = timeframes.find(option => option.value === timeframe)!;
  const figure = listenedFigure(stats.seconds);
  const change = listeningChange(stats);
  const [topTrack] = stats.tracks;
  const [topArtist] = stats.artists;
  return <View style={styles.screen}>
    <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
      <PageHeader title="Listening Stats" scroll={scroll} />
      <Segmented<Timeframe> label="Timeframe" value={timeframe} items={timeframes} onChange={setTimeframe} />
      <View style={styles.body}>
        <View accessible accessibilityLabel={`Time listened ${period.period}: ${figure.value} ${figure.unit}${change ? `, ${change.label} versus ${period.before}` : ""}`} style={styles.hero}>
          <Text style={styles.heroLabel}>Time listened {period.period}</Text>
          <Text style={styles.heroFigure}><Text style={styles.heroValue}>{figure.value}</Text> {figure.unit}</Text>
          {change && <View style={styles.change}><Text style={[styles.changeValue, change.change > 0 && styles.changeUp]}>{change.label} <Text style={styles.changeWhen}>vs. {period.before}</Text></Text></View>}
        </View>
        <View style={styles.figures}>
          {([["Plays", stats.plays], ["Songs", stats.songCount], ["Artists", stats.artistCount]] as const).map(([label, value], index) => (
            <View key={label} accessible accessibilityLabel={`${label}: ${value}`} style={[styles.figure, index > 0 && styles.figureRule]}>
              <Text style={styles.figureLabel}>{label}</Text>
              <Text style={styles.figureValue}>{value.toLocaleString()}</Text>
            </View>
          ))}
        </View>
        {stats.activity.length > 1 && <Activity activity={stats.activity} />}
        {topTrack && <Spotlight kicker="On repeat" name={topTrack.track.name} detail={topTrack.track.artist} plays={topTrack.plays} track={topTrack.track} />}
        {topArtist && <Spotlight kicker="Top artist" name={topArtist.name} detail={formatTotalDuration(topArtist.seconds)} plays={topArtist.plays} track={topArtist.track} image={topArtist.imageUrl} round />}
        <TopList title="Top Songs" rows={stats.tracks.map(({ track, plays }) => ({ key: track.globalId, image: thumbnailArtwork(track), name: track.name, detail: track.artist, plays }))} />
        <TopList title="Top Artists" round rows={stats.artists.map(artist => ({ key: artist.name, image: artist.imageUrl ?? thumbnailArtwork(artist.track), name: artist.name, detail: formatTotalDuration(artist.seconds), plays: artist.plays }))} />
        <Text accessibilityRole="header" style={styles.section}>Top Albums</Text>
        {stats.albums.length === 0 ? <Text style={styles.empty}>Nothing yet.</Text> : <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.shelf} contentContainerStyle={styles.shelfContent}>
          {stats.albums.map((album, index) => <View key={`${album.track.globalId}:album`} accessible accessibilityLabel={`${index + 1}. ${album.name}, ${plural(album.plays, "play")}`} style={styles.album}>
            <View>
              <CardArt image={thumbnailArtwork(album.track)} size={128} />
              <Text style={styles.albumRank}>{index + 1}</Text>
            </View>
            <Text numberOfLines={1} style={styles.albumName}>{album.name}</Text>
            <Text numberOfLines={1} style={styles.detail}>{album.track.albumArtists[0]?.name ?? album.track.artist} · {plural(album.plays, "play")}</Text>
          </View>)}
        </ScrollView>}
        <Text accessibilityRole="header" style={styles.section}>Genres</Text>
        {stats.genres.length === 0 ? <Text style={styles.empty}>No genre information for these plays.</Text> : <View style={styles.card}>
          {stats.genres.map(genre => <View key={genre.name} accessible accessibilityLabel={`${genre.name}, ${Math.round(genre.share * 100)} percent`} style={styles.genre}>
            <View style={styles.genreText}>
              <Text numberOfLines={1} style={styles.genreName}>{genre.name}</Text>
              <Text style={styles.share}>{Math.round(genre.share * 100)}%</Text>
            </View>
            <View style={styles.genreTrack}><View style={[styles.genreBar, { width: `${genre.share * 100}%` }]} /></View>
          </View>)}
        </View>}
      </View>
    </FrontPageScroll>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Listening Stats" scroll={scroll} />
  </View>;
}

/** Plays over the period as columns; touching one reads it out above the chart. */
function Activity({ activity }: { activity: ListeningStats["activity"] }) {
  const [touched, setTouched] = useState<number | null>(null);
  const width = useRef(1);
  const busiest = activity.reduce((best, slot, index) => slot.plays > activity[best].plays ? index : best, 0);
  const most = activity[busiest].plays;
  const shown = activity[touched ?? busiest];
  const middle = activity[Math.floor((activity.length - 1) / 2)];
  const point = (event: GestureResponderEvent) => {
    const index = Math.min(activity.length - 1, Math.max(0, Math.floor(event.nativeEvent.locationX / width.current * activity.length)));
    if (index !== touched) { haptic.tick(); setTouched(index); }
  };
  return <>
    <View style={styles.sectionRow}>
      <Text accessibilityRole="header" style={[styles.section, styles.sectionInRow]}>Activity</Text>
      {most > 0 && <Text accessibilityLiveRegion="polite" style={styles.readout}>
        {touched === null ? <>Busiest <Text style={styles.readoutWhen}>{shown.label}</Text></> : shown.label}  <Text style={styles.readoutValue}>{plural(shown.plays, "play")}</Text>
      </Text>}
    </View>
    {most === 0 ? <Text style={styles.empty}>No plays in this period.</Text> : <View style={styles.card}>
      <View accessible accessibilityRole="image" accessibilityLabel={`Plays over time. Busiest: ${activity[busiest].label}, ${plural(most, "play")}.`}
        style={styles.chart} onLayout={event => { width.current = Math.max(1, event.nativeEvent.layout.width); }}
        onStartShouldSetResponder={() => true} onResponderGrant={point} onResponderMove={point}
        onResponderRelease={() => setTouched(null)} onResponderTerminate={() => setTouched(null)}>
        {activity.map((slot, index) => {
          const lit = touched === null ? index === busiest : index === touched;
          return <View key={index} style={styles.slot}>
            <View style={[styles.column, { height: `${(slot.plays / most) * 100}%` }, slot.plays === 0 && styles.columnEmpty, lit && styles.columnLit]} />
          </View>;
        })}
      </View>
      <View style={styles.axis}>
        <Text style={styles.axisLabel}>{activity[0].label}</Text>
        {activity.length > 4 && <Text style={styles.axisLabel}>{middle.label}</Text>}
        <Text style={styles.axisLabel}>{activity[activity.length - 1].label}</Text>
      </View>
    </View>}
  </>;
}

/** The period's favourite, large, over a glow of its own artwork. */
function Spotlight({ kicker, name, detail, plays, track, image, round = false }: {
  kicker: string; name: string; detail: string; plays: number; track: Track; image?: string | null; round?: boolean;
}) {
  const source = image ?? thumbnailArtwork(track);
  return <View accessible accessibilityLabel={`${kicker}: ${name}, ${detail}, ${plural(plays, "play")}`} style={[styles.card, styles.spotlight]}>
    {source && <Image source={source} blurRadius={40} contentFit="cover" cachePolicy="memory-disk" transition={0} style={[StyleSheet.absoluteFill, styles.glow]} />}
    <LinearGradient colors={GLOW_FADE} locations={GLOW_STOPS} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }} style={StyleSheet.absoluteFill} />
    <CardArt image={source} size={96} round={round} label={name} />
    <View style={styles.spotlightText}>
      <Text style={styles.kicker}>{kicker.toUpperCase()}</Text>
      <Text numberOfLines={2} style={styles.spotlightName}>{name}</Text>
      <Text numberOfLines={1} style={styles.spotlightDetail}>{detail}</Text>
      <Text style={styles.detail}>{plural(plays, "play")}</Text>
    </View>
  </View>;
}

function TopList({ title, rows, round = false }: { title: string; rows: { key: string; image: string | null; name: string; detail: string; plays: number }[]; round?: boolean }) {
  const most = rows[0]?.plays ?? 1;
  return <>
    <Text accessibilityRole="header" style={styles.section}>{title}</Text>
    {rows.length === 0 ? <Text style={styles.empty}>Nothing yet.</Text> : <View style={styles.card}>
      {rows.map((row, index) => <View key={row.key} accessible accessibilityLabel={`${index + 1}. ${row.name}, ${row.detail}, ${plural(row.plays, "play")}`} style={styles.row}>
        <Text style={[styles.rank, index === 0 && styles.rankFirst]}>{index + 1}</Text>
        <CardArt image={row.image} size={44} round={round} label={row.name} />
        <View style={styles.rowText}>
          <Text numberOfLines={1} style={styles.rowName}>{row.name}</Text>
          <Text numberOfLines={1} style={styles.detail}>{row.detail}</Text>
          <View style={styles.shareTrack}><View style={[styles.shareBar, { width: `${(row.plays / most) * 100}%` }]} /></View>
        </View>
        <Text style={styles.share}>{row.plays.toLocaleString()}</Text>
      </View>)}
    </View>}
  </>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  body: { paddingHorizontal: 20 },
  hero: { marginTop: space.xxl, gap: space.xs },
  heroLabel: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small },
  heroFigure: { color: colors.secondary, fontFamily: fonts.serif, fontSize: 24 },
  heroValue: { color: colors.text, fontFamily: fonts.serif, fontSize: 72, fontWeight: "500", letterSpacing: -2, fontVariant: ["tabular-nums", "lining-nums"] },
  change: { alignSelf: "flex-start", marginTop: space.xs, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: colors.selected },
  changeValue: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  changeUp: { color: colors.accent },
  changeWhen: { color: colors.muted, fontWeight: "400" },
  figures: { flexDirection: "row", marginTop: space.xxl },
  figure: { flex: 1, gap: 2 },
  figureRule: { paddingLeft: space.lg, borderLeftColor: colors.line, borderLeftWidth: StyleSheet.hairlineWidth },
  figureLabel: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  figureValue: { color: colors.text, fontFamily: fonts.serif, fontSize: textSize.display, fontVariant: ["tabular-nums", "lining-nums"] },
  section: { color: colors.text, fontFamily: fonts.sans, fontSize: 18, fontWeight: "600", marginTop: 28, marginBottom: 12 },
  sectionRow: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.md, marginTop: 28, marginBottom: 12 },
  sectionInRow: { marginTop: 0, marginBottom: 0 },
  readout: { flexShrink: 1, color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, fontVariant: ["tabular-nums"], textAlign: "right" },
  readoutWhen: { color: colors.secondary },
  readoutValue: { color: colors.text, fontWeight: "600" },
  card: { backgroundColor: colors.raised, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: "continuous", padding: space.lg, overflow: "hidden" },
  chart: { flexDirection: "row", alignItems: "stretch", gap: 2, height: 132, borderBottomColor: colors.line, borderBottomWidth: StyleSheet.hairlineWidth },
  slot: { flex: 1, justifyContent: "flex-end", alignItems: "center" },
  column: { width: "100%", maxWidth: 14, minHeight: 2, borderTopLeftRadius: 4, borderTopRightRadius: 4, backgroundColor: "rgba(235, 235, 235, 0.42)" },
  columnEmpty: { backgroundColor: fill.card },
  columnLit: { backgroundColor: colors.text },
  axis: { flexDirection: "row", justifyContent: "space-between", marginTop: space.sm },
  axisLabel: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption },
  spotlight: { flexDirection: "row", alignItems: "center", gap: space.lg, marginTop: space.lg, padding: space.xl },
  glow: { opacity: 0.55, transform: [{ scale: 1.6 }] },
  spotlightText: { flex: 1, gap: 3 },
  kicker: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.micro, fontWeight: "600", letterSpacing: 0.7 },
  spotlightName: { color: colors.text, fontFamily: fonts.serif, fontSize: 24, fontWeight: "500", lineHeight: 28, letterSpacing: -0.3 },
  spotlightDetail: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.small },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: 6 },
  rank: { width: 22, color: colors.muted, fontFamily: fonts.serif, fontSize: textSize.heading, textAlign: "right", fontVariant: ["tabular-nums", "lining-nums"] },
  rankFirst: { color: colors.text },
  rowText: { flex: 1, minWidth: 0 },
  rowName: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.row },
  detail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 2 },
  shareTrack: { height: 2, marginTop: 6, borderRadius: 1, backgroundColor: fill.card },
  shareBar: { height: 2, borderRadius: 1, backgroundColor: "rgba(235, 235, 235, 0.4)" },
  share: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.small, fontVariant: ["tabular-nums"] },
  shelf: { marginHorizontal: -20 },
  shelfContent: { paddingHorizontal: 20, gap: space.md },
  album: { width: 128, gap: 2 },
  albumRank: { position: "absolute", left: 8, bottom: 4, color: colors.text, fontFamily: fonts.serif, fontSize: textSize.display, textShadowColor: "rgba(0,0,0,0.6)", textShadowRadius: 12 },
  albumName: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, marginTop: space.sm },
  genre: { paddingVertical: 7 },
  genreText: { flexDirection: "row", justifyContent: "space-between", gap: space.md, marginBottom: 6 },
  genreName: { flex: 1, color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, textTransform: "capitalize" },
  genreTrack: { height: 6, borderRadius: 3, backgroundColor: fill.card, overflow: "hidden" },
  genreBar: { height: 6, borderRadius: 3, backgroundColor: colors.accent },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small },
});
