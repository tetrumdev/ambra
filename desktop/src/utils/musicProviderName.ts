import type { MusicProvider } from "../types/music";
import { provider as describe } from "./providers";

export function musicProviderName(provider: MusicProvider): string {
  return provider === "local" ? "Local" : describe(provider)?.name ?? provider;
}
