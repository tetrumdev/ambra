import type { MusicProvider } from "../types/music";
import { useProviders } from "../hooks/useServiceAvailability";
import { musicProviderName } from "../utils/musicProviderName";
import { provider as describe } from "../utils/providers";
import "./ProviderIcon.css";

/** A service's logo, or a record for one that has none or isn't known here. */
export function providerIcon(provider: MusicProvider) {
  return provider === "local" ? "/ambraIcon.svg" : describe(provider)?.icon ?? "/album.svg";
}

/**
 * A service's logo in place of its name; the name stays available as alt text and a tooltip.
 * AMBRA's own playlists and local files show the app's mark.
 */
export function ProviderIcon({ provider, label, className }: { provider: MusicProvider; label?: string; className?: string }) {
  useProviders();
  const name = label ?? musicProviderName(provider);
  const classes = className ? `providerIcon ${className}` : "providerIcon";
  return (
    <img
      className={classes}
      data-provider={provider}
      src={providerIcon(provider)}
      alt={name}
      data-tooltip={name}
      draggable={false}
    />
  );
}
