import { Image } from "expo-image";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Animated, FlatList, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent } from "react-native";
import { GestureDetector, ScrollView, usePanGesture } from "react-native-gesture-handler";
import Reanimated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { usePageGesture } from "../shell/gestures";
import { noteScroll } from "../shell/scrolling";
import { FrontPageScroll } from "../navigation";
import { ListScrollbar, useScrollFrame } from "../ListScrollbar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, fonts, space, textSize } from "../theme";
import { LiftHold, STICKER_PAD, type Lifted } from "../shell/ContextMenu";
import { MENU_DELAY_MS, ShapeHighlight, raiseOrder, useHoldCharge } from "../reorder";
import { HOLD_MS, Touchable } from "../Touchable";
import { Icon, type IconName } from "../Icons";
import { claimTouch, noClaim, type TouchClaim } from "../shell/touches";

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
  /** Held: the card is picked up and `lift` is what the menu floats above the screen. */
  onLongPress?(lift: Lifted): void;
};

/** A cover, or desktop's four-cover mosaic. */
export function CardArt({ image, images, size, round = false, label, icon, fill = false }: { image: string | null; images?: string[]; size: number; round?: boolean; label?: string; icon?: IconName; /** Fills its parent, which clips and rounds it (a lifted card's art as it resizes). */ fill?: boolean }) {
  const frame = fill ? styles.fill : { width: size, height: size, borderRadius: round ? size / 2 : Math.max(8, size / 14) };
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
  // Clipped by a plain view rather than the image's own corners: an image's rounding is lost at one corner while its card is scaled up for a hold.
  return <View style={[styles.image, frame, !source && styles.emptyArt]}>
    <Image source={source || placeholder} contentFit={source ? "cover" : "contain"} enforceEarlyResizing cachePolicy="disk" transition={0} style={StyleSheet.absoluteFill} />
  </View>;
}

function CardView({ card, width, moving }: { card: Card; width: number; moving?: () => boolean }) {
  const caption = <>
    <Text numberOfLines={1} style={[styles.title, card.round && styles.centered]}>{card.title}</Text>
    {card.subtitle && <Text numberOfLines={1} style={[styles.subtitle, card.round && styles.centered]}>{card.subtitle}</Text>}
  </>;
  const art = { height: width, radius: card.round ? width / 2 : Math.max(8, width / 14),
    cover: <CardArt image={card.image} images={card.images} size={width} round={card.round} label={card.title} icon={card.icon} fill />, caption };
  const body = <>
    <CardArt image={card.image} images={card.images} size={width} round={card.round} label={card.title} icon={card.icon} />
    {caption}
  </>;
  // Caught while its row is still moving, the press never registers (the row takes the touch), so a longer hold lifts it instead.
  const lifter = useRef<(() => void) | null>(null);
  const hold = useHoldCharge({ moving, onCatch: () => lifter.current?.() });
  // The whole card's height (art and caption), for the sticker its hold highlight becomes.
  const [height, setHeight] = useState(width);
  const { onLongPress } = card;
  // Held, it pops up and waits the beat a row waits for a drag before its menu opens (letting go opens it at once).
  const menuWait = useRef<{ timer: ReturnType<typeof setTimeout>; open: () => void } | null>(null);
  const openNow = () => { const wait = menuWait.current; if (!wait) return; clearTimeout(wait.timer); wait.open(); };
  const cancelWait = () => { if (menuWait.current) clearTimeout(menuWait.current.timer); menuWait.current = null; };
  useEffect(() => cancelWait, []);
  /** The finger is still on the card: the hold's measuring is async, and may land after it lets go. */
  const down = useRef(false);
  /** This touch's finger (see touches.ts): a second finger, or two landing together, never lifts the card. */
  const claim = useRef<TouchClaim>(noClaim);
  useEffect(() => () => claim.current.release(), []);
  const handlers = onLongPress ? {
    ...hold.handlers,
    onTouchStart: (event: GestureResponderEvent) => {
      claim.current.release();
      claim.current = claimTouch(event.nativeEvent.pageX, event.nativeEvent.pageY, () => { hold.handlers.onTouchCancel(); cancelWait(); });
      if (!claim.current.ok) return;
      down.current = true;
      hold.handlers.onTouchStart(event);
    },
    onTouchEnd: () => { claim.current.release(); down.current = false; hold.handlers.onTouchEnd(); openNow(); },
    onTouchCancel: () => { claim.current.release(); down.current = false; hold.handlers.onTouchCancel(); cancelWait(); },
  } : null;
  // Once it's held, the finger is the card's: moving it scrolls neither the row nor the page behind the menu.
  // The touch itself stays with the card's Touchable, whose hold opens the menu.
  const keep = usePanGesture({ enabled: !!onLongPress, activateAfterLongPress: HOLD_MS, cancelsJSResponder: false });
  return (
    <GestureDetector gesture={keep}>
    <Reanimated.View {...handlers} onLayout={event => setHeight(event.nativeEvent.layout.height)} style={[{ width }, hold.lift]}>
    <LiftHold style={{ width }} charge={hold.charge} holdRef={lifter} allow={() => claim.current.ok}
      behind={<View pointerEvents="none" style={styles.sticker}><ShapeHighlight charge={hold.charge} width={width + STICKER_PAD * 2} height={height + STICKER_PAD * 2} corner={art.radius + STICKER_PAD} reach={CARD_REACH} /></View>} art={art} copy={() => <View style={{ width }}>{body}</View>} onHold={onLongPress && (lift => {
        hold.held();
        cancelWait();
        const open = () => { menuWait.current = null; onLongPress(lift); };
        if (!down.current) { open(); return; }
        menuWait.current = { timer: setTimeout(open, MENU_DELAY_MS), open };
      })}>
      <Touchable accessibilityRole="button" accessibilityLabel={[card.title, card.subtitle].filter(Boolean).join(", ")} scale={0.94} haptic="select"
        onPress={card.onPress} style={{ width }} liftShape={art} liftShadow={false} sinkOnHold={false}>
        {body}
      </Touchable>
    </LiftHold>
    </Reanimated.View>
    </GestureDetector>
  );
}

