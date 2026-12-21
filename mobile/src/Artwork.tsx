import { Image } from "expo-image";
import { createContext, useContext } from "react";
import { StyleSheet } from "react-native";
import { colors } from "./theme";
import { thumbnailArtwork, type Track } from "./client";

const placeholder = require("../assets/ambra.png");

/** The floating menu can scale its artwork beyond the image view's layout size. */
export const LiftedArtworkContext = createContext(false);

export function Artwork({
  track,
  size = 48,
}: {
  track: Track | null | undefined;
  size?: number;
}) {
  const source = thumbnailArtwork(track);
  const lifted = useContext(LiftedArtworkContext);
  return (
    <Image
      source={source || placeholder}
      recyclingKey={track?.globalId ?? "empty"}
      contentFit={source ? "cover" : "contain"}
      enforceEarlyResizing={!lifted}
      allowDownscaling={!lifted}
      cachePolicy="memory-disk"
      transition={0}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size / 8),
        borderCurve: "continuous",
        backgroundColor: colors.base,
        // The placeholder is black on black; a hairline keeps it reading as a tile.
        ...(!source && { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }),
      }}
    />
  );
}
