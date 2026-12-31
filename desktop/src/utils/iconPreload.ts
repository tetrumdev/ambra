import { providers } from "./providers";

// Icons are plain <img src="/….svg">. The first time one is shown (play turning into pause, a menu's
// icons, a settings panel) it loads and decodes asynchronously, so the control is blank for a frame or
// two. Decoded once while idle and kept referenced, every later swap paints at once.
// Transport icons first: play turning into pause is the swap a user meets soonest.
const icons = [
  "pause", "play", "skip", "shuffle", "volume-high", "volume-mid", "volume-muted", "queue", "lyrics", "lyrics-fill",
  "add-to-queue", "add", "album-fill", "album", "artist", "back", "bind", "check", "chevron", "credits",
  "delete", "download", "duplicate", "edit", "heart", "heart-fill", "menu", "no-select", "play-next", "playlist-add",
  "resync", "routed-search", "search", "select", "settings", "sparkle", "unbind", "versions", "x",
];
const held: HTMLImageElement[] = [];

export function preloadIcons() {
  if (held.length || typeof Image === "undefined") return;
  // Two per idle period: each SVG is parsed and laid out on the main thread, and forty at once cost a frame.
  const sources = [...icons.map(name => `/${name}.svg`), ...providers().flatMap(({ icon }) => icon ?? [])];
  let next = 0;
  const load = () => {
    for (const source of sources.slice(next, next + 2)) {
      const image = new Image();
      image.src = source;
      void image.decode().catch(() => {});
      held.push(image);
    }
    next += 2;
    if (next < sources.length) schedule();
  };
  // After startup's own work, so first paint is not delayed.
  const schedule = () => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(load, { timeout: 2000 });
    else setTimeout(load, 100);
  };
  schedule();
}
