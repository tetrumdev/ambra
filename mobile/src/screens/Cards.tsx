import { Image, type ImageProps } from "expo-image";
import { memo, useCallback, useContext, useEffect, useRef, type ComponentRef, type ReactElement } from "react";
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
import { ShapeHighlight, raiseOrder, useHoldCharge } from "../reorder";
import { MENU_HOLD_MS, PRESS_DELAY_MS, Touchable } from "../Touchable";
import { Icon, type IconName } from "../Icons";
import { LiftedArtworkContext } from "../Artwork";
import { Arriving, ArrivingCard, ROW_TURN_MS, useArrival, useAwaitedCover } from "../shell/arrival";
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

/** A card's image; the logo stays up at launch until the ones it uncovers have loaded. */
function CoverImage(props: ImageProps) {
  const loaded = useAwaitedCover();
  return <Image {...props} onLoad={loaded} onError={loaded} />;
}

/** A cover, or desktop's four-cover mosaic. */
export function CardArt({ image, images, size, round = false, label, icon, fill = false }: { image: string | null; images?: string[]; size: number; round?: boolean; label?: string; icon?: IconName; /** Fills its parent, which clips and rounds it (a lifted card's art as it resizes). */ fill?: boolean }) {
  const lifted = useContext(LiftedArtworkContext);
  const frame = fill ? styles.fill : { width: size, height: size, borderRadius: round ? size / 2 : Math.max(8, size / 14) };
  if (!image && images && images.length >= 4) {
    return <View style={[styles.image, styles.mosaic, frame]}>
      {images.slice(0, 4).map(url => <CoverImage key={url} source={url} contentFit="cover" enforceEarlyResizing={!lifted} allowDownscaling={!lifted} cachePolicy="memory-disk" transition={0} style={styles.tile} />)}
    </View>;
  }
  const source = image ?? images?.[0] ?? null;
  // A portrait-less artist gets their initial; the wordmark crowds a circle.
  const initial = !source && round ? label?.trim().charAt(0).toUpperCase() : undefined;
  if (!source && icon) return <View style={[styles.image, styles.emptyArt, styles.initialFrame, frame]}><Icon name={icon} size={Math.round(size * (size > 64 ? 0.28 : 0.4))} color={colors.secondary} /></View>;
  if (initial) return <View style={[styles.image, styles.emptyArt, styles.initialFrame, frame]}><Text style={[styles.initial, { fontSize: size * 0.38 }]}>{initial}</Text></View>;
  // Clipped by a plain view rather than the image's own corners: an image's rounding is lost at one corner while its card is scaled up for a hold.
  return <View style={[styles.image, frame, !source && styles.emptyArt]}>
    <CoverImage source={source || placeholder} contentFit={source ? "cover" : "contain"} enforceEarlyResizing={!lifted} allowDownscaling={!lifted} cachePolicy="memory-disk" transition={0} style={StyleSheet.absoluteFill} />
  </View>;
}

// Memoized: a grid re-renders every drawn cell as each batch of rows arrives.
const CardView = memo(function CardView({ card, width, moving }: { card: Card; width: number; moving?: () => boolean }) {
  // Always as tall as a two-line title and its subtitle, so a row's (or grid's) cards stay aligned however their titles wrap.
  const caption = <View style={styles.caption}>
    <Text numberOfLines={2} style={[styles.title, card.round && styles.centered]}>{card.title}</Text>
    {card.subtitle && <Text numberOfLines={1} style={[styles.subtitle, card.round && styles.centered]}>{card.subtitle}</Text>}
  </View>;
  const art = { height: width, radius: card.round ? width / 2 : Math.max(8, width / 14),
    cover: <CardArt image={card.image} images={card.images} size={width} round={card.round} label={card.title} icon={card.icon} fill />, caption };
  const body = <>
    <CardArt image={card.image} images={card.images} size={width} round={card.round} label={card.title} icon={card.icon} />
    {caption}
  </>;
  // Caught while its row is still moving, the press never registers (the row takes the touch), so the touch handler uses the same deadline.
  const lifter = useRef<(() => boolean) | null>(null);
  const hold = useHoldCharge({ moving, onCatch: () => lifter.current?.() });
  const { onLongPress } = card;
  /** This touch's finger (see touches.ts): a second finger, or two landing together, never lifts the card. */
  const claim = useRef<TouchClaim>(noClaim);
  useEffect(() => () => claim.current.release(), []);
  const handlers = onLongPress ? {
    ...hold.handlers,
    onTouchStart: (event: GestureResponderEvent) => {
      claim.current.release();
      claim.current = claimTouch(event.nativeEvent.pageX, event.nativeEvent.pageY, hold.handlers.onTouchCancel);
      if (!claim.current.ok) return;
      hold.handlers.onTouchStart(event);
    },
    onTouchEnd: () => { claim.current.release(); hold.handlers.onTouchEnd(); },
    onTouchCancel: () => { claim.current.release(); hold.handlers.onTouchCancel(); },
  } : null;
  // Once it's held, the finger is the card's: moving it scrolls neither the row nor the page behind the menu.
  // The touch itself stays with the card's Touchable, whose hold opens the menu.
  const keep = usePanGesture({ enabled: !!onLongPress, activateAfterLongPress: MENU_HOLD_MS, cancelsJSResponder: false });
  return (
    <GestureDetector gesture={keep}>
    <Reanimated.View {...handlers} style={[{ width }, hold.lift]}>
    <LiftHold style={{ width }} charge={hold.charge} holdRef={lifter} allow={() => claim.current.ok && hold.take()}
      behind={<View pointerEvents="none" style={styles.sticker}><ShapeHighlight charge={hold.charge} corner={art.radius + STICKER_PAD} /></View>} art={art} copy={() => <View style={{ width }}>{body}</View>} onHold={onLongPress}>
      <Touchable accessibilityRole="button" accessibilityLabel={[card.title, card.subtitle].filter(Boolean).join(", ")} scale={0.94} haptic="select"
        onPress={card.onPress} style={{ width }} liftShape={art} delayLongPress={MENU_HOLD_MS - PRESS_DELAY_MS} liftShadow={false} sinkOnHold={false}>
        {body}
      </Touchable>
    </LiftHold>
    </Reanimated.View>
    </GestureDetector>
  );
});

