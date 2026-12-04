import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { command, endpointRequest, type Output } from "./client";
import { phoneEndpointInfo, subscribePhoneEndpoint } from "./phoneEndpoint";
import { PHONE_DEVICE_ID } from "./phonePlayback";
import { setSystemVolume, subscribeSystemVolume, systemVolume } from "../modules/ambra-activity/src";

export const outputKey = (output: Output) => `${output.endpointId}:${output.deviceId}`;
const clamp = (level: number) => Math.min(100, Math.max(0, Math.round(level)));

/**
 * Each playing output's own level, as desktop's volume menu keeps them: read from its endpoint while
 * `active`, this phone's from the system volume as its buttons move it. Levels go out as the finger
 * moves, at most every 80 ms per output.
 */
export function useOutputVolumes(playing: Output[], active: boolean, onError?: (reason: unknown) => void) {
  const phone = useSyncExternalStore(subscribePhoneEndpoint, phoneEndpointInfo);
  const phoneKey = phone?.id ? outputKey({ endpointId: phone.id, endpointName: phone.name, deviceId: PHONE_DEVICE_ID, deviceName: "This phone" }) : null;
  const playingPhone = playing.find(output => output.deviceId === PHONE_DEVICE_ID);
  const systemKey = playingPhone ? outputKey(playingPhone) : phoneKey;
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  // Levels just set, ahead of the render showing them, so a drag's steps build on one another.
  const latest = useRef(volumes);
  const remember = useCallback((id: string, level: number) => {
    latest.current = { ...latest.current, [id]: level };
    setVolumes(latest.current);
  }, []);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const sentAt = useRef(new Map<string, number>());
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); }, []);
  // Not while the finger is on this phone's slider, which would echo its own changes back at it.
  const touched = useRef(0);

  const playingKey = playing.map(outputKey).join("|");
  // Each output's own saved level, as desktop reads it (`native_audio_settings` there).
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    // Re-read while shown, so a level changed on another device (or by its buttons) shows here.
    const read = () => { for (const output of playing) {
      const id = outputKey(output);
      if (id === phoneKey) continue;
      void endpointRequest<{ outputs?: { id: string; volume?: number }[] }>(output.endpointId, "command", { method: "POST", body: JSON.stringify({ command: "native_audio_settings", args: {} }) })
        .then(settings => {
          const level = settings.outputs?.find(entry => entry.id === output.deviceId)?.volume;
          // Not while still sending its own level for it.
          if (!disposed && level !== undefined && !timers.current.has(id) && Date.now() - (sentAt.current.get(id) ?? 0) > 1500) remember(id, level);
        }).catch(() => {});
    } };
    read();
    const timer = setInterval(read, 2000);
    return () => { disposed = true; clearInterval(timer); };
    // playingKey names the outputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playingKey, phoneKey, active, remember]);

  useEffect(() => {
    if (!systemKey || !active) return;
    return subscribeSystemVolume(level => {
      if (Date.now() - touched.current < 400) return;
      remember(systemKey, Math.round(level * 100));
    });
  }, [systemKey, active, remember]);

  /** An output's level as last read or set; this phone's is its system volume until then. */
  const levelOf = (output: Output, from = volumes) =>
    from[outputKey(output)] ?? (output.deviceId === PHONE_DEVICE_ID && systemVolume ? Math.round(systemVolume() * 100) : 100);

  const setVolume = (output: Output, level: number) => {
    const id = outputKey(output);
    if (output.deviceId === PHONE_DEVICE_ID) touched.current = Date.now();
    remember(id, level);
    // This phone's level is its own system volume, set here whether or not it's playing.
    if (output.deviceId === PHONE_DEVICE_ID && setSystemVolume) { setSystemVolume(level / 100); return; }
    if (timers.current.has(id)) return;
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id);
      sentAt.current.set(id, Date.now());
      void command("volume", { volume: latest.current[id] ?? level, output }).catch(reason => onError?.(reason));
    }, 80));
  };

  /** As desktop's keys and wheel: every output moves by as much as the leading one does. */
  const setGroupVolume = (outputs: Output[], level: number) => {
    if (!outputs.length) return;
    const delta = level - levelOf(outputs[0], latest.current);
    for (const output of outputs) setVolume(output, clamp(levelOf(output, latest.current) + delta));
  };

  return { phoneKey, levelOf, setVolume, setGroupVolume };
}
