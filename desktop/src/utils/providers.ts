import type { MusicProvider } from "../types/music";

/**
 * The music services the server knows, as it describes them at `GET /api/providers`: the only place
 * the apps learn a service's name, icon, order, abilities and artwork rules from. Kept between runs,
 * so all of that is there at startup and offline. Shared with the phone, so nothing here uses the DOM
 * or the desktop's own connection; without localStorage the phone saves `providers()` itself and
 * gives it back through `setProviders`.
 */
export type ProviderState = "notInstalled" | "disabled" | "stopped" | "starting" | "running" | "backingOff" | "failed" | "incompatible";
export type ProviderCapability = "search" | "playlists" | "playlistEdit" | "playlistCover" | "recommendations" | "credits" | "biography"
  | "radio" | "downloads" | "connect" | "live"
  /** Every stream is a FLAC file, which the server can also serve as HLS. */
  | "flacStreams";
/** Replaces the last path part's text from `after` to the extension, like `_600.jpg` to `_max.jpg`. */
type Resize = { after: string; size: string; only: string[] };
export type ProviderLogin = { pages: string[]; redirects: string[]; manualCallback: boolean };
export type ProviderDescriptor = {
  id: string;
  name: string;
  /** Empty from a server without plugins, where services can't be installed or updated. */
  version: string;
  /** Everything it can do; `account.capabilities` is what the signed-in account can. */
  capabilities: string[];
  display: { icon: string; lossless: boolean; order: number; mixesTitle: string | null; albumsTitle: string | null };
  login: ProviderLogin;
  artwork: { hosts: string[]; thumbnail: Resize | null };
  state: ProviderState;
  error: string | null;
  account: { signedIn: boolean; capabilities: string[] };
  previousVersion: string | null;
  availableVersion: string | null;
  /** How far an install or update has come, from 0 to 1. */
  installing: number | null;
  /** An image source for its logo, once loaded, and the version it came with. */
  icon: string | null;
  iconVersion: string | null;
};

const KEY = "ambra.providers.v1";
const MAX_ICON_LENGTH = 128 * 1024;
const states: readonly unknown[] = ["notInstalled", "disabled", "stopped", "starting", "running", "backingOff", "failed", "incompatible"] satisfies ProviderState[];

type Loose = Record<string, unknown>;
const record = (value: unknown): Loose => typeof value === "object" && value !== null ? value as Loose : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const optional = (value: unknown) => text(value) || null;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** Any well-formed service ID, known or not: saved data naming one stays valid. */
export function isProviderId(value: unknown): value is MusicProvider {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(value);
}

function parse(value: unknown): ProviderDescriptor | null {
  const { id, name, version, capabilities, state, error, previousVersion, availableVersion, installing, icon, iconVersion, ...rest } = record(value);
  if (!isProviderId(id) || id === "local" || !text(name)) return null;
  const [display, login, artwork, account] = [rest.display, rest.login, rest.artwork, rest.account].map(record);
  const thumbnail = record(artwork.thumbnail);
  return {
    id, name: text(name), version: text(version), capabilities: strings(capabilities),
    display: { icon: text(display.icon), lossless: display.lossless === true, order: Number(display.order) || 0,
      mixesTitle: optional(display.mixesTitle), albumsTitle: optional(display.albumsTitle) },
    login: { pages: strings(login.pages), redirects: strings(login.redirects), manualCallback: login.manualCallback === true },
    artwork: { hosts: strings(artwork.hosts),
      thumbnail: text(thumbnail.size) ? { after: text(thumbnail.after), size: text(thumbnail.size), only: strings(thumbnail.only) } : null },
    state: states.includes(state) ? state as ProviderState : "stopped", error: optional(error),
    account: { signedIn: account.signedIn === true, capabilities: strings(account.capabilities) },
    previousVersion: optional(previousVersion), availableVersion: optional(availableVersion),
    installing: typeof installing === "number" ? Math.min(1, Math.max(0, installing)) : null,
    // Only an image that loads nothing: drawn from the text itself, or bundled with the app.
    icon: /^(?:data:image\/svg\+xml,|\/[a-z]+\.svg$)/.test(text(icon)) ? text(icon) : null, iconVersion: optional(iconVersion),
  };
}

