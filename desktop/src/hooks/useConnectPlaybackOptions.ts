import { useRef, useState } from "react";
import { connectStatus, sendConnectCommand, type ConnectCommand, type RepeatMode } from "../api/connect";
import { serverConnectionSignal } from "../api/serverConnection";
import { musicProviderName } from "../utils/musicProviderName";
import { useConnectStatus } from "./useConnectStatus";
import { useConnectProvider } from "./useServiceAvailability";

const repeatOrder: Record<RepeatMode, RepeatMode[]> = {
  off: ["context", "track"],
  context: ["track", "off"],
  track: ["off"],
};

export function useConnectPlaybackOptions(enabled: boolean, deviceId: string | null) {
  const provider = useConnectProvider() ?? "";
  const active = enabled && provider !== "";
  const { status, statusError, refreshAfterCommand } = useConnectStatus(provider, active);
  const [error, setError] = useState<{ deviceId: string; signal: AbortSignal; message: string }>();
  const [pending, setPending] = useState<"command" | "reshuffle">();
  const request = useRef(false);
  const signal = serverConnectionSignal();
  const controls = active && deviceId && status?.activeDeviceId === deviceId ? status.controls : undefined;
  const ready = controls && status?.state === "ready" && !statusError && !pending;
  const shuffle = controls?.shuffle ?? null;
  const repeat = controls?.repeat;
  const nextMode = repeat == null ? undefined : repeatOrder[repeat]
    .find(mode => mode === "off" || !controls?.disallowed.includes(`toggling_repeat_${mode}`));

  const send = (command: ConnectCommand, reshuffle = false) => {
    if (request.current || !deviceId || signal.aborted) return;
    request.current = true;
    setPending(reshuffle ? "reshuffle" : "command");
    setError(undefined);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const run = async () => {
      if (!reshuffle) {
        await sendConnectCommand(provider, command, requestSignal);
        return;
      }
      const shuffleOnDevice = async () => {
        const current = await connectStatus(provider, requestSignal);
        if (current.state !== "ready" || current.activeDeviceId !== deviceId) {
          throw new Error(`The active ${musicProviderName(provider)} Connect device changed.`);
        }
        if (current.controls?.shuffle == null || current.controls.disallowed.includes("toggling_shuffle")) {
          throw new Error(`Shuffle is unavailable on this ${musicProviderName(provider)} Connect device.`);
        }
        return current.controls.shuffle;
      };
      const waitForShuffle = async (enabled: boolean) => {
        while (await shuffleOnDevice() !== enabled) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      };
      if (await shuffleOnDevice()) {
        await sendConnectCommand(provider, { type: "shuffle", enabled: false }, requestSignal);
        // Wait for the service to apply the change so the next command starts a new shuffle.
        await waitForShuffle(false);
      }
      await sendConnectCommand(provider, command, requestSignal);
      await waitForShuffle(true);
    };
    void run().catch(error => {
      if (!signal.aborted) setError({
        deviceId, signal, message: error instanceof Error ? error.message : `Could not control ${musicProviderName(provider)} playback.`,
      });
    }).finally(() => {
      request.current = false;
      setPending(undefined);
      if (!signal.aborted) refreshAfterCommand();
    });
  };

  return {
    shuffle: {
      pressed: pending === "reshuffle" || (shuffle ?? false),
      onPress: ready && shuffle !== null && !controls.disallowed.includes("toggling_shuffle")
        ? (reshuffle: boolean) => send({ type: "shuffle", enabled: reshuffle || !shuffle }, reshuffle && shuffle) : undefined,
    },
    repeat: {
      mode: repeat ?? "off",
      onPress: ready && nextMode ? () => send({ type: "repeat", mode: nextMode }) : undefined,
    },
    error: active && error?.deviceId === deviceId && error.signal === signal ? error.message : undefined,
  };
}
