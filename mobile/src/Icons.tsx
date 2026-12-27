import { Image } from "expo-image";
import { useState } from "react";
import { View } from "react-native";
import { providerImage, useProviders } from "./providers";
import { colors, sizes } from "./theme";

// These are the original app assets, shared directly with desktop.
const assets = {
  play: require("../../desktop/public/play.svg"),
  pause: require("../../desktop/public/pause.svg"),
  skip: require("../../desktop/public/skip.svg"),
  shuffle: require("../../desktop/public/shuffle.svg"),
  queue: require("../../desktop/public/queue.svg"),
  lyrics: require("../../desktop/public/lyrics.svg"),
  lyricsFill: require("../../desktop/public/lyrics-fill.svg"),
  more: require("../../desktop/public/menu.svg"),
  playNext: require("../../desktop/public/play-next.svg"),
  addToQueue: require("../../desktop/public/add-to-queue.svg"),
  remove: require("../../desktop/public/delete.svg"),
  output: require("../../desktop/public/volume-high.svg"),
  close: require("../../desktop/public/x.svg"),
  check: require("../../desktop/public/check.svg"),
  search: require("../../desktop/public/search.svg"),
  routedSearch: require("../../desktop/public/routed-search.svg"),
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
  /** The tab bar's own drawings, drawn at the download icon's line weight for their size there. */
  home: require("../assets/tab-home.svg"),
  library: require("../assets/tab-library.svg"),
  searchTab: require("../assets/tab-search.svg"),
  export: require("../assets/export.svg"),
  sparkle: require("../../desktop/public/sparkle.svg"),
  artist: require("../../desktop/public/artist.svg"),
  volumeMid: require("../../desktop/public/volume-mid.svg"),
  volumeMuted: require("../../desktop/public/volume-muted.svg"),
};

/** The logos shown until the server's own are loaded, or in place of them on an older server (`builtInProviders`). */
const bundledLogos: Record<string, number> = {
  "/tidal.svg": require("../../desktop/public/tidal.svg"),
  "/qobuz.svg": require("../../desktop/public/qobuz.svg"),
  "/spotify.svg": require("../../desktop/public/spotify.svg"),
};

export type AssetName = keyof typeof assets;
/** One of the app's own icons, or a music service's logo as `service:<id>`. */
export type IconName = AssetName | `service:${string}`;
/** The icon's own SVG, for drawing it outside React Native views (Skia). */
export const iconAsset = (name: AssetName): number => assets[name];

/**
 * Drawn in the icon pack's padded square: every glyph sits optically centred in it, so they all
 * share one box. The square is drawn `PACK_SCALE` times `size`, centred and without taking more
 * room, so `size` stays the glyph's own size, as it was for the tightly cropped drawings.
 */
const pack = new Set<AssetName>([
  "playNext", "addToQueue", "remove", "output", "search", "settings", "download", "add", "album", "credits",
  "edit", "duplicate", "playlistAdd", "sparkle", "volumeMid", "volumeMuted", "shuffle", "queue", "lyrics",
  "lyricsFill", "close", "export", "routedSearch", "home", "library", "searchTab",
]);
export const PACK_SCALE = 1.6;

/** The older drawings not yet in the pack: each one's width over its height (its SVG viewBox), for sizing them by eye. */
const aspect: Partial<Record<AssetName, number>> = {
  play: 639 / 737, pause: 130 / 183, skip: 430 / 276, more: 3.6 / 15.6,
};

/**
 * `optical`: the older drawings are cropped tight, so fitting each into the same square makes wide
 * ones look small and full squares look big. Optical sizing gives them the same area instead,
 * centred in the same box, so a column or row of different icons reads as one size.
 */
export function Icon({ name, ...props }: { name: IconName; size?: number; color?: string; rotation?: number; optical?: boolean }) {
  return name.startsWith("service:") ? <ServiceLogo id={name.slice("service:".length)} {...props} /> : <Glyph name={name as AssetName} source={assets[name as AssetName]} {...props} />;
}

/** A service's own logo, drawn in the pack's padded square as the app's icons are; a record for one without a logo that can be drawn. */
function ServiceLogo({ id, ...props }: { id: string; size?: number; color?: string; rotation?: number; optical?: boolean }) {
  useProviders();
  const [failed, setFailed] = useState<string | null>(null);
  const loaded = providerImage(id);
  const source = loaded && loaded !== failed ? loaded : bundledLogos[`/${id}.svg`] ?? assets.album;
  return <Glyph name="album" source={source} onError={() => setFailed(loaded)} {...props} />;
}

function Glyph({ name, source, onError, size = sizes.icon, color = colors.text, rotation = 0, optical = false }: {
  name: AssetName; source: number | string; onError?: () => void; size?: number; color?: string; rotation?: number; optical?: boolean;
}) {
  const image = (width: number, height: number) => (
    <Image source={source} onError={onError} style={{ width, height, transform: [{ rotate: `${rotation}deg` }] }} contentFit="contain" tintColor={color} transition={0} accessible={false} />
  );
  if (pack.has(name) || optical) {
    const ratio = aspect[name] ?? 1;
    const side = size * 0.84;
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", overflow: "visible" }}>
        {pack.has(name)
          ? image(size * PACK_SCALE, size * PACK_SCALE)
          : image(Math.min(size * 1.3, side * Math.sqrt(ratio)), Math.min(size * 1.1, side / Math.sqrt(ratio)))}
      </View>
    );
  }
  return image(size, size);
}
