import { Image } from "expo-image";
import { View } from "react-native";
import { colors, sizes } from "./theme";

// These are the original app assets, shared directly with desktop.
const assets = {
  play: require("../../desktop/public/play.svg"),
  pause: require("../../desktop/public/pause.svg"),
  skip: require("../../desktop/public/skip.svg"),
  shuffle: require("../../desktop/public/shuffle.svg"),
  queue: require("../../desktop/public/queue.svg"),
  lyrics: require("../../desktop/public/lyrics.svg"),
  more: require("../../desktop/public/menu.svg"),
  playNext: require("../../desktop/public/play-next.svg"),
  addToQueue: require("../../desktop/public/add-to-queue.svg"),
  remove: require("../../desktop/public/delete.svg"),
  output: require("../../desktop/public/volume-high.svg"),
  close: require("../../desktop/public/x.svg"),
  check: require("../../desktop/public/check.svg"),
  search: require("../../desktop/public/search.svg"),
  settings: require("../../desktop/public/settings.svg"),
  download: require("../../desktop/public/download.svg"),
  add: require("../../desktop/public/add.svg"),
  album: require("../../desktop/public/album.svg"),
  credits: require("../../desktop/public/credits.svg"),
  edit: require("../../desktop/public/edit.svg"),
  duplicate: require("../../desktop/public/duplicate.svg"),
  playlistAdd: require("../../desktop/public/playlist-add.svg"),
  /** A plain chevron for going back (desktop's back is the skip mark, which reads as "previous song" here). */
  back: require("../assets/chevron.svg"),
  sparkle: require("../../desktop/public/sparkle.svg"),
  artist: require("../../desktop/public/artist.svg"),
  volumeMid: require("../../desktop/public/volume-mid.svg"),
  volumeMuted: require("../../desktop/public/volume-muted.svg"),
  tidal: require("../../desktop/public/tidal.svg"),
  qobuz: require("../../desktop/public/qobuz.svg"),
  spotify: require("../../desktop/public/spotify.svg"),
};

export type IconName = keyof typeof assets;
/** The icon's own SVG, for drawing it outside React Native views (Skia). */
export const iconAsset = (name: IconName): number => assets[name];

/** Each drawing's width over its height (its SVG viewBox), for sizing them by eye. */
const aspect: Partial<Record<IconName, number>> = {
  play: 639 / 737, pause: 130 / 183, skip: 430 / 276, shuffle: 136 / 89, queue: 142 / 83, lyrics: 117 / 96,
  playNext: 148 / 87, addToQueue: 148 / 96, output: 235 / 213, download: 101 / 110, credits: 132 / 117,
  playlistAdd: 172 / 99, volumeMid: 195 / 213, volumeMuted: 231 / 213, tidal: 124 / 83, more: 51 / 250,
};

/** Drawn to the scale of another, as they're the same bars and arrow: they match wherever they show. */
const sameScaleAs: Partial<Record<IconName, IconName>> = { playNext: "addToQueue" };

/**
 * `optical`: the drawings are cropped tight, so fitting each into the same square makes wide ones
 * look small and full squares look big. Optical sizing gives every icon the same area instead,
 * centred in the same box, so a column or row of different icons reads as one size.
 */
export function Icon({ name, size = sizes.icon, color = colors.text, rotation = 0, optical = false, exact = false }: {
  name: IconName; size?: number; color?: string; rotation?: number; optical?: boolean;
  /** Drawn in a box of its own proportions, `size` tall, rather than fitted into a square. */
  exact?: boolean;
}) {
  if (optical) {
    const reference = sameScaleAs[name] ?? name;
    const ratio = aspect[reference] ?? 1;
    const side = size * 0.84;
    const width = Math.min(size * 1.3, side * Math.sqrt(ratio));
    const height = reference === name ? Math.min(size * 1.1, side / Math.sqrt(ratio)) : width / (aspect[name] ?? 1);
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", overflow: "visible" }}>
        <Image source={assets[name]} style={{ width, height, transform: [{ rotate: `${rotation}deg` }] }} contentFit="contain" tintColor={color} transition={0} accessible={false} />
      </View>
    );
  }
  return (
    <Image
      source={assets[name]}
      style={{ width: exact ? size * (aspect[name] ?? 1) : size, height: size, transform: [{ rotate: `${rotation}deg` }] }}
      contentFit="contain"
      tintColor={color}
      transition={0}
      accessible={false}
    />
  );
}
