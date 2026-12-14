import { useEffect, useState } from "react";

/** Delay only the notice. Recovery and genuine playback errors stay immediate. */
export function useSustained(active: boolean, delay = 4000) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delay);
    return () => clearTimeout(timer);
  }, [active, delay]);
  return active && elapsed;
}

export function usePlaybackNotice(error?: string | null) {
  const retrying = /^(Waiting for .+ to reconnect|Reconnecting\b|Server reconnecting\b)/i.test(error ?? "");
  const prolonged = useSustained(retrying);
  return retrying && !prolonged ? null : error;
}
