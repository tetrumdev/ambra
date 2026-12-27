import { createAudioPlayer } from "expo-audio";
import Constants from "expo-constants";
import { AppState, Platform } from "react-native";
import { configureAudioSession } from "./audioSession";
import * as SecureStore from "expo-secure-store";
import { type SessionView, Unpaired, clientId, command, offlineActive, currentTrack, endpointRequest, phoneMediaUrl, phonePlaybackSource, playingOutputs, prefetchMedia, refreshSession, sampleSyncClock, serverPlaying, sessionView, setLocalControl, setLocalPlayback, setPhoneArrival, subscribe, syncClockOffset } from "./client";
import { PHONE_DEVICE_ID, PhonePlayback } from "./phonePlayback";
import { flacOnServer, isPhoneDownloadUrl, phonePlayableDownload, phoneUrlForSource } from "./downloads";
import { playerSync, setSystemVolume, subscribeSystemVolume, systemVolume } from "../modules/ambra-activity/src";

export type PhoneEndpointInfo = { id: string; name: string; ready: boolean; error: string | null };

/**
 * How long this phone's sound takes to reach the ear beyond what the player reports, set by the
 * listener: Bluetooth and AirPlay speakers add a delay the phone can't measure. Playing in step
 * with other outputs, the phone plays that much earlier.
 */
// A new key: the old one could hold a delay left over from earlier builds.
const LATENCY_KEY = "ambra.phone.delayMs";
void SecureStore.deleteItemAsync("ambra.phone.latencyMs").catch(() => {});
/** None by default: outputs time themselves from their own clocks. A listener's own setting replaces it. */
let latencyMs = 0;
const latencyListeners = new Set<() => void>();
void SecureStore.getItemAsync(LATENCY_KEY).then(saved => {
  const value = Number(saved);
  if (saved !== null && Number.isFinite(value)) { latencyMs = value; for (const listener of latencyListeners) listener(); }
}).catch(() => {});
export const phoneLatencyMs = () => latencyMs;
export function subscribePhoneLatency(listener: () => void) { latencyListeners.add(listener); return () => { latencyListeners.delete(listener); }; }
export function setPhoneLatencyMs(value: number) {
  latencyMs = Math.round(Math.min(1000, Math.max(-200, value)));
  for (const listener of latencyListeners) listener();
  void SecureStore.setItemAsync(LATENCY_KEY, String(latencyMs)).catch(() => {});
}
let info: PhoneEndpointInfo | null = null;
const listeners = new Set<() => void>();
export const phoneEndpointInfo = () => info;
/**
 * This phone's one player, which plays downloads on by itself while the server is away
 * (`offlineSession.ts`): starting another from the background, iOS would leave it silent.
 */
