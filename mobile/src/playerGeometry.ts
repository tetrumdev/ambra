export const MINI_HEIGHT = 64;
/** The tab bar's height: tall enough that its ends curve like the phone's corners. */
export const TAB_BAR_HEIGHT = 58;
/** The phone's screen corner radius, as far as the safe area tells (React Native exposes no real one). */
export const screenCorner = (topInset: number) => Math.min(56, Math.max(24, topInset));
export const MINI_ART_SIZE = 44;
export const PLAYER_HANDLE_HEIGHT = 44;
/** The song's title sits this far under the open cover: nearer it than the progress bar below. */
export const TITLE_GAP = 24;

/** The controls' top that puts their centre midway between the progress bar's and the volume bar's centres. */
function centredControls(progressTop: number, volumeTop: number) {
  // Bar centres: progress 7 below its top (Progress HELD_HEIGHT / 2), volume 15 (Slider thinFrame / 2); controls are 50 tall.
  return (progressTop + 7 + volumeTop + 15) / 2 - 25;
}

export function playerLayout(width: number, height: number, topInset: number, bottomInset: number) {
  // The tab bar's distance from the screen's sides and bottom: its ends are concentric with the
  // phone's corners (radius of the corner less the bar's own), so it sits low and narrow like them.
  const navigationMargin = Math.max(10, screenCorner(topInset) - TAB_BAR_HEIGHT / 2);
  const navigationHeight = navigationMargin + TAB_BAR_HEIGHT + 12;
  const miniBottom = navigationMargin + TAB_BAR_HEIGHT + 14;
  const miniTop = Math.max(0, height - miniBottom - MINI_HEIGHT);
  const coverSize = Math.max(1, Math.min(width - 60, height - topInset - bottomInset - 380));
  const coverTop = topInset + PLAYER_HANDLE_HEIGHT;
  const coverLeft = (width - coverSize) / 2;
  const infoTop = coverTop + coverSize + TITLE_GAP;
  const progressTop = coverTop + coverSize + 118;
  const footerTop = height - bottomInset - 52;
  // The volume bar sits under the controls; what room is left spreads around them.
  const volumeTop = progressTop + 112 + Math.max(0, (footerTop - progressTop - 160) * 0.5);
  const controlsTop = centredControls(progressTop, volumeTop);
  const lyricsTop = coverTop + 78;
  const lyricsProgressTop = height - bottomInset - 230;
  const lyricsVolumeTop = height - bottomInset - 108;
  const lyricsControlsTop = centredControls(lyricsProgressTop, lyricsVolumeTop);
  const lyricsHeight = Math.max(80, lyricsProgressTop - lyricsTop - 18);
  return { width, height, topInset, navigationMargin, navigationHeight, miniBottom, miniTop, coverSize, coverTop, coverLeft, infoTop, progressTop, controlsTop, volumeTop, lyricsTop, lyricsProgressTop, lyricsControlsTop, lyricsVolumeTop, lyricsHeight };
}

export type PlayerLayout = ReturnType<typeof playerLayout>;

function mix(from: number, to: number, amount: number) {
  "worklet";
  return from + (to - from) * amount;
}

/** How far the artwork runs ahead of the card (1 is in step with it). */
const ART_LEAD = 1.4;

function smooth(value: number) {
  "worklet";
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}

/** One coordinate system for the surface, artwork and text throughout a reversible drag. */
export function playerFrame(layout: PlayerLayout, expansion: number, pausedScale = 1, lyrics = 0) {
  "worklet";
  const p = Math.min(1, Math.max(0, expansion));
  const l = Math.min(1, Math.max(0, lyrics));
  const width = mix(layout.width - 16, layout.width, p);
  // The artwork leads the card: it is well on its way while the card is still rising, and eases
  // into its place as the card arrives, instead of keeping the card's own straight-line pace.
  const lead = 1 - Math.pow(1 - p, ART_LEAD);
  const artSize = mix(MINI_ART_SIZE, mix(layout.coverSize * pausedScale, 56, l), lead);
  const inset = layout.coverSize * (1 - pausedScale) / 2;
  const artLeft = mix(10, mix(layout.coverLeft + inset, 30, l), lead);
  const artTop = mix(10, mix(layout.coverTop + inset, layout.coverTop, l), lead);
  const slotBottom = mix(10 + MINI_ART_SIZE, layout.coverTop + layout.coverSize, lead);
  // Each placement has its own copy of the text, held at its own place, so their crossfades
  // overlap and the card is never left with only the artwork: the small player's line rides the
  // artwork's right edge out as the open player's title rises in under it.
  // The two cross at about 0.84 each, so one is always readable.
  const height = mix(MINI_HEIGHT, layout.height, p);
  const top = mix(layout.miniTop, 0, p);
  const titleTop = slotBottom + mix(8, TITLE_GAP, p);
  // Keep the mini label beside the cover until both lines fit below it. The cover
  // leads the card, so this point depends on the screen's aspect ratio.
  const handoff = Math.min((p - 0.12) / 0.2, (height - titleTop - 50) / 40);
  const open = smooth(handoff);
  const header = smooth((l - 0.3) / 0.4);
  // The lyrics header already sits beside the artwork as the small player's line does, so it rides
  // the artwork down the whole way and hands over only in the last moment, where the two coincide.
  const hand = smooth(p / 0.04);
  const textLeft = [artLeft + artSize + 12, 30, mix(10 + MINI_ART_SIZE + 12, 100, lead)];
  const textTop = [artTop + 4, titleTop, mix(14, layout.coverTop + 7, lead)];
  const textOpacity = [mix(1 - smooth(handoff - 0.5), 1 - hand, header), open * (1 - header), hand * header];
  return {
    expansion: p,
    left: mix(8, 0, p),
    top,
    handleInset: Math.max(0, layout.topInset - top),
    width,
    height,
    artLeft,
    artTop,
    artSize,
    artScale: artSize / layout.coverSize,
    artRadius: mix(6, mix(15, 8, l), lead),
    textLeft,
    textTop,
    textOpacity,
  };
}

/** Fit a screen-sized layer to the card using transforms about the layer's centre. */
export function playerBackdrop(layout: PlayerLayout, frame: ReturnType<typeof playerFrame>) {
  "worklet";
  return {
    opacity: smooth((frame.expansion - 0.32) / 0.64),
    translateY: frame.top + (frame.height - layout.height) / 2,
    scaleX: frame.width / layout.width,
    scaleY: frame.height / layout.height,
  };
}
