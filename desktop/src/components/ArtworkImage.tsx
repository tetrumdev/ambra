import { useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes, type RefObject } from "react";
import { cachedArtwork, preloadArtwork } from "../utils/artworkImages";
import { thumbnailSource } from "../api/server";
import { observeNearbyArtwork } from "../utils/nearbyArtwork";
import { whiteArtwork } from "../utils/artworkPlaceholder";
import { motion } from "../utils/motion";
import { reducedMotion } from "../utils/reducedMotion";
import { lowGraphics } from "../utils/graphicsTier";
import { appOnScreen } from "./StartupSplash";

type ArtworkImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src: string | null | undefined;
};

/** Artwork that arrives after its placeholder has shown eases in from it instead of replacing it in one frame:
    from white, or from nothing where the placeholder is hidden over initials (SearchView.css). */
export function useArtworkArrival(imageRef: RefObject<HTMLImageElement | null>, src: string) {
  const shown = useRef(src);
  useLayoutEffect(() => {
    const previous = shown.current;
    shown.current = src;
    const element = imageRef.current;
    if (!element || previous !== whiteArtwork || src === whiteArtwork || !appOnScreen() || reducedMotion() || lowGraphics()) return;
    element.animate(element.closest(".artistPortrait") ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ filter: "contrast(0) brightness(2)" }, { filter: "none" }], motion.feedback);
  }, [imageRef, src]);
}

export function ArtworkImage({ src: requestedSource, onError, ...imageProps }: ArtworkImageProps) {
  const source = requestedSource ? thumbnailSource(requestedSource) : whiteArtwork;
  const [resolved, setResolved] = useState<{ source: string; display: string } | null>(null);
  const display = resolved?.source === source ? resolved.display : cachedArtwork(source) ? source : whiteArtwork;
  const imageRef = useRef<HTMLImageElement>(null);
  const [nearby, setNearby] = useState(imageProps.loading === "eager");
  useArtworkArrival(imageRef, display);

  useEffect(() => {
    const element = imageRef.current;
    if (!element || nearby) return;
    return observeNearbyArtwork(element, () => setNearby(true));
  }, [nearby]);

  useEffect(() => {
    if (!nearby || source === whiteArtwork) return;
    let cancelled = false;
    void preloadArtwork(source).then(() => source).catch(async () => {
      if (!requestedSource || requestedSource === source) throw new Error("Artwork unavailable");
      await preloadArtwork(requestedSource);
      return requestedSource;
    })
      .then(display => {
        if (!cancelled) setResolved({ source, display });
      })
      .catch(() => {
        if (!cancelled) setResolved({ source, display: whiteArtwork });
      });
    return () => { cancelled = true; };
  }, [nearby, source, requestedSource]);

  return (
    <img
      ref={imageRef}
      decoding="async"
      {...imageProps}
      loading={nearby ? "eager" : "lazy"}
      src={display}
      data-placeholder={display === whiteArtwork || undefined}
      onError={(event) => {
        onError?.(event);
        setResolved({ source, display: whiteArtwork });
      }}
    />
  );
}
