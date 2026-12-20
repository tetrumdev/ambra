import { createAudioPlayer } from "expo-audio";
import { useEffect } from "react";
import type { Track } from "../../desktop/src/types/music";
import { configureAudioSession } from "./audioSession";
import { clearOfflineSession, handOverToServer, lastServerPosition, lastServerQueue, notifySession, setOfflineSession, type QueueItem, type QueueSnapshot, type SessionView } from "./client";
import { downloadsSnapshot, phoneDownloadUrl, phonePlayableDownload } from "./downloads";
import { phoneEndpointInfo, phoneEngine, watchPhoneEngine } from "./phoneEndpoint";
import { PHONE_DEVICE_ID, PhonePlayback } from "./phonePlayback";
import { setSystemVolume, systemVolume } from "../modules/ambra-activity/src";

/**
 * Playback with no server: songs downloaded to this phone, played from its encrypted copies
 * through the native loopback player. It presents the same session shape as the server's
 * core (`client.ts`), so the player, queue and menus work unchanged while offline.
 *
 * It runs the phone's own player (`phoneEndpoint.ts`), so a song the phone was playing for the
 * server plays on untouched, and the next one starts in the same player: iOS won't start a new
 * one from the background, so with the screen off a new player stayed silent. Back in reach,
 * the server takes on where the phone got to (`handBack`).
 */
export class OfflineSession {
  private queue: QueueSnapshot = { version: 1, current: null, upcoming: [], history: [], tracks: [] };
  private revision = 0;
  private queueRevision = 0;
  private engine: PhonePlayback;
  /** Whether this session made the player, rather than running the phone's own. */
  private owns: boolean;
  /** The download addresses of the song loaded and the one queued to follow it in the player. */
  private loadedUrl: string | null = null;
  private queuedUrl: string | null = null;
  private endedSource: string | null = null;
  private sampledAt = Date.now();
  private released = false;
  private current: SessionView;
  private stopWatching = () => {};

  /** Where the server's song had got to: it starts there, not from the top, when first played here. */
  private resume: { id: string; positionSeconds: number } | null;

  constructor(private urlFor: (id: string) => string | null, private changed: () => void, queue: QueueSnapshot | null = null, shared: PhonePlayback | null = null, resume: { id: string; positionSeconds: number } | null = null) {
    this.resume = resume;
    this.owns = !shared;
    this.engine = shared ?? new PhonePlayback({
      create: source => createAudioPlayer(source, { updateInterval: 500, keepAudioSessionActive: true, allowsExternalPlayback: false }),
      activate: () => configureAudioSession(true),
      mediaUrl: phonePlayableDownload,
      prefetch: () => {},
      metadata: () => {
        const track = this.track();
        return { title: track?.name ?? "Ambra", artist: track?.artist, albumTitle: track?.album, artworkUrl: track?.cover || undefined };
      },
      ownsOutput: () => !this.released,
      transport: (action, details) => { void this.command(action, details).catch(() => {}); },
      changed: () => this.update(),
      systemVolume,
      setSystemVolume,
    });
    // Carries on from the server's queue.
    if (queue) this.adopt(queue);
    this.attach();
    if (shared) this.stopWatching = watchPhoneEngine(() => this.update());
    this.current = this.build();
  }

  /** The song the phone is already playing plays on: the queue moves to it, rather than loading another. */
  private attach() {
    const source = this.engine.status().currentSource;
    if (!source) return;
    const holds = (item: QueueItem | null) => {
      const url = item && this.urlFor(item.globalTrackId);
      return !!url && this.engine.holds(url);
    };
    if (!holds(this.queue.current)) {
      // This phone skipped ahead before the server heard: on to that song.
      const ahead = this.queue.upcoming.findIndex(holds);
      if (ahead < 0) return;
      this.step(ahead);
    }
    this.loadedUrl = source;
    this.queueNext();
  }

  private track(): Track | undefined {
    const id = this.queue.current?.globalTrackId;
    return (this.queue.tracks as Track[] | undefined)?.find(track => track.globalId === id);
  }

  private build(): SessionView {
    const status = this.engine.status();
    return {
      instanceId: "offline",
      revision: this.revision,
      playing: status.isPlaying,
      positionSeconds: !status.currentSource && this.resume?.id === this.queue.current?.globalTrackId ? this.resume!.positionSeconds : status.currentTime,
      duration: status.duration || this.track()?.durationSeconds || 0,
      buffering: status.buffering,
      error: status.error,
      // Looks as it does with the server: playing on this phone.
      output: { endpointId: "offline", deviceId: PHONE_DEVICE_ID, endpointName: "This phone", deviceName: "This phone" },
      outputOnline: true,
      loadedSource: status.currentSource,
      queueRevision: this.queueRevision,
      queue: this.queue,
    };
  }

  private update() {
    if (this.released) return;
    const status = this.engine.status();
    // The player went on to the queued song by itself, without a gap: the queue follows.
    if (this.queuedUrl && status.currentSource === this.queuedUrl && status.currentSource !== this.loadedUrl) {
      const next = this.nextPlayable();
      if (next >= 0) this.step(next);
      this.loadedUrl = status.currentSource;
      this.queuedUrl = null;
      this.queueRevision++;
      this.queueNext();
    }
    this.revision++;
    this.sampledAt = Date.now();
    this.current = this.build();
    this.changed();
    if (status.ended && status.currentSource && status.currentSource !== this.endedSource) {
      this.endedSource = status.currentSource;
      void this.command("next").catch(() => {});
    }
  }

  view = () => this.current;
  /** Seconds since the shown position was true. */
  age = () => (Date.now() - this.sampledAt) / 1000;

