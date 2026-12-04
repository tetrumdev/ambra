// Web preview only: Skia draws through CanvasKit, which has to load before anything draws.
import { LoadSkiaWeb } from "@shopify/react-native-skia/lib/module/web";

// shortcut: CanvasKit's wasm comes from a CDN pinned to the installed canvaskit-wasm; serve it locally if the preview must work offline.
export const ready: Promise<void> | null = LoadSkiaWeb({ locateFile: (file: string) => `https://cdn.jsdelivr.net/npm/canvaskit-wasm@0.41.0/bin/full/${file}` });