const CARD = 144;
/** Keep the carousel's touch area and leave room for the highlight above and below. */
const HOLD_ROOM = STICKER_PAD + 24;
const GAP = 14;
const TITLE_LINE = 18;
const SUBTITLE_LINE = 16;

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
  const section = useRef<ComponentRef<typeof View>>(null);
  const arrival = useArrival(section, ROW_TURN_MS, cards.length > 0 || !!empty);
  const heading = <Text accessibilityRole="header" style={styles.heading}>{title}</Text>;
  const note = empty ? <Text style={styles.empty}>{empty}</Text> : null;
  return (
    <Reanimated.View ref={section} onTouchStart={() => order.set(raiseOrder())} style={[styles.section, lift]}>
      {arrival ? <Arriving arrival={arrival}>{heading}</Arriving> : heading}
      {cards.length ? <FlatList horizontal data={cards} scrollsToTop={false}
        renderScrollComponent={props => <ScrollView {...props} block={page ?? undefined} />}
        initialNumToRender={4} maxToRenderPerBatch={4} windowSize={5}
        showsHorizontalScrollIndicator={false} decelerationRate="fast" snapToInterval={size + GAP} snapToAlignment="start"
        onScroll={() => { movedAt.set(Date.now()); noteScroll(); }} scrollEventThrottle={16}
        style={styles.rowScroll} contentContainerStyle={styles.row}
        renderItem={({ item, index }) => <ArrivingCard arrival={arrival} index={index}><CardView card={item} width={size} moving={moving} /></ArrivingCard>}
      /> : note && arrival ? <Arriving arrival={arrival}>{note}</Arriving> : note}
    </Reanimated.View>
  );
}

/** Two columns of cards, for library artists and albums. */
export function CardGrid({ cards, header, empty, bottomInset, scroll, onEnd }: { cards: Card[]; header?: ReactElement; /** Said when there are no cards. */ empty?: string; bottomInset: number; scroll: Animated.Value; /** Hears how far the grid scrolls, apart from `bottomInset`. */ onEnd?(end: number): void }) {
  const { width } = useWindowDimensions();
  const size = (width - 20 * 2 - 16) / 2;
  const list = useRef<FlatList<Card>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const end = bar.viewport ? bar.content - bottomInset - bar.viewport : 0;
  useEffect(() => { onEnd?.(end); }, [end, onEnd]);
  const renderItem = useCallback(({ item }: { item: Card }) => <CardView card={item} width={size} />, [size]);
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
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      ListHeaderComponent={header}
      ListEmptyComponent={empty ? <Text style={styles.empty}>{empty}</Text> : undefined}
      // The page header brings its own side inset.
      ListHeaderComponentStyle={styles.gridHeader}
      renderItem={renderItem}
    />
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
  </View>;
}

const styles = StyleSheet.create({
  sticker: { position: "absolute", top: -STICKER_PAD, left: -STICKER_PAD, right: -STICKER_PAD, bottom: -STICKER_PAD },
  section: { paddingTop: 22 },
  grid: { flex: 1 },
  heading: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.heading, fontWeight: "600", paddingHorizontal: 20, paddingBottom: 12 },
  row: { gap: GAP, paddingHorizontal: 20, paddingVertical: HOLD_ROOM },
  // Room above and below for a held card's highlight, taken back so the row lays out as before.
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
  caption: { minHeight: 8 + 2 * TITLE_LINE + 3 + SUBTITLE_LINE },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: TITLE_LINE, fontWeight: "500", marginTop: 8 },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: SUBTITLE_LINE, marginTop: 3 },
  centered: { textAlign: "center" },
  empty: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.small, lineHeight: 20, paddingHorizontal: 20 },
});