  /** Upcoming songs that aren't downloaded here stay queued for the server, and are passed over here. */
  private nextPlayable() {
    return this.queue.upcoming.findIndex(item => !!this.urlFor(item.globalTrackId));
  }

  /** Makes the upcoming song at `index` current, the current one played. */
  private step(index: number) {
    const { current, upcoming, history = [] } = this.queue;
    const played = current ? [...history, { ...current, historyId: `${Date.now()}`, playedAt: new Date().toISOString() }] : history;
    this.queue = { ...this.queue, history: played.slice(-200), current: upcoming[index], upcoming: upcoming.filter((_, at) => at !== index) };
  }

  /** Queues the next downloaded song in the player itself, so it follows without a gap or a wait on the app. */
  private queueNext() {
    const next = this.nextPlayable();
    this.queuedUrl = next >= 0 ? this.urlFor(this.queue.upcoming[next].globalTrackId) : null;
    this.engine.queueAfter(this.queuedUrl);
  }

  private async load(autoplay: boolean, position = 0) {
    const track = this.track();
    if (!track) {
      if (this.owns) this.engine.release();
      else await this.engine.execute("pause_native_audio", {});
      this.loadedUrl = null;
      this.update();
      return;
    }
    const url = this.urlFor(track.globalId);
    if (!url) throw new Error(`${track.name} isn't downloaded to this phone.`);
    if (this.resume?.id === track.globalId) position = this.resume.positionSeconds;
    this.resume = null;
    this.loadedUrl = url;
    this.queuedUrl = null;
    this.endedSource = null;
    await this.engine.execute("load_native_audio", { source: url, positionSeconds: position, autoplay });
    this.queueNext();
  }

  /** Songs that aren't downloaded here can't play here: the current one moves on to one that is. */
  async change(change: (queue: QueueSnapshot, revision: number) => QueueSnapshot, play: boolean) {
    this.adopt(change(this.queue, this.queueRevision));
    const url = this.queue.current ? this.urlFor(this.queue.current.globalTrackId) : null;
    if (play || url !== this.loadedUrl) await this.load(play);
    else this.queueNext();
    this.update();
  }

  private adopt(next: QueueSnapshot) {
    this.queue = next;
    if (next.current && !this.urlFor(next.current.globalTrackId)) {
      const playable = next.upcoming.findIndex(item => !!this.urlFor(item.globalTrackId));
      this.queue = playable >= 0
        ? { ...next, current: next.upcoming[playable], upcoming: next.upcoming.filter((_, at) => at !== playable) }
        : { ...next, current: null };
    }
    this.queueRevision++;
  }

  async command(action: string, details: Record<string, unknown> = {}) {
    if (action === "play" || action === "pause" || action === "toggle") {
      const status = this.engine.status();
      if (!status.currentSource || status.ended) return this.load(action !== "pause");
      const pause = action === "pause" || (action === "toggle" && status.isPlaying);
      await this.engine.execute(pause ? "pause_native_audio" : "play_native_audio", {});
    } else if (action === "seek") {
      await this.engine.execute("seek_native_audio", { positionSeconds: Math.max(0, Number(details.positionSeconds) || 0) });
    } else if (action === "next" || action === "previous") {
      const { current, upcoming, history = [] } = this.queue;
      if (action === "previous" && this.engine.status().currentTime > 3) {
        await this.engine.execute("seek_native_audio", { positionSeconds: 0 });
        return;
      }
      if (action === "next") {
        const next = this.nextPlayable();
        if (next < 0) { await this.engine.execute("pause_native_audio", {}); return; }
        this.step(next);
      } else {
        const last = history.at(-1);
        if (!last) { await this.engine.execute("seek_native_audio", { positionSeconds: 0 }); return; }
        const { historyId: _id, playedAt: _at, ...previous } = last;
        this.queue = { ...this.queue, history: history.slice(0, -1), current: previous, upcoming: current ? [current, ...upcoming] : upcoming };
      }
      this.queueRevision++;
      await this.load(true);
    } else if (action === "volume") {
      await this.engine.execute("set_native_audio_volume", { volume: Number(details.volume) || 0 });
    }
    this.update();
  }

  /**
   * The server is back. Playing here, and unless something else is playing there, it takes on
   * this phone's queue, with the phone as its output, at the phone's position: what is heard here
   * carries on, not what the server last had. The phone's player plays on throughout. Paused
   * here, the server's session stands and the player moves on to its song.
   */
  async handBack() {
    const phone = phoneEndpointInfo();
    const status = this.engine.status();
    const playing = status.isPlaying || (status.buffering && this.engine.wantsToPlay());
    if (this.owns || !phone?.id || !status.currentSource || !playing) return;
    await handOverToServer(this.queue, { endpointId: phone.id, deviceId: PHONE_DEVICE_ID, endpointName: phone.name, deviceName: phone.name }, () => {
      const status = this.engine.status();
      return { positionSeconds: status.currentTime, playing: status.isPlaying || (status.buffering && this.engine.wantsToPlay()) };
    });
  }

  release() {
    this.released = true;
    this.stopWatching();
    if (this.owns) this.engine.release();
  }
}


/**
 * While the server is out of reach, songs downloaded here play from this phone alone; back in
 * reach, the server catches up to the phone before the session goes back to it.
 */
export function useOfflineSession(active: boolean) {
  useEffect(() => {
    if (!active || downloadsSnapshot().phone.size === 0) return;
    const session = new OfflineSession(phoneDownloadUrl, notifySession, lastServerQueue(), phoneEngine(), lastServerPosition());
    setOfflineSession(session);
    return () => {
      void session.handBack().catch(() => {}).finally(() => {
        clearOfflineSession(session);
        session.release();
      });
    };
  }, [active]);
}
