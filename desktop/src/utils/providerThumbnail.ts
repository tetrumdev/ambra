import { artworkProvider, resizeArtwork } from "./providers";

/** Small public CDN images let search covers load without waiting for the server's thumbnail queue. */
export function providerThumbnail(source: string): string {
  let url: URL;
  try { url = new URL(source); } catch { return source; }
  const thumbnail = artworkProvider(url)?.artwork.thumbnail;
  if (!thumbnail) return source;
  url.pathname = resizeArtwork(url.pathname, thumbnail);
  return url.href;
}
