import { expect, test } from "bun:test";
import { formatAudioQuality, signalPathQuality, soloistPlaybackQualityLabel } from "../src/utils/audioQuality";
import type { AudioQuality, Track } from "../src/types/music";

const spotify = { provider: "spotify", quality: "Ogg Vorbis 160 kbps", bitrateKbps: 160 } as Track;

test("32-bit PCM capture never claims a verified Spotify lossless source", () => {
  const decoded: AudioQuality = {
    codec: "pcm_s32le", sampleRateHz: 44100, channels: 2, bitDepth: null,
    bitrateKbps: 2822.4, bitrateIsEstimate: false,
    captureFormat: { codec: "pcm", sampleFormat: "s32le", sampleRate: 44100, channels: 2 },
    requestedQuality: "lossless", sourceFormatVerified: false,
  };
  const quality = formatAudioQuality(spotify, decoded);
  expect(quality.name).toBe("Lossless requested");
  expect(quality.name).not.toContain("Hi-Res");
  expect(quality.details).toBe("PCM · 32-bit · 44.1 kHz · Stereo");
  expect(quality.description).toContain("unverified");
  const signalPath = signalPathQuality(spotify, decoded);
  expect(signalPath.label).toBe("Lossless requested");
  expect(signalPath.tier).toBe("unknown");
  expect(signalPath.rows).toContainEqual({ label: "Capture", value: "PCM · 32-bit · 44.1 kHz · Stereo" });
  expect(signalPath.rows).toContainEqual({ label: "Capture bitrate", value: "2,822 kbps" });
  expect(signalPath.rows.some(row => row.label === "Resampling")).toBe(false);
  expect(signalPathQuality(spotify, { ...decoded, resampledToHz: 48000 }).rows)
    .toContainEqual({ label: "Resampling", value: "44.1 → 48 kHz" });
});

test("Spotify's active renderer is enough to label the request before capture details arrive", () => {
  const soloist: AudioQuality = { playbackBackend: "soloist", requestedQuality: "lossless", sourceFormatVerified: false };
  expect(signalPathQuality(spotify, soloist).label).toBe("Lossless requested");
  expect(signalPathQuality(spotify, soloist).rows).toEqual([
    { label: "Service", value: "Spotify" },
    { label: "Format", value: "Unknown" },
  ]);
  const high: AudioQuality = {
    playbackBackend: "librespot", requestedQuality: "high", codec: "vorbis",
    sampleRateHz: 44100, channels: 2, bitDepth: null, bitrateKbps: 160, bitrateIsEstimate: false,
  };
  expect(soloistPlaybackQualityLabel(high)).toBeUndefined();
  expect(signalPathQuality(spotify, high).rows).toContainEqual({ label: "Format", value: "Ogg Vorbis · 44.1 kHz · Stereo" });
});
