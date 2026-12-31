import { useEffect, useState } from "react";
import { lastDiscover, loadDiscover, type DiscoverResponse, type DiscoverStatus } from "../api/server";
import { serverBaseUrl } from "../api/serverConnection";
import { useServiceAvailability } from "./useServiceAvailability";
import { serverStateStatus, subscribeServerState } from "../utils/serverState";

const refreshMs = 60_000;
const debounceMs = 2000;

export function discoverMessage(status: DiscoverStatus | "error") {
  switch (status) {
    case "loading": return "Making your mixes…";
    case "insufficientHistory": return "Mixes appear here once you have songs you keep coming back to.";
    case "noProviders": return "Connect a music service or import music to get mixes.";
    case "noMatches": return "Not enough music for a mix yet. Keep listening.";
    case "databaseUnavailable": return "Mix metadata is temporarily unavailable. Try again later.";
    case "stateUnavailable": return "Listening history is temporarily unavailable. Try again later.";
    case "providerUnavailable": return "Music services are temporarily unavailable. Try again later.";
    case "error": return "Mixes could not be loaded from your server. It will retry when connected.";
    default: return "Mixes appear here once you have songs you keep coming back to.";
  }
}

/** Cancellation and a sequence guard reject stale responses. The server makes a day's mixes once,
 * and every connected client receives the same ones.
 */
export function useDiscover() {
  const connected = useServiceAvailability();
  const [data, setData] = useState<DiscoverResponse | null>(() => lastDiscover() ?? null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let disposed = false;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const server = serverBaseUrl;
    const schedule = (delay = refreshMs) => {
      clearTimeout(timer);
      timer = setTimeout(() => { void fetchRecommendations(); }, delay);
    };
    const fetchRecommendations = async () => {
      controller?.abort();
      controller = new AbortController();
      const current = ++sequence;
      try {
        const value = await loadDiscover(controller.signal);
        if (disposed || current !== sequence || server !== serverBaseUrl) return;
        setData(value);
        setError(false);
        schedule(value.status === "loading" ? Math.max(1000, value.refreshAfterMs ?? 2000) : refreshMs);
      } catch {
        if (disposed || current !== sequence || controller.signal.aborted) return;
        setError(true);
        schedule(refreshMs);
      }
    };
    const reconnect = () => schedule(debounceMs);
    let wasReady = serverStateStatus().ready && !serverStateStatus().error;
    const unsubscribe = subscribeServerState(() => {
      const state = serverStateStatus();
      const ready = state.ready && !state.error;
      if (ready && !wasReady) reconnect();
      wasReady = ready;
    });
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", reconnect);
    void fetchRecommendations();
    return () => {
      disposed = true;
      sequence++;
      clearTimeout(timer);
      controller?.abort();
      unsubscribe();
      window.removeEventListener("online", reconnect);
      window.removeEventListener("focus", reconnect);
    };
  }, [connected]);

  return { mixes: data?.mixes ?? [], message: discoverMessage(error ? "error" : data?.status ?? "loading"),
    loading: !error && (!data || data.status === "loading") };
}
