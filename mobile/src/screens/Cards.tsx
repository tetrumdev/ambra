import { Image } from "expo-image";
import { useRef, type ReactElement } from "react";
import { Animated, FlatList, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import { usePageGesture } from "../shell/gestures";
import { useFrontPageScroll } from "../navigation";
import { ListScrollbar, useScrollFrame } from "../ListScrollbar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, fonts, space, textSize } from "../theme";
import { Touchable, anchorOf, type Anchor } from "../Touchable";
import { Icon, type IconName } from "../Icons";

const placeholder = require("../../assets/ambra.png");

export type Card = {
  key: string;
  title: string;
  subtitle?: string;
  image: string | null;
  /** Up to four covers, shown as desktop's playlist mosaic when there's no single image. */
  images?: string[];
  round?: boolean;
  /** Drawn on an empty tile when there is no cover, such as a service's logo. */
  icon?: IconName;
  onPress(): void;
  onLongPress?(anchor: Anchor): void;
};

/** A cover, or desktop's four-cover mosaic. */
export function CardArt({ image, images, size, round = false, label, icon }: { image: string | null; images?: string[]; size: number; round?: boolean; label?: string; icon?: IconName }) {
  const frame = { width: size, height: size, borderRadius: round ? size / 2 : Math.max(8, size / 14) };
  if (!image && images && images.length >= 4) {
    return <View style={[styles.image, styles.mosaic, frame]}>
      {images.slice(0, 4).map(url => <Image key={url} source={url} contentFit="cover" enforceEarlyResizing cachePolicy="disk" transition={0} style={styles.tile} />)}
    </View>;
  }
  const source = image ?? images?.[0] ?? null;
  // A portrait-less artist gets their initial; the wordmark crowds a circle.
  const initial = !source && round ? label?.trim().charAt(0).toUpperCase() : undefined;
  if (!source && icon) return <View style={[styles.image, styles.emptyArt, styles.initialFrame, frame]}><Icon name={icon} size={Math.round(size * (size > 64 ? 0.28 : 0.4))} color={colors.secondary} /></View>;
  if (initial) return <View style={[styles.image, styles.emptyArt, styles.initialFrame, frame]}><Text style={[styles.initial, { fontSize: size * 0.38 }]}>{initial}</Text></View>;
  return <Image source={source || placeholder} contentFit={source ? "cover" : "contain"} enforceEarlyResizing cachePolicy="disk" transition={0} style={[styles.image, frame, !source && styles.emptyArt]} />;
}

function CardView({ card, width }: { card: Card; width: number }) {
  return (
    <Touchable accessibilityRole="button" accessibilityLabel={[card.title, card.subtitle].filter(Boolean).join(", ")} scale={0.94} haptic="select"
      onPress={card.onPress} onLongPress={card.onLongPress && (event => card.onLongPress!(anchorOf(event)))} style={{ width }}
      liftShape={{ height: width, radius: card.round ? width / 2 : Math.max(8, width / 14) }}>
      <CardArt image={card.image} images={card.images} size={width} round={card.round} label={card.title} icon={card.icon} />
      <Text numberOfLines={1} style={[styles.title, card.round && styles.centered]}>{card.title}</Text>
      {card.subtitle && <Text numberOfLines={1} style={[styles.subtitle, card.round && styles.centered]}>{card.subtitle}</Text>}
    </Touchable>
  );
}

const CARD = 144;
const GAP = 14;

/**
 * A titled, sideways-scrolling row, as desktop's home sections. It snaps card by card, and a
 * swipe on it moves the row, not the tab.
 */
export function CardRow({ title, cards, empty, size = CARD }: { title: string; cards: Card[]; empty?: string; size?: number }) {
  const page = usePageGesture();
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={styles.heading}>{title}</Text>
      {cards.length ? <ScrollView horizontal scrollsToTop={false} block={page ?? undefined} showsHorizontalScrollIndicator={false} decelerationRate="fast" snapToInterval={size + GAP} snapToAlignment="start" contentContainerStyle={styles.row}>
        {cards.map(card => <CardView key={card.key} card={card} width={size} />)}
      </ScrollView> : empty ? <Text style={styles.empty}>{empty}</Text> : null}
    </View>
  );
}

/** Two columns of cards, for library artists and albums. */
export function CardGrid({ cards, header, bottomInset, scroll }: { cards: Card[]; header?: ReactElement; bottomInset: number; scroll: Animated.Value }) {
  const { width } = useWindowDimensions();
  const size = (width - 20 * 2 - 16) / 2;
  const list = useRef<FlatList<Card>>(null);
  const front = useFrontPageScroll(list);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  return <View style={styles.grid}>
    <Animated.FlatList
      ref={list}
      showsVerticalScrollIndicator={false}
      onLayout={bar.onLayout}
      onContentSizeChange={bar.onContentSizeChange}
      scrollsToTop={front}
      data={cards}
      keyExtractor={card => card.key}
      numColumns={2}
      columnWrapperStyle={styles.gridRow}
      contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: bottomInset + 24 }}
      initialNumToRender={10}
      maxToRenderPerBatch={8}
      windowSize={5}
      onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })}
      scrollEventThrottle={16}
      ListHeaderComponent={header}
      // The page header brings its own side inset.
      ListHeaderComponentStyle={styles.gridHeader}
      renderItem={({ item }) => <CardView card={item} width={size} />}
    />
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
  </View>;
}

const styles = StyleSheet.create({
  section: { paddingTop: 22 },
  grid: { flex: 1 },
  heading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 20, paddingBottom: 12 },
  row: { gap: GAP, paddingHorizontal: 20 },
  gridRow: { gap: space.lg, marginBottom: 20 },
  image: { backgroundColor: colors.raised, borderCurve: "continuous", overflow: "hidden" },
  // The placeholder is black on black; a hairline keeps it reading as a tile.
  emptyArt: { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  initialFrame: { alignItems: "center", justifyContent: "center" },
  initial: { color: colors.secondary, fontFamily: fonts.serif, fontWeight: "500" },
  gridHeader: { marginHorizontal: -20 },
  mosaic: { flexDirection: "row", flexWrap: "wrap" },
  tile: { width: "50%", height: "50%" },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "500", marginTop: 8 },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption, marginTop: 3 },
  centered: { textAlign: "center" },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingHorizontal: 20 },
});