export function parseProviders(values: unknown[]): ProviderDescriptor[] {
  const parsed = new Map(values.flatMap(value => parse(value) ?? []).map(provider => [provider.id, provider]));
  return [...parsed.values()].sort((a, b) => a.display.order - b.display.order);
}

/** What a server from before `/api/providers` has built in, and what is shown until a server first answers. */
export const builtInProviders = parseProviders([
  {
    id: "qobuz", name: "Qobuz", state: "running", icon: "/qobuz.svg",
    capabilities: ["search", "playlists", "playlistEdit", "recommendations", "radio", "credits", "biography", "downloads", "flacStreams"],
    display: { lossless: true, order: 10, mixesTitle: "Your mixes", albumsTitle: "Release Watch" },
    login: { pages: ["www.qobuz.com/signin/oauth"], redirects: ["http://127.0.0.1:8788/qobuz"], manualCallback: true },
    artwork: { hosts: ["static.qobuz.com"], thumbnail: { after: "_", size: "300", only: ["max", "#"] } },
  },
  {
    id: "tidal", name: "TIDAL", state: "running", icon: "/tidal.svg",
    capabilities: ["search", "playlists", "playlistEdit", "recommendations", "credits", "biography", "downloads"],
    display: { lossless: true, order: 20 },
    login: { pages: ["login.tidal.com/authorize"], redirects: ["https://tidal.com/android/login/auth"], manualCallback: true },
    artwork: { hosts: ["resources.tidal.com"], thumbnail: { after: "", size: "320x320" } },
  },
  {
    id: "spotify", name: "Spotify", state: "running", icon: "/spotify.svg",
    capabilities: ["search", "playlists", "playlistEdit", "playlistCover", "recommendations", "downloads", "connect", "live"],
    display: { lossless: false, order: 30 },
    login: { pages: ["accounts.spotify.com/authorize"], redirects: ["http://127.0.0.1:*/login"], manualCallback: false },
    artwork: { hosts: ["i.scdn.co"] },
  },
]);

let known: ProviderDescriptor[] | undefined;
const listeners = new Set<() => void>();

function load(): ProviderDescriptor[] {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null");
    if (Array.isArray(saved)) return parseProviders(saved);
  } catch {
    // Unreadable or missing storage: the server's next answer replaces it.
  }
  return builtInProviders;
}

/** Every service the server knows, installed or not, in the order to show them. */
export function providers(): readonly ProviderDescriptor[] {
  return known ??= load();
}

export function provider(id: string): ProviderDescriptor | undefined {
  return providers().find(provider => provider.id === id);
}