const CARD = 144;
/** How far a held card's glow starts past its sticker; the row leaves room for both above and below, so neither is cut off. */
const CARD_REACH = 24;
const HOLD_ROOM = STICKER_PAD + CARD_REACH;
const GAP = 14;

/**
 * A titled, sideways-scrolling row, as desktop's home sections. It snaps card by card, and a
 * swipe on it moves the row, not the tab.
 */
export function CardRow({ title, cards, empty, size = CARD }: { title: string; cards: Card[]; empty?: string; size?: number }) {
  const page = usePageGesture();
  // Over the sections around it from its first touch, so a held card's highlight isn't drawn under the next one.
  const order = useSharedValue(0);
  const lift = useAnimatedStyle(() => ({ zIndex: order.get() }));
  /** When the row last moved, so a touch can tell it caught the row moving. */
  const movedAt = useSharedValue(0);
  const moving = useCallback(() => Date.now() - movedAt.get() < 100, [movedAt]);
  return (
    <Reanimated.View onTouchStart={() => order.set(raiseOrder())} style={[styles.section, lift]}>
      <Text accessibilityRole="header" style={styles.heading}>{title}</Text>
      {cards.length ? <ScrollView horizontal scrollsToTop={false} block={page ?? undefined} showsHorizontalScrollIndicator={false} decelerationRate="fast" snapToInterval={size + GAP} snapToAlignment="start" onScroll={() => { movedAt.set(Date.now()); noteScroll(); }} scrollEventThrottle={16} style={styles.rowScroll} contentContainerStyle={styles.row}>
        {cards.map(card => <CardView key={card.key} card={card} width={size} moving={moving} />)}
      </ScrollView> : empty ? <Text style={styles.empty}>{empty}</Text> : null}
    </Reanimated.View>
  );
}

/** Two columns of cards, for library artists and albums. */
export function CardGrid({ cards, header, bottomInset, scroll }: { cards: Card[]; header?: ReactElement; bottomInset: number; scroll: Animated.Value }) {
  const { width } = useWindowDimensions();
  const size = (width - 20 * 2 - 16) / 2;
  const list = useRef<FlatList<Card>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  return <View style={styles.grid}>
    <FrontPageScroll
      as={Animated.FlatList<Card>}
      list={list}
      showsVerticalScrollIndicator={false}
      onLayout={bar.onLayout}
      onContentSizeChange={bar.onContentSizeChange}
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
  sticker: { position: "absolute", top: -STICKER_PAD, left: -STICKER_PAD },
  section: { paddingTop: 22 },
  grid: { flex: 1 },
  heading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 20, paddingBottom: 12 },
  row: { gap: GAP, paddingHorizontal: 20, paddingVertical: HOLD_ROOM },
  // Room above and below for a held card's sticker and glow, taken back so the row lays out as before.
  // Not clipped either (iOS): the glow's blurred edge runs on past that room.
  rowScroll: { marginVertical: -HOLD_ROOM, overflow: "visible" },
  gridRow: { gap: space.lg, marginBottom: 20 },
  image: { backgroundColor: colors.raised, borderCurve: "continuous", overflow: "hidden" },
  // The placeholder is black on black; a hairline keeps it reading as a tile.
  emptyArt: { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  initialFrame: { alignItems: "center", justifyContent: "center" },
  initial: { color: colors.secondary, fontFamily: fonts.serif, fontWeight: "500" },
  gridHeader: { marginHorizontal: -20 },
  mosaic: { flexDirection: "row", flexWrap: "wrap" },
  fill: { width: "100%", height: "100%" },
  tile: { width: "50%", height: "50%" },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, fontWeight: "500", marginTop: 8 },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption, marginTop: 3 },
  centered: { textAlign: "center" },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingHorizontal: 20 },
});
