import { useEffect, useRef, useState } from "react";
import { connectStatus, followConnectStatus, type ConnectProvider, type ConnectStatus } from "../api/connect";
import { serverConnectionSignal } from "../api/serverConnection";
import { musicProviderName } from "../utils/musicProviderName";

const RETRY_MS = 1000;
const STATUS_REFRESH_MS = 5000;

export function useConnectStatus(provider: ConnectProvider, active: boolean) {
  const [status, setStatus] = useState<ConnectStatus>();
  const [statusError, setStatusError] = useState<string>();
  const live = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const connectionSignal = serverConnectionSignal();

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, connectionSignal]);
    let timer: ReturnType<typeof setTimeout>;
    const receive = (result: ConnectStatus) => {
      if (signal.aborted) return;
      setStatus(previous => result.state === "connecting" && previous && previous.state !== "signedOut"
        ? { ...previous, state: result.state, error: result.error }
        : result);
      setStatusError(undefined);
    };
    const poll = async () => {
      try {
        receive(await connectStatus(provider, signal));
      } catch (error) {
        if (signal.aborted) return;
        setStatusError(error instanceof Error ? error.message : `Could not reach ${musicProviderName(provider)} Connect.`);
      }
      if (!signal.aborted) timer = setTimeout(poll, STATUS_REFRESH_MS);
    };
    const stream = async () => {
      try {
        if (!await followConnectStatus(provider, signal, result => {
          if (!signal.aborted) live.current = true;
          receive(result);
        })) {
          if (!signal.aborted) await poll();
          return;
        }
      } catch {
        if (!signal.aborted) await pollOnce();
      }
      if (!signal.aborted) {
        live.current = false;
        timer = setTimeout(stream, RETRY_MS);
      }
    };
    const pollOnce = async () => {
      try { receive(await connectStatus(provider, signal)); }
      catch { if (!signal.aborted) setStatusError(`Could not reach ${musicProviderName(provider)} Connect.`); }
    };
    void stream();
    return () => { live.current = false; controller.abort(); clearTimeout(timer); };
  }, [active, connectionSignal, provider, refresh]);

  return {
    status,
    statusError,
    refreshAfterCommand: () => {
      if (!live.current) setRefresh(count => count + 1);
    },
  };
}