export function subscribeProviders(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Takes the server's list, or a saved one. Logos already loaded are kept. */
export function setProviders(values: readonly unknown[]) {
  const previous = providers();
  const next = parseProviders([...values]).map(item => {
    const old = item.iconVersion === null && previous.find(({ id }) => id === item.id);
    return old && old.icon ? { ...item, icon: old.icon, iconVersion: old.iconVersion } : item;
  });
  const json = JSON.stringify(next);
  if (json === JSON.stringify(previous)) return;
  known = next;
  try { globalThis.localStorage?.setItem(KEY, json); } catch { /* Asked for again on the next start. */ }
  for (const listener of listeners) listener();
}

let latest = 0;
/** Asks the server again; `request` fetches a path from it. Rejects when it can't be reached, keeping what is known. */
export async function refreshProviders(request: (path: string) => Promise<Response>): Promise<void> {
  const turn = ++latest;
  const response = await request("/api/providers");
  if (response.status === 404) {
    if (turn === latest) setProviders(builtInProviders);
    return;
  }
  if (!response.ok) throw new Error(`Music services: HTTP ${response.status}`);
  const list = record(await response.json()).providers;
  if (turn !== latest || !Array.isArray(list)) return;
  setProviders(list);
  await Promise.all(providers().filter(({ display, version, iconVersion }) => display.icon && iconVersion !== version).map(async ({ id, version }) => {
    const answer = await request(`/api/providers/${id}/icon`).catch(() => null);
    const svg = answer?.ok ? await answer.text().catch(() => "") : "";
    if (turn !== latest || !svg.includes("<svg") || svg.length > MAX_ICON_LENGTH) return;
    // The fragment marks it for the light theme, which darkens these glyphs (base-controls.css).
    const icon = `data:image/svg+xml,${encodeURIComponent(svg)}#provider`;
    setProviders(providers().map(item => item.id === id ? { ...item, icon, iconVersion: version } : item));
  }));
}

/** Whether a service can do something: for its signed-in account, or in general while signed out. */
export function can({ account, capabilities }: ProviderDescriptor, capability: ProviderCapability) {
  return (account.signedIn ? account.capabilities : capabilities).includes(capability);
}

export function providerCan(id: string, capability: ProviderCapability) {
  const found = provider(id);
  return found !== undefined && can(found, capability);
}

/** Whether the service is there to be signed in to and used. */
export function isInstalled({ state }: ProviderDescriptor) {
  return state !== "notInstalled" && state !== "disabled";
}

/** The service with playback settings of its own (devices, live playback), signed in or ready to be. */
export function playbackProvider(list: readonly ProviderDescriptor[], connected: Record<string, boolean> | null) {
  return list.find(provider => (connected?.[provider.id] || isInstalled(provider)) && (can(provider, "live") || can(provider, "connect")));
}

/** Whether a service's whole catalog is lossless, so its copies count as at least CD quality. */
export function catalogLossless(id: MusicProvider) {
  return id === "local" || (provider(id)?.display.lossless ?? false);
}

/** Why nothing from a service that isn't signed in plays right now. */
export function providerProblem(id: string): string {
  const found = provider(id);
  const name = found?.name ?? id;
  switch (found?.state) {
    case undefined: case "notInstalled": return `${name} isn’t installed on this server`;
    case "disabled": return `${name} is turned off on this server`;
    case "failed": return `${name} stopped working on this server`;
    case "incompatible": return `${name} needs an update to work with this server`;
    case "backingOff": return `${name} stopped working and is restarting`;
    case "starting": return `${name} is starting`;
    default: return `Signed out of ${name}`;
  }
}

function trusts(hosts: string[], host: string) {
  return hosts.some(allowed => allowed.startsWith(".") ? host.endsWith(allowed) && host.length > allowed.length : allowed === host);
}

/** The service a cover's address belongs to. */
export function artworkProvider(url: URL): ProviderDescriptor | undefined {
  return url.protocol === "https:" ? providers().find(({ artwork }) => trusts(artwork.hosts, url.hostname)) : undefined;
}

/** `path` with its image size replaced, as the server does it (ambra-provider-api's `Resize`). */
export function resizeArtwork(path: string, { after, size, only }: Resize): string {
  const nameStart = path.lastIndexOf("/") + 1;
  const name = path.slice(nameStart);
  const found = name.lastIndexOf(after);
  if (found < 0) return path;
  const sizeStart = after ? found + after.length : 0;
  const extension = name.indexOf(".", sizeStart);
  if (extension < 0) return path;
  const old = name.slice(sizeStart, extension);
  if (only.length && !only.some(allowed => allowed === old || (allowed === "#" && /^\d+$/.test(old)))) return path;
  return path.slice(0, nameStart) + name.slice(0, sizeStart) + size + name.slice(extension);
}