let engine: PhonePlayback | null = null;
let engineWatcher: (() => void) | null = null;
export const phoneEngine = () => engine;
/** Hears every change in the phone's player, for the session running it while the server is away. */
export function watchPhoneEngine(watcher: () => void) {
  engineWatcher = watcher;
  return () => { if (engineWatcher === watcher) engineWatcher = null; };
}
export function subscribePhoneEndpoint(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
function publish(next: PhoneEndpointInfo | null) { info = next; for (const listener of listeners) listener(); }
type Job = { id: number; command: string; args: Record<string, unknown> };
const instanceId = () => `phone-${Date.now()}-${Math.random().toString(36).slice(2)}`;
/** The server shows the phone offline after this long without word from it. */
const QUIET_MS = 8000;
/**
 * Word to the server at least this often keeps the phone listed (the server waits 8 s); any
 * change goes out at once besides. Each report wakes the radio, which stays up a few seconds
 * after, so this is most of what listening costs the battery: once a second was 3,600 an hour.
 */
const KEEPALIVE_MS = 4000;
/** A play waits at most this long for the server to hear from this phone. */
const ARRIVAL_LIMIT_MS = 4000;
/**
 * The phone's own position is shown again once it drifts this far from the one last shown.
 * Small, because lyrics follow it: the first reading after a seek or skip is taken before the
 * audio has started moving, and only a later one corrects it.
 */
const LOCAL_DRIFT_SECONDS = 0.08;
/** Changes when a skip moves the queue, even onto another copy of the same song. */
const queueMark = (view: SessionView | null) => {
  const queue = view?.queue;
  return JSON.stringify([queue?.current?.globalTrackId ?? null, queue?.history?.length ?? 0, queue?.upcoming.length ?? 0]);
};

/** The phone reports presence and executes the core's output commands, just as desktop does. */
export function followPhoneOutput() {
  const abort = new AbortController();
  let player: PhonePlayback | null = null;
  let unsubscribe = () => {};
  let foreground: { remove(): void } | null = null;
  let heartbeat: ReturnType<typeof setTimeout> | null = null;
  // Wakes the clock readings when this phone joins a synced group.
  let wakeClock = () => {};
  let reportTimer: ReturnType<typeof setTimeout> | null = null;
  let depart = () => {};

  void clientId().then(async id => {
    if (abort.signal.aborted) return;
    const name = (Constants.deviceName || (Platform.OS === "ios" ? "iPhone" : "Android phone")).slice(0, 64);
    const descriptor = { id, name };
    const instance = instanceId();
    depart = () => { void endpointRequest(id, "departure", { method: "POST", body: JSON.stringify({ instanceId: instance }) }).catch(() => {}); };
    let lastContact = Date.now();
    let reporting = false;
    let reportAgain = false;
    const roundTrips: number[] = [];
    let signature = "";
    let owned = false;
    /** Opened, or back in front: once the server has heard from this phone, it takes the output. */
    let claim = true;
    let heard = false;
    /** Plays pressed here, waiting for the server to hear from this phone (`setPhoneArrival`). */
    const arriving = new Set<() => void>();
    const arrived = () => { for (const go of arriving) go(); };
    const here = { endpointId: id, deviceId: PHONE_DEVICE_ID, endpointName: name, deviceName: name };
    // The phone in hand is where a paused session plays next, not an output left from before
    // (speakers at home the phone just left). Something already playing stays where it is.
    // Tried as soon as the session arrives too, not only on the next presence report.
    const takeOutput = () => {
      // A play waiting on this phone's arrival claims it itself, before it plays.
      if (!claim || !heard || arriving.size || !sessionView() || offlineActive()) return;
      claim = false;
      if (!serverPlaying() && !ownsOutput()) void command("output", { output: here }).catch(() => {});
    };
    setPhoneArrival(async () => {
      if (!heard && !abort.signal.aborted) await new Promise<void>(resolve => {
        const go = () => { clearTimeout(timer); arriving.delete(go); resolve(); };
        const timer = setTimeout(go, ARRIVAL_LIMIT_MS);
        arriving.add(go);
      });
      if (!claim || !heard || abort.signal.aborted || offlineActive()) return null;
      claim = false;
      return serverPlaying() || ownsOutput() ? null : here;
    });
    publish({ ...descriptor, ready: false, error: null });
    // One of the outputs the session plays on: leading it, or following in step (a synced group).
    // With the server away, this phone is the only output there is.
    const ownsOutput = () => offlineActive() || playingOutputs(sessionView()).some(output => output.endpointId === id);
    const metadata = () => {
      const track = currentTrack(sessionView());
      return { title: track?.name ?? "Ambra", artist: track?.artist, albumTitle: track?.album, artworkUrl: track?.cover || undefined };
    };

    const report = async () => {
      if (abort.signal.aborted) return;
      if (reporting) { reportAgain = true; return; }
      reporting = true;
      try {
        // As desktop's remote_endpoint.rs: half the quickest round trip, and when the position
        // was read, so the core places it when it was true rather than when it arrived.
        const latencyMs = roundTrips.length ? Math.min(...roundTrips) / 2 : undefined;
        const started = performance.now();
        await endpointRequest(id, "presence", {
          method: "POST", signal: abort.signal,
          body: JSON.stringify({ name, instanceId: instance, devices: [{ id: PHONE_DEVICE_ID, name, isDefault: true, volume: player!.currentVolume() }], selectedDeviceId: PHONE_DEVICE_ID, status: player!.status(), latencyMs, sampledAtMs: started }),
        });
        roundTrips.push(performance.now() - started);
        if (roundTrips.length > 8) roundTrips.shift();
        if (!abort.signal.aborted) {
          lastContact = Date.now();
          if (!info?.ready) publish({ ...descriptor, ready: true, error: null });
          heard = true;
          if (arriving.size) arrived(); else takeOutput();
        }
      } catch (reason) {
        // Out of reach: a play goes on to downloads at once.
        arrived();
        if (reason instanceof Unpaired) { abort.abort(); player?.release(); }
        if (!abort.signal.aborted && !info?.ready) publish({ ...descriptor, ready: false, error: reason instanceof Error ? reason.message : "Couldn't connect this phone to the server." });
      } finally {
        reporting = false;
        if (reportAgain && !abort.signal.aborted) { reportAgain = false; reportTimer = setTimeout(() => { void report(); }, 50); }
      }
    };
    // While this phone plays the server's song, its screens follow its own player.
    let shownLocal: { playing: boolean; buffering: boolean; positionSeconds: number; at: number } | null = null;
    // Playing alone, the phone's own player is in charge of play, pause and seek (and its
    // screens follow it). In a group the server is, so every output moves together.
    const playsAlone = () => {
      const outputs = playingOutputs(sessionView());
      return outputs.length === 1 && outputs[0].endpointId === id;
    };
    const playsCore = () => playsAlone() && player!.controls(sessionView()?.loadedSource);
    const showLocal = () => {
      const status = player!.status();
      if (!playsCore()) { shownLocal = null; setLocalPlayback(null); return; }
      // Loading or skipping while paused stays paused on screen.
      const playing = status.isPlaying || (status.buffering && player!.wantsToPlay());
      const buffering = status.buffering;
      const positionSeconds = player!.position();
      const at = Date.now();
      const expected = shownLocal ? shownLocal.positionSeconds + (shownLocal.playing && !shownLocal.buffering ? (at - shownLocal.at) / 1000 : 0) : NaN;
      if (shownLocal && shownLocal.playing === playing && shownLocal.buffering === buffering
        && Math.abs(expected - positionSeconds) < LOCAL_DRIFT_SECONDS) return;
      shownLocal = { playing, buffering, positionSeconds, at };
      setLocalPlayback(shownLocal);
    };
    const changed = () => {
      if (player?.syncing()) wakeClock();
      const status = player!.status();
      // Readiness for a group's start goes out at once: the whole group waits on it.
      const next = JSON.stringify([status.currentSource, status.isPlaying, status.buffering, status.ended, status.error, status.control?.seq, status.syncReady ?? null, status.syncAnchor?.atServerMs ?? null]);
      if (next !== signature) { signature = next; void report(); }
      showLocal();
      engineWatcher?.();
    };
    player = new PhonePlayback({
      create: source => {
        const created = createAudioPlayer(source, { updateInterval: 500, keepAudioSessionActive: true, allowsExternalPlayback: false });
        // Keeping in step with a group nudges the speed a little; the pitch must not move with it.
        created.shouldCorrectPitch = true;
        return created;
      },
      activate: playing => configureAudioSession(true, playing),
      exactStart: playerSync ?? undefined,
      // A song downloaded to this phone plays from that copy, sparing the network; while the
      // server is away, songs are named by their download's own address.
      mediaUrl: source => {
        const download = isPhoneDownloadUrl(source) ? source : phoneUrlForSource(source);
        return download ? phonePlayableDownload(download) : phoneMediaUrl(phonePlaybackSource(source, flacOnServer));
      },
      prefetch: source => {
        const download = isPhoneDownloadUrl(source) ? source : phoneUrlForSource(source);
        if (!download) { prefetchMedia(phonePlaybackSource(source, flacOnServer)); return; }
        // A FLAC download is cut into segments on first play; done now, the next song starts at once.
        const playable = phonePlayableDownload(download);
        if (playable !== download) void fetch(playable).catch(() => {});
      },
      metadata,
      ownsOutput,
      changed,
      serverOffset: syncClockOffset,
      outputLatencyMs: phoneLatencyMs,
      setOutputLatencyMs: setPhoneLatencyMs,
      systemVolume,
      setSystemVolume,
      transport: (action, details) => {
        // A command lost to a network change is reconciled from the next report; only a
        // phone that is no longer the output stops.
        if (ownsOutput() && !abort.signal.aborted) void command(action, details).catch(() => { if (!ownsOutput()) player?.release(); });
      },
    });
    engine = player;
    // The phone's buttons move its level; clients see it from the next report, sent at once.
    const stopVolume = subscribeSystemVolume(() => { void report(); });
    abort.signal.addEventListener("abort", stopVolume, { once: true });
    setLocalControl((action, details) => {
      if (!player || !playsCore()) return false;
      const playing = player.status().isPlaying || (player.status().buffering && player.wantsToPlay());
      if (action === "play" || action === "pause" || action === "toggle") {
        void player.local(action === "toggle" ? (playing ? "pause" : "play") : action);
        return true;
      }
      if (action === "seek" && Number.isFinite(Number(details.positionSeconds))) {
        void player.local("seek", Math.max(0, Number(details.positionSeconds)));
        return true;
      }
      if (action === "startTrack") {
        // The core loads the new song next; only a lost request leaves this phone to pause.
        const held = player;
        if (!held.holdForSkip()) return false;
        return answer => { if (!answer) held.endSkip(false); };
      }
      // Skips this phone can make by itself, as the core would: on to the song queued here, or
      // back to the start (session.rs RESTART_AFTER_SECONDS). Nothing waits on the server.
      if (action === "next" && player.skipToQueued()) return true;
      if (action === "previous" && player.position() > 3) {
        void player.local("seek", 0);
        return true;
      }
      if (action === "next" || action === "previous") {
        // In the background, silence would let iOS suspend the app before the core's answer
        // loads the new song: the old one plays on until then.
        if (AppState.currentState !== "active") return false;
        // Silence the old song until the core moves on, so a slow or lost skip can't let it
        // play on. The core then loads the next song, or seeks for a previous that restarts.
        const before = queueMark(sessionView());
        const held = player;
        if (!held.holdForSkip()) return false;
        return answer => {
          if (!answer) held.endSkip(false);
          // A next with nothing after the current song leaves the queue as it was.
          else if (action === "next" && queueMark(answer) === before) held.endSkip(true);
        };
      }
      return false;
    });
    const sync = () => {
      const next = ownsOutput();
      if (next !== owned) {
        owned = next;
        if (!next) player?.release();
        void configureAudioSession(next).catch(() => {});
        changed();
      }
      if (next) player?.updateMetadata();
      showLocal();
      takeOutput();
    };
    unsubscribe = subscribe(sync);
    sync();
    foreground = AppState.addEventListener("change", state => {
      if (state === "active") {
        claim = true;
        if (Date.now() - lastContact > QUIET_MS) heard = false;
        void report();
        void refreshSession(abort.signal).catch(() => {});
      }
    });
    let quiet = false;
    const beat = () => {
      const silence = Date.now() - lastContact;
      // Out of reach: keep playing what is already downloaded, under this phone's own control,
      // until the server answers again. Only the server choosing another output stops it.
      if (!quiet && silence > QUIET_MS) {
        quiet = true;
        publish({ ...descriptor, ready: true, error: "Reconnecting…" });
      }
      if (silence <= QUIET_MS && quiet) {
        quiet = false;
        publish({ ...descriptor, ready: true, error: null });
      }
      // Each second in a synced group, which the server keeps in step from them; otherwise only
      // to stay listed.
      const syncing = player?.syncing() ?? false;
      if (syncing || silence >= KEEPALIVE_MS) void report();
      heartbeat = setTimeout(beat, syncing ? 1000 : Math.max(1000, KEEPALIVE_MS - (Date.now() - lastContact)));
    };
    heartbeat = setTimeout(beat, 1000);

    // Keeps the server's clock estimate fresh: every 2 s in a synced group, where milliseconds
    // matter, with a quick handful first; otherwise once a minute while on screen, so a group
    // can start at once, and never in the background. Joining a group wakes it (`changed`).
    void (async () => {
      let quick = 5;
      while (!abort.signal.aborted) {
        const syncing = player?.syncing() ?? false;
        if (syncing || AppState.currentState === "active") await sampleSyncClock(abort.signal).catch(() => {});
        if (syncing && quick > 0) quick--;
        if (!syncing) quick = 5;
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, syncing ? (quick > 0 ? 200 : 2000) : 60_000);
          if (!syncing) wakeClock = done;
          function done() { clearTimeout(timer); wakeClock = () => {}; abort.signal.removeEventListener("abort", done); resolve(); }
          abort.signal.addEventListener("abort", done, { once: true });
        });
      }
    })();
    await report();
    while (!abort.signal.aborted) {
      try {
        const jobs = await endpointRequest<Job[]>(id, "commands?wait=25", { signal: abort.signal });
        for (const job of jobs) {
          if (abort.signal.aborted) break;
          let result: { id: number; ok: boolean; value?: unknown; error?: string };
          try {
            // Playing on by itself, this phone hands its own queue and position to the server
            // first (`offlineSession.ts`); what the server asks meanwhile is from before.
            if (offlineActive() && ["load_native_audio", "play_native_audio", "pause_native_audio", "seek_native_audio", "queue_native_audio", "sync_native_audio"].includes(job.command)) {
              throw new Error("This phone is playing on its own until it catches the server up.");
            }
            if (["select_native_audio_device", "load_native_audio", "play_native_audio"].includes(job.command)) {
              await refreshSession(abort.signal);
              if (!ownsOutput()) throw new Error("This phone is no longer the selected output.");
            }
            const value = await player.execute(job.command, job.args ?? {});
            result = { id: job.id, ok: true, value };
          } catch (reason) { result = { id: job.id, ok: false, error: reason instanceof Error ? reason.message : "Phone playback failed." }; }
          await endpointRequest(id, "results", { method: "POST", signal: abort.signal, body: JSON.stringify(result) });
          void report();
        }
      } catch (reason) {
        if (reason instanceof Unpaired) { abort.abort(); player.release(); break; }
        if (!abort.signal.aborted) await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); abort.signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, 1000);
          abort.signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }).catch(reason => {
    if (!abort.signal.aborted) publish({ id: "", name: "Phone", ready: false, error: reason instanceof Error ? reason.message : "Couldn't prepare this phone for playback. Reopen Ambra to retry." });
  });

  return () => {
    depart();
    abort.abort();
    unsubscribe();
    foreground?.remove();
    if (heartbeat) clearTimeout(heartbeat);
    if (reportTimer) clearTimeout(reportTimer);
    setLocalControl(null);
    setPhoneArrival(null);
    setLocalPlayback(null);
    if (engine === player) engine = null;
    player?.release();
    publish(null);
    void configureAudioSession(false).catch(() => {});
  };
}
