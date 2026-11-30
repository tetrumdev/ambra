import type { MusicProvider } from "../types/music";
import { musicProviderName } from "../utils/musicProviderName";
import "./ProviderIcon.css";

/**
 * A service's logo in place of its name; the name stays available as alt text and a tooltip.
 * AMBRA's own playlists and local files show the app's mark.
 */
export function ProviderIcon({ provider, label, className }: { provider: MusicProvider; label?: string; className?: string }) {
  const name = label ?? musicProviderName(provider);
  const classes = className ? `providerIcon ${className}` : "providerIcon";
  return (
    <img
      className={classes}
      data-provider={provider}
      src={provider === "local" ? "/ambraIcon.svg" : `/${provider}.svg`}
      alt={name}
      data-tooltip={name}
      draggable={false}
    />
  );
}
