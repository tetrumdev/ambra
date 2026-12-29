import { useSyncExternalStore } from "react";
import { serviceAuthStatus, type ServiceAuthStatus, type StreamingProvider } from "../api/server";
import { isDeviceTrack } from "../utils/nativeAudioSource";
import { isDownloadedOnServer, offlineSource, useLocalDownloads, useServerDownloads } from "../utils/offlineDownloads";
import { hasServerConnection, isFriend, serverConnection, serverOnline, subscribeServerConnection, subscribeServerOnline } from "../api/serverConnection";
import type { Track } from "../types/music";
import { can, isInstalled, providerProblem, providers, subscribeProviders, type ProviderCapability } from "../utils/providers";

let status: ServiceAuthStatus | null = null;
let revision = 0;
let pending: Promise<void> | undefined;
let eventsAvailable = false;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function updateServiceAvailability(value: ServiceAuthStatus) {
  revision++;
  if (status && (Object.keys(value) as StreamingProvider[]).every(provider => status![provider] === value[provider])) return;
  status = value;
  for (const listener of listeners) listener();
}

export function markServiceConnected(provider: StreamingProvider) {
  updateServiceAvailability({ ...status, [provider]: true });
}

export function refreshServiceAvailability(): Promise<void> {
  if (eventsAvailable || !hasServerConnection()) return Promise.resolve();
  if (pending) return pending;
  const current = revision;
  const request = serviceAuthStatus().then(value => {
    if (!eventsAvailable && current === revision) updateServiceAvailability(value);
  }).catch(() => {
    // A network outage does not change the last known account state.
  }).finally(() => { if (pending === request) pending = undefined; });
  return pending = request;
}

/** Asks for the accounts now, without waiting for the server's next event. */
export async function refreshServiceStatus() {
  const current = revision;
  const value = await serviceAuthStatus().catch(() => null);
  if (value && current === revision) updateServiceAvailability(value);
}

function refresh() { void refreshServiceAvailability(); }

function updateFallbackTimer() {
  clearInterval(timer);
  if (listeners.size && !eventsAvailable && hasServerConnection()) {
    timer = setInterval(refresh, 15_000);
  }
}

export function setServiceEventsAvailable(available: boolean) {
  if (eventsAvailable === available) return;
  eventsAvailable = available;
  updateFallbackTimer();
}

subscribeServerConnection(() => {
  revision++;
  pending = undefined;
  status = null;
  eventsAvailable = false;
  for (const listener of listeners) listener();
  updateFallbackTimer();
  if (listeners.size) refresh();
});
const skipSubscription = () => () => {};
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    refresh();
    updateFallbackTimer();
    window.addEventListener("online", refresh);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    window.removeEventListener("online", refresh);
  };
}

export function useServiceStatus(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : skipSubscription, () => enabled ? status : null);
}

export function useServerOnline() {
  return useSyncExternalStore(subscribeServerOnline, () => serverOnline);
}

export function useServiceAvailability() {
  // What's downloaded, and whether the server is reachable, also decide availability, so their changes re-render too.
  useLocalDownloads();
  useServerDownloads();
  useServerOnline();
  return useServiceStatus();
}

export function isTrackAvailable(track: Track | string, connected = status) {
  const id = typeof track === "string" ? track : track.globalId;
  // A song downloaded to this device plays without any server or service.
  if (offlineSource(id)) return true;
  const device = typeof track !== "string" ? isDeviceTrack(track) : track.startsWith("local:") && !track.startsWith("local:server:");
  if (serverConnection && !device && (!serverOnline || !serverConnection.server)) return false;
  if (typeof track !== "string" && track.serverIdentity && track.serverIdentity !== serverConnection?.server?.publicKey) return false;
  // The server's own copy plays while the song's service is signed out.
  if (isDownloadedOnServer(id)) return true;
  const provider = typeof track === "string" ? track.split(":", 1)[0] : track.provider;
  return !connected || provider === "local" || connected[provider] === true;
}

/** Why a song that can't play can't, for its tooltip; undefined while it can. */
export function unavailableReason(track: Track | string, connected = status): string | undefined {
  if (isTrackAvailable(track, connected)) return undefined;
  if (serverConnection && (!serverOnline || !serverConnection.server)) return "The server is offline";
  const provider = typeof track === "string" ? track.split(":", 1)[0] : track.provider;
  return provider === "local" || !connected || connected[provider] ? "On another server" : providerProblem(provider);
}

export function useProviders() {
  return useSyncExternalStore(subscribeProviders, providers);
}

/** Whether any signed-in service can do something; assumed until the accounts are known. */
export function hasProviderWith(capability: ProviderCapability) {
  return !status || providers().some(provider => status![provider.id] && can(provider, capability));
}

/** The service other devices can be played on through, signed in or ready to be. */
export function useConnectProvider(): StreamingProvider | null {
  const connected = useServiceStatus();
  return useProviders().find(provider => !isFriend() && can(provider, "connect") && (connected?.[provider.id] || isInstalled(provider)))?.id ?? null;
}
