import type { AudioEvents, AudioMetadata, AudioPlayer, AudioStatus } from "expo-audio";
import { RATE_HOLD_MS, REALIGN_ABOVE, SyncTrim, carriedOver, positionAt, type SyncAnchor } from "./phoneSync";

export const PHONE_DEVICE_ID = "system";
export type PhonePlayer = Pick<AudioPlayer, "playing" | "isLoaded" | "volume" | "currentTime" | "duration" | "play" | "pause" | "seekTo" | "remove" | "setActiveForLockScreen" | "updateLockScreenMetadata"> & {
  isBuffering?: AudioPlayer["isBuffering"];
  /** Missing from players that never join a synced group. */
  setPlaybackRate?: AudioPlayer["setPlaybackRate"];
  /** Swaps the song in place; without it every song gets a new player. */
  replace?: AudioPlayer["replace"];
  /** Queues the next song in the native player, which moves on to it without a gap (null clears it). */
  queueNext?: AudioPlayer["queueNext"];
  addListener<Event extends "playbackStatusUpdate" | "remoteCommand">(event: Event, callback: AudioEvents[Event]): { remove(): void };
};
type Host = {
  create(source: string): PhonePlayer;
  /** Takes the phone's audio; `playing` when a song starts right after. */
  activate(playing: boolean): Promise<void>;
  mediaUrl(source: string): string;
  /** Starts downloading a song so it plays through a network change. */
  prefetch(source: string): void;
  metadata(): AudioMetadata;
  ownsOutput(): boolean;
  transport(action: string, details?: Record<string, unknown>): void;
  changed(): void;
  /** The server's clock less this phone's monotonic one (`performance.now`), when known. */
  serverOffset?(): number | null;
  /**
   * The exact start of a synced group (AVPlayer's preroll and host-clock start); without it the
   * phone starts with play() and rejoins with seeks, which land a few hundred ms off.
   */
  exactStart?: {
    prepare(player: PhonePlayer, position: number): Promise<void>;
    startAt(player: PhonePlayer, position: number, atHostMs: number, rate: number): Promise<{ lateMs: number; prepareMs: number; startsInMs: number; outputLatencyMs: number }>;
    /** Now on the host clock `startAt` is timed on (ms). */
    hostTimeMs(): number;
  };
  /** How long sound takes from the player to the ear: the listener's setting for this phone. */
  outputLatencyMs?(): number;
  /** Sets that, as another device's audio settings do. */
  setOutputLatencyMs?(ms: number): void;
  /** The system volume (0 to 1), as the phone's buttons set it; without one, the player's own is used. */
  systemVolume?(): number;
  setSystemVolume?(volume: number): void;
};

/** `atMs` on this phone's monotonic clock (`performance.now`), as a host time for `exactStart`. */
function hostTime(exact: NonNullable<Host["exactStart"]>, atMs: number) {
  return atMs + exact.hostTimeMs() - performance.now();
}

/** Between play() and the first sound, as near as can be told; corrected while playing. */
const START_LATENCY_MS = 60;
/** How often a playing phone in a group checks itself against the group. */
const SYNC_CHECK_MS = 200;
/** Expo maps medium to AVPlayer's time-domain pitch correction. Avoid spectral processing
 * on live rate changes and keep the same algorithm from preroll through release. */
const SYNC_PITCH = "medium";
/** Seeks to rejoin the group are at least this far apart, so one can land before the next. */
const REALIGN_COOLDOWN_MS = 1500;
/**
 * A rejoin that holds in step this long worked. One that doesn't (the phone stops or slips off
 * again: a stall the network can't fill) doubles the wait before the next, up to 16 times: each
 * rejoin stops, seeks and empties what was buffered, so rejoining every cooldown kept the phone
 * stopping and starting (a ~1.5 s loop) instead of letting it catch up.
 */
const REJOIN_SETTLED_MS = 5000;
const MAX_REJOIN_BACKOFF = 4;
/** Timelines this close are one start, told twice (clock conversions on the way move it a little). */
const SAME_START_MS = 20;
/** How far ahead an exact rejoin is first planned, before it's learned. */
const DEFAULT_PREPARE_MS = 300;
/** Learned per seek: how long a seek takes to take effect. */
const DEFAULT_SEEK_LATENCY_MS = 80;
/** A play still silent after this long is made again. */
const START_CHECK_MS = 1500;

type Sync = {
  epoch: number;
  /** None while held for the group's start. */
  anchor: SyncAnchor | null;
  /** Loaded and in place for the start. */
  ready: boolean;
  trim: SyncTrim;
  rate: number;
  /** When the rate last changed. */
  rateAt: number;
  startTimer: ReturnType<typeof setTimeout> | null;
  /** Counts starts, so one that was started again since doesn't act when it settles. */
  starts: number;
  /** Rejoins in a row that didn't hold. */
  rejoins: number;
  /** Since when it has played in step without a break; a rejoin holds once this lasts. */
  inStepSince: number | null;
};

/**
 * Executes the same output protocol as desktop, keeping all queue decisions in the core.
 * Every seek is exact (zero tolerance): by default iOS may land wherever is cheapest in the
 * file while reporting the time asked for, leaving the phone audibly off from where it thinks.
 */
export class PhonePlayback {
  private player: PhonePlayer | null = null;
  private subscription: { remove(): void } | null = null;
  private remoteSubscription: { remove(): void } | null = null;
  private loading: AbortController | null = null;
  private native: AudioStatus | null = null;
  private source: string | null = null;
  /** The song the core queued after this one; played straight away if this one ends. */
  private next: string | null = null;
  /** The song queued inside the native player itself, so it follows the current one without a gap. */
  private queued: string | null = null;
  private error: string | null = null;
  private ended = false;
  private busy = false;
  private intendedPlaying = false;
  /**
   * Paused for a skip until the core answers with the next song (or a seek, for a previous
   * that restarts). A skip lost to latency then can't leave the old song playing on.
   */
  private skipping = false;
  private localSeek: { position: number } | null = null;
  private previous: { position: number; at: number; playing: boolean } | null = null;
  private volume = 100;
  private metadataSignature = "";
  private startCheck: ReturnType<typeof setTimeout> | undefined;
  /**
   * The plays, pauses and seeks made on this phone (its own controls, the lock screen,
   * headphones): `seq` counts them, `playing` is what the latest left. Reports carry it and
   * the core takes it on, so these work without waiting on the server.
   */
  private control = { seq: 0, playing: false };
  /** Playing in step with other outputs, as one of a synced group. */
  private sync: Sync | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private seekLatencyMs = DEFAULT_SEEK_LATENCY_MS;
  private realigning = false;
  /** Learned: how long an exact restart takes to get ready, so a rejoin is planned that far ahead. */
  private prepareMs = DEFAULT_PREPARE_MS;
  private realignedAt = -Infinity;
  /** The player's position at the last check, to tell playing from stalled. */
  private progress: { time: number; at: number } | null = null;

  constructor(private host: Host) {}

  /** The system volume when this phone has one in reach (its buttons may have moved it), else the player's. */
  currentVolume() {
    const system = this.host.systemVolume?.();
    return system === undefined || !Number.isFinite(system) ? this.volume : Math.round(system * 100);
  }

  /** Whether this phone is in a synced group, so it keeps its clock close to the server's. */
  syncing() { return this.sync !== null; }

  /** Held for a group's start: load or seek in place, paused, and say when ready. */
  private hold(epoch: number) {
    this.clearSync();
    this.sync = { epoch, anchor: null, ready: false, trim: new SyncTrim(), rate: 1, rateAt: 0, startTimer: null, starts: 0, rejoins: 0, inStepSince: null };
    this.realignedAt = -Infinity;
    // About to play with the group: shown as playing, not paused.
    this.intendedPlaying = true;
  }

  private async held(epoch: number) {
    if (this.sync?.epoch !== epoch || this.sync.anchor) return;
    const player = this.player;
    player?.pause();
    // The pitch-keeping speed change set now, while paused: the first nudge in step with the group
    // would otherwise set it while playing, which rebuilds the player's audio (a dropout).
    player?.setPlaybackRate?.(1, SYNC_PITCH);
    // Ready only once in place and prepared, so the group's start is a start and nothing more.
    if (player && this.host.exactStart) {
      await this.host.exactStart.prepare(player, player.currentTime).catch(() => {});
    }
    if (this.sync?.epoch !== epoch || this.sync.anchor || this.player !== player) return;
    this.sync.ready = true;
    this.host.changed();
  }

  /** Plays alone again: no timeline, normal speed. */
  private clearSync() {
    if (this.sync?.startTimer) clearTimeout(this.sync.startTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
    if (this.sync && this.sync.rate !== 1) this.player?.setPlaybackRate?.(1, SYNC_PITCH);
    this.sync = null;
  }

  /** The group's start: song position `position` is heard at `atServerMs`. */
  private startSync(args: Record<string, unknown>) {
    const sync = this.sync;
    const epoch = Number(args.epoch);
    const position = Number(args.positionSeconds);
    const atServerMs = Number(args.atServerMs);
    if (!sync || sync.epoch !== epoch || !Number.isFinite(position) || !Number.isFinite(atServerMs)) return;
    // A timeline for a song this phone already left (or hasn't reached) isn't this song's.
    if (typeof args.source === "string" && !this.same(this.source, args.source)) return;
    const offset = (this.host.serverOffset?.() ?? null);
    const sent = Number(args.sentAtServerMs);
    // Before the clocks are compared, when the server sent it stands for now.
    const atMs = offset !== null ? atServerMs - offset : performance.now() + (Number.isFinite(sent) ? atServerMs - sent : 0);
    // Already playing with the group: the leading output's timeline moved (a song change), so
    // only the timeline changes; the checks below bring the phone onto it. The same for a start
    // still under way that is told its own timeline again (the server passes on the leading
    // output's): starting a second time would stop and restart the phone, cutting into the song.
    const moved = sync.anchor ? Math.abs(atMs - position * 1000 - (sync.anchor.atMs - sync.anchor.position * 1000)) : Infinity;
    if (sync.anchor && (sync.startTimer ? moved < SAME_START_MS : this.player?.playing)) {
      sync.anchor = { atMs, position };
      // A start under way stays; otherwise the timeline moved (a song change).
      if (sync.startTimer) sync.trim.reset(); else this.newTimeline(sync);
      this.host.changed();
      return;
    }
    if (sync.startTimer) clearTimeout(sync.startTimer);
    sync.startTimer = null;
    const start = ++sync.starts;
    sync.anchor = { atMs, position };
    sync.ready = false;
    sync.trim.reset();
    const player = this.player;
    if (!player) return;
    const latency = (this.host.outputLatencyMs?.() ?? 0);
    // play() goes out early by the time sound takes to start and to reach the ear.
    const wait = atMs - latency - START_LATENCY_MS - performance.now();
    const begin = () => {
      if (this.sync !== sync || this.player !== player || sync.starts !== start) return;
      sync.startTimer = null;
      this.intendedPlaying = true;
      this.ended = false;
      player.play();
      this.host.changed();
    };
    const exact = this.host.exactStart;
    if (exact) {
      // AVPlayer starts on the host clock when the group does, from where it was prepared while
      // held (or, late, as far into the song as the group is by then). `begin` only tells the
      // player's bookkeeping it plays; it runs once the start has happened, or as a fallback.
      const ahead = atMs - latency - performance.now();
      sync.startTimer = setTimeout(begin, Math.max(0, ahead) + 1000);
      void exact.startAt(player, position, hostTime(exact, atMs - latency), 1).then(started => {
        if (this.sync !== sync || this.player !== player || sync.starts !== start || !sync.startTimer) return;
        clearTimeout(sync.startTimer);
        sync.startTimer = setTimeout(begin, Math.max(0, started.startsInMs) + 30);
      }).catch(() => {});
    } else if (wait > 0) {
      // In place now, so starting is only a play().
      if (Math.abs(player.currentTime - position) > 0.02) void player.seekTo(position, 0, 0);
      sync.startTimer = setTimeout(begin, wait);
    } else {
      // Late: start from where the group already is.
      void this.realign(player, sync).then(begin);
    }
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => this.keepInStep(), SYNC_CHECK_MS);
  }

  /** Seeks to where the group is, allowing for the seek itself and the way to the ear. */
  private async realign(player: PhonePlayer, sync: Sync) {
    if (!sync.anchor || this.realigning) return;
    this.realigning = true;
    // Moved on since (another song, another start): what this rejoin learns no longer applies.
    const start = sync.starts;
    const current = () => this.sync === sync && this.player === player && sync.starts === start;
    // Starts again at normal speed, which the trim then knows.
    if (sync.rate !== 1) { sync.rate = 1; player.setPlaybackRate?.(1, SYNC_PITCH); }
    try {
      const latency = (this.host.outputLatencyMs?.() ?? 0);
      const exact = this.host.exactStart;
      if (exact) {
        // Stops, lands exactly and starts again on the timeline a moment from now: one short gap
        // that lands where the group is, instead of a seek that resumes a few hundred ms behind.
        const at = performance.now() + this.prepareMs;
        const started = await exact.startAt(player, Math.max(0, positionAt(sync.anchor, at + latency)), hostTime(exact, at), 1);
        if (!current()) return;
        this.prepareMs = Math.min(800, Math.max(120, this.prepareMs * 0.7 + (started.prepareMs + 60) * 0.3));
        // Measured only once it plays again.
        await new Promise(resolve => setTimeout(resolve, Math.max(0, started.startsInMs) + 100));
        if (!current()) return;
        this.progress = null;
        sync.trim.reset();
        return;
      }
      const target = positionAt(sync.anchor, performance.now() + this.seekLatencyMs + latency);
      const asked = performance.now();
      await player.seekTo(Math.max(0, target), 0, 0);
      if (!current()) return;
      this.progress = null;
      // Learn how long seeks really take here, so the next one lands closer.
      const took = performance.now() - asked;
      this.seekLatencyMs = Math.min(400, Math.max(20, this.seekLatencyMs * 0.7 + took * 0.3));
      sync.trim.reset();
    } catch {
      // The next check tries again.
    } finally {
      this.realigning = false;
    }
  }

  /**
   * The timeline moved on to another song: a start or rejoin still under way for the last one
   * is dropped, and the new song isn't held back by rejoins that failed on the old one.
   */
  private newTimeline(sync: Sync) {
    sync.trim.reset();
    sync.starts++;
    if (sync.startTimer) { clearTimeout(sync.startTimer); sync.startTimer = null; }
    sync.rejoins = 0;
    sync.inStepSince = null;
    this.realignedAt = -Infinity;
  }

  /** Whether a rejoin may go ahead: a cooldown after the last, longer after each that didn't hold. */
  private mayRejoin(sync: Sync, now: number) {
    return now - this.realignedAt >= REALIGN_COOLDOWN_MS * 2 ** Math.min(sync.rejoins, MAX_REJOIN_BACKOFF);
  }

  /** Compares what the phone plays with the group's timeline and corrects it. */
  private keepInStep() {
    const sync = this.sync;
    const player = this.player;
    if (!sync?.anchor || !player || sync.startTimer || this.busy || this.realigning || this.loading) return;
    // Stopped without being asked while the group plays: start again and rejoin it.
    if (!player.playing) {
      const now = performance.now();
      sync.inStepSince = null;
      if (this.intendedPlaying && !this.ended && this.native?.isLoaded && !this.native.isBuffering && this.mayRejoin(sync, now)) {
        this.realignedAt = now;
        sync.rejoins++;
        if (!this.host.exactStart) player.play();
        void this.realign(player, sync);
      }
      return;
    }
    const now = performance.now();
    const time = player.currentTime;
    // Only a phone that is really playing can be measured: while it buffers its position
    // stands still, and correcting then would only seek again and again.
    const last = this.progress;
    this.progress = { time, at: now };
    const advancing = !!last && now - last.at < SYNC_CHECK_MS * 3 && time - last.time > (now - last.at) / 1000 * 0.5;
    if (!advancing || !this.native?.isLoaded || this.native.isBuffering) {
      sync.trim.reset();
      sync.inStepSince = null;
      return;
    }
    const latency = (this.host.outputLatencyMs?.() ?? 0);
    // What reaches the ear now is what the player played `latency` ago.
    const error = time - latency / 1000 - positionAt(sync.anchor, now);
    if (Math.abs(error) > REALIGN_ABOVE) {
      sync.inStepSince = null;
      // A seek needs a moment to settle and show where it landed.
      if (!this.mayRejoin(sync, now)) return;
      this.realignedAt = now;
      sync.rejoins++;
      void this.realign(player, sync);
      return;
    }
    sync.inStepSince ??= now;
    if (now - sync.inStepSince >= REJOIN_SETTLED_MS) sync.rejoins = 0;
    sync.trim.observe(error, now);
    const rate = sync.trim.rate();
    // Back to normal speed at once; otherwise only every so often, and only for a real change.
    if (rate !== sync.rate && (rate === 1 || now - sync.rateAt >= RATE_HOLD_MS)) {
      sync.rate = rate;
      sync.rateAt = now;
      player.setPlaybackRate?.(rate, SYNC_PITCH);
    }
  }

  status() {
    return {
      currentSource: this.source,
      currentTime: this.player?.currentTime ?? 0,
      duration: this.player?.duration ?? 0,
      // Read from the player itself: its status reports come up to half a second apart, and a
      // play or pause has to show the moment it's pressed.
      isPlaying: !this.ended && (this.player?.playing ?? this.native?.playing ?? false),
      buffering: !!this.source && !this.error && (this.busy || this.skipping || !this.native?.isLoaded || !!(this.player?.isBuffering ?? this.native?.isBuffering) || (!!this.sync && (!this.sync.anchor || !!this.sync.startTimer))),
      ended: this.ended,
      error: this.error ?? this.native?.error ?? null,
      ...(this.control.seq > 0 ? { control: { ...this.control } } : {}),
      // Can play in step with other outputs (session.rs `syncV1`), following the leading
      // output's timeline across song changes (`anchorFollowV1`).
      syncV1: true,
      anchorFollowV1: true,
      ...this.syncStatus(),
    };
  }

  private syncStatus(): { syncReady?: number | null; syncResyncDelayMs?: number; resyncDelayMs?: number; syncAnchor?: { atServerMs: number; positionSeconds: number }; syncErrorMs?: number } {
    const sync = this.sync;
    if (!sync) return {};
    const offset = (this.host.serverOffset?.() ?? null);
    const error = sync.trim.error();
    return {
      syncReady: sync.ready && !sync.anchor ? sync.epoch : null,
      // Lead time the group's start must leave: this phone starts early by its start-up and
      // speaker delays.
      syncResyncDelayMs: Math.max(0, Math.round((this.host.outputLatencyMs?.() ?? 0) + START_LATENCY_MS)),
      resyncDelayMs: 0,
      ...(sync.anchor && offset !== null ? { syncAnchor: { atServerMs: sync.anchor.atMs + offset, positionSeconds: sync.anchor.position } } : {}),
      ...(error !== null ? { syncErrorMs: error * 1000 } : {}),
    };
  }

  /** Whether this phone means to be playing, as opposed to loading or skipping while paused. */
  wantsToPlay() { return this.intendedPlaying; }

  /** The same song by either name: the server's source for a download, or the download's own address. */
  private same(loaded: string | null, source: string) {
    if (!loaded) return false;
    if (loaded === source) return true;
    try { return this.host.mediaUrl(loaded) === this.host.mediaUrl(source); } catch { return false; }
  }

  /** Whether `source` (by either name) is the song this phone holds. */
  holds(source: string) { return !!this.player && this.same(this.source, source); }

  /** Sets the song to follow this one, for a session that runs this phone by itself. */
  queueAfter(source: string | null) { this.setNext(source); }

  /** Whether `source` is loaded here and ready to be played, paused or sought by this phone. */
  controls(source: string | null | undefined) {
    return !!source && source === this.source && !!this.player && !this.loading && !this.error && !this.native?.error;
  }

  private changedHere(playing: boolean) {
    this.control = { seq: this.control.seq + 1, playing };
  }

  /** A play, pause or seek decided by the core before it heard of this phone's latest own one. */
  private overruled(args: Record<string, unknown>) {
    return typeof args.control === "number" && args.control < this.control.seq;
  }

  /**
   * A skip forward while this phone plays alone: on to the song the core queued here at once, as
   * at a song's end; the core moves its queue on when it hears (session.rs, "moved on to the
   * queued song by itself"). Nothing waits on the server, so a skip from the lock screen keeps
   * sound going and iOS doesn't suspend the app meanwhile. False when nothing is queued here.
   */
  skipToQueued() {
    const next = this.next;
    if (!next || next === this.source || !this.player || this.loading || this.sync || !this.host.ownsOutput()) return false;
    const playing = this.intendedPlaying || this.player.playing;
    this.skipping = false;
    this.ended = false;
    void this.load(next, 0, playing).catch(() => {});
    return true;
  }

  /** Sets the song after this one, queueing it in the native player where it can follow seamlessly. */
  private setNext(next: string | null) {
    this.next = next;
    this.queueNative();
  }

  /**
   * Hands `next` to the native player (AVQueuePlayer, ExoPlayer's playlist), which plays it on the
   * sample after the current song ends, as desktop's engine does. Without one (web, a song only on
   * the computer) the song still follows from `didJustFinish`, with a load between.
   */
  private queueNative() {
    const player = this.player;
    if (!player?.queueNext || this.loading || this.error) return;
    const next = this.next && this.next !== this.source && this.host.ownsOutput() ? this.next : null;
    if (next === this.queued) return;
    let url: string | null = null;
    try { url = next ? this.host.mediaUrl(next) : null; } catch { url = null; }
    player.queueNext(url ? { uri: url } : null);
    this.queued = url ? next : null;
  }

  /** The native player moved on to the queued song by itself, still playing: it is the current song now. */
  private advanced(player: PhonePlayer, status: AudioStatus) {
    const source = this.queued!;
    const sync = this.sync;
    if (sync?.anchor) {
      // The timeline runs on unbroken; only the song under it changed.
      sync.anchor = carriedOver(sync.anchor, this.native?.duration || status.duration || 0);
      this.newTimeline(sync);
    }
    this.queued = null;
    this.next = null;
    this.source = source;
    if (this.localSeek) { this.localSeek = null; this.busy = false; }
    this.ended = false;
    this.skipping = false;
    this.previous = null;
    this.native = status;
    this.metadataSignature = "";
    this.host.changed();
  }

  /** Preview a local seek immediately. Reports to the server still use the actual audio clock. */
  position() { return this.localSeek?.position ?? this.player?.currentTime ?? 0; }

  /** Pauses the current song while a skip goes to the core; false if nothing plays here. */
  holdForSkip() {
    if (!this.player || this.loading) return false;
    this.skipping = true;
    this.player.pause();
    this.host.changed();
    return true;
  }

  /**
   * Ends a skip hold the core settled without a new song or seek: `resume` when it had nothing
   * to skip to, otherwise (the skip never reached it) the pause becomes this phone's own.
   */
  endSkip(resume: boolean) {
    if (!this.skipping || !this.player) return;
    this.skipping = false;
    if (resume) {
      if (this.intendedPlaying) this.player.play();
    } else {
      this.intendedPlaying = false;
      this.changedHere(false);
    }
    this.host.changed();
  }

  /** Plays, pauses or seeks at once, for the listener holding this phone. */
  async local(action: "play" | "pause" | "seek", positionSeconds?: number) {
    const player = this.player;
    if (!player) return;
    this.clearSync();
    const held = this.skipping;
    this.skipping = false;
    if (action === "seek") {
      const position = Number(positionSeconds);
      if (!Number.isFinite(position) || position < 0) return;
      const seek = { position };
      this.localSeek = seek;
      this.changedHere(this.intendedPlaying);
      this.busy = true;
      this.ended = false;
      this.host.changed();
      try {
        await player.seekTo(position, 0, 0);
        if (this.localSeek === seek && held && this.intendedPlaying) player.play();
      } finally {
        // A later tap or a new song owns the clock now.
        if (this.localSeek === seek) {
          this.localSeek = null;
          this.busy = false;
          this.previous = null;
          this.host.changed();
        }
      }
      return;
    }
    const playing = action === "play";
    this.changedHere(playing);
    this.intendedPlaying = playing;
    if (playing) { this.ended = false; this.start(player); } else player.pause();
    this.host.changed();
  }

  /**
   * Plays, and makes sure it did: iOS can leave a play it accepted silent (its audio session
   * settling, a stream just opened), which only another pause and play would get going.
   */
  private start(player: PhonePlayer, tries = 3) {
    player.play();
    clearTimeout(this.startCheck);
    if (tries > 0) this.startCheck = setTimeout(() => {
      if (this.player !== player || !this.intendedPlaying || this.ended || this.busy || this.skipping || this.sync || this.error || player.playing) return;
      player.pause();
      this.start(player, tries - 1);
    }, START_CHECK_MS);
  }

  private observe(player: PhonePlayer, status: AudioStatus) {
    if (this.player !== player) return;
    if (status.didAdvance && this.queued) { this.advanced(player, status); return; }
    const previous = this.previous;
    const at = Date.now();
    this.native = status;
    if (status.didJustFinish) {
      // Like desktop's engine, move on to the queued song by itself. The core advances when it
      // sees the report, and the song keeps going even while the server is out of reach.
      const next = this.next;
      if (next && next !== this.source && this.host.ownsOutput()) {
        this.next = null;
        const sync = this.sync;
        if (sync?.anchor) {
          sync.anchor = carriedOver(sync.anchor, player.duration || status.duration || status.currentTime);
          this.newTimeline(sync);
          // Loading took the phone off the timeline: it rejoins as soon as the next song plays.
          void this.load(next, 0, true, true).then(() => { if (this.sync === sync && this.player) void this.realign(this.player, sync); }).catch(() => {});
          return;
        }
        void this.load(next, 0, true).catch(() => {});
        return;
      }
      this.ended = true;
    }
    // Lock-screen controls, headphone disconnection and interruptions are this phone's own
    // changes too; the core takes them on from the next report.
    // In a group, a pause the player made by itself (a stall, an interruption) isn't the
    // listener's: the phone plays on with the group instead of adopting it.
    if (!this.busy && !this.skipping && !this.sync && this.host.ownsOutput() && status.isLoaded && !status.isBuffering && !status.error && !this.ended && previous) {
      if (status.playing !== previous.playing && status.playing !== this.intendedPlaying) {
        this.intendedPlaying = status.playing;
        this.changedHere(status.playing);
      }
      const expected = previous.position + (previous.playing ? (at - previous.at) / 1000 : 0);
      if (Math.abs(status.currentTime - expected) > 2.5) this.changedHere(this.intendedPlaying);
    }
    this.previous = { position: status.currentTime, at, playing: status.playing };
    this.host.changed();
  }

  private async ready(player: PhonePlayer, signal: AbortSignal) {
    const started = Date.now();
    while (!player.isLoaded) {
      if (signal.aborted || this.player !== player) throw new Error("Playback was stopped.");
      if (this.native?.error) throw new Error(this.native.error);
      if (Date.now() - started > 10_000) throw new Error("The song took too long to load on this phone. Please try again.");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (signal.aborted || this.player !== player) throw new Error("Playback was stopped.");
  }

  private async load(source: string, position: number, autoplay: boolean, keepSync = false) {
    const sync = this.sync;
    // The next song goes into the same player: removing it lets expo-audio end the audio session,
    // and iOS won't start one again from the background, so a skip there fell silent.
    const kept = this.player?.replace && !this.error && !this.native?.error ? this.player : null;
    this.release(kept);
    if (keepSync && sync) {
      // A new player plays at normal speed; the group's timeline carries on.
      this.sync = sync;
      sync.rate = 1;
      sync.trim.reset();
      this.syncTimer = setInterval(() => this.keepInStep(), SYNC_CHECK_MS);
    }
    const controller = new AbortController();
    this.loading = controller;
    this.source = source;
    // Replacing the song drops whatever was queued natively behind the old one.
    this.queued = null;
    this.busy = true;
    this.intendedPlaying = autoplay;
    try {
      const url = this.host.mediaUrl(source);
      await this.host.activate(autoplay);
      if (controller.signal.aborted || !this.host.ownsOutput()) throw new Error("This phone is no longer the selected output.");
      const player = kept ?? this.host.create(url);
      this.player = player;
      if (kept) {
        // Starting further in, it stays silent until it's there rather than playing from the top first.
        if (!autoplay || position > 0) kept.pause();
        kept.replace!(url);
      } else {
        // With the system volume in charge, the player itself stays at full.
        player.volume = this.host.setSystemVolume ? 1 : this.volume / 100;
        this.subscription = player.addListener("playbackStatusUpdate", status => this.observe(player, status));
        this.remoteSubscription = player.addListener("remoteCommand", event => {
          if (this.player === player && this.host.ownsOutput() && (event.action === "next" || event.action === "previous")) {
            this.host.transport(event.action);
          }
        });
      }
      await this.ready(player, controller.signal);
      // A new song already starts at its start. Seeking there anyway restarted it whenever this
      // landed late (a busy moment after a skip), with the swapped-in song already playing.
      if (position > 0) await player.seekTo(position, 0, 0);
      if (controller.signal.aborted || !this.host.ownsOutput()) throw new Error("Playback was stopped.");
      const metadata = this.host.metadata();
      player.setActiveForLockScreen(true, metadata, { showSeekForward: false, showSeekBackward: false, showNextTrack: true, showPreviousTrack: true });
      this.metadataSignature = JSON.stringify(metadata);
      // In a group: set while not yet playing, as when held for a start.
      if (keepSync && sync) player.setPlaybackRate?.(1, SYNC_PITCH);
      if (autoplay) this.start(player);
    } catch (reason) {
      if (!controller.signal.aborted) {
        this.error = reason instanceof Error ? reason.message : "Couldn't play this song on your phone.";
        this.player?.pause();
      }
      throw reason;
    } finally {
      if (this.loading === controller) {
        this.busy = false;
        this.loading = null;
        // A next song set while this one loaded (the core's queue command lands mid-load after an
        // end this phone moved on from by itself) couldn't be queued natively then; the core won't
        // send it again, so without this every later song started after a load's gap.
        this.queueNative();
        this.host.changed();
      }
    }
  }

  async execute(command: string, args: Record<string, unknown>): Promise<unknown> {
    // A synced group's load, seek or play is held for the group's start; any other plays alone.
    const epoch = (args.sync as { epoch?: unknown } | null | undefined)?.epoch;
    const holding = typeof epoch === "number" && !this.overruled(args) && ["load_native_audio", "seek_native_audio", "play_native_audio"].includes(command);
    if (holding) this.hold(epoch);
    else if (["load_native_audio", "seek_native_audio", "play_native_audio", "pause_native_audio"].includes(command)) this.clearSync();
    const result = await this.run(command, args, holding);
    if (holding) await this.held(epoch);
    return result;
  }

  private async run(command: string, args: Record<string, unknown>, holding: boolean): Promise<unknown> {
    switch (command) {
      case "sync_native_audio":
        this.startSync(args);
        return null;
      case "select_native_audio_device":
        if (args.deviceId !== PHONE_DEVICE_ID) throw new Error("This phone uses its system audio output.");
        await this.host.activate(false);
        return null;
      case "load_native_audio": {
        if (typeof args.source !== "string") throw new Error("The song has no audio source.");
        const next = typeof args.nextSource === "string" ? args.nextSource : null;
        if (next) this.host.prefetch(next);
        // Played or paused as this phone last left it, if that came after the core decided.
        const autoplay = holding ? false : this.overruled(args) ? this.control.playing : args.autoplay === true;
        const position = Number(args.positionSeconds) || 0;
        const player = this.player;
        // Already on this song (this phone skipped to it before the core caught up): play on
        // from where it is instead of loading it again from the start.
        // By either name: carrying on from downloads played while the server was away, the core
        // names the song by its own source.
        if (!holding && this.same(this.source, args.source) && player && !this.loading && !this.error && !this.native?.error) {
          this.skipping = false;
          this.ended = false;
          this.source = args.source;
          // This phone's own position stands when its own control is newer than the core's.
          if (!this.overruled(args) && Math.abs(player.currentTime - position) > 2) await player.seekTo(position, 0, 0);
          this.intendedPlaying = autoplay;
          if (autoplay) this.start(player); else player.pause();
          this.setNext(next);
          this.host.changed();
          return null;
        }
        await this.load(args.source, position, autoplay, holding);
        this.setNext(next);
        return null;
      }
      case "play_native_audio":
        if (this.overruled(args)) return null;
        this.skipping = false;
        // Held: it plays when the group starts.
        if (holding) return null;
        if ((this.error || this.native?.error) && this.source) await this.load(this.source, this.player?.currentTime ?? 0, true);
        else { this.ended = false; this.intendedPlaying = true; if (this.player) this.start(this.player); }
        return null;
      case "pause_native_audio":
        if (this.overruled(args)) return null;
        this.skipping = false;
        this.intendedPlaying = false;
        this.player?.pause();
        return null;
      case "seek_native_audio": {
        if (this.overruled(args)) return null;
        const position = Number(args.positionSeconds);
        if (!Number.isFinite(position) || position < 0) throw new Error("Invalid playback position.");
        const player = this.player;
        const held = this.skipping;
        this.skipping = false;
        this.busy = true;
        this.ended = false;
        try { if (player) await player.seekTo(position, 0, 0); } finally { this.busy = false; this.previous = null; }
        // A previous that restarts the song arrives as a seek; play on from the start.
        if (!holding && held && player && this.player === player && this.intendedPlaying) player.play();
        return null;
      }
      case "queue_native_audio":
        this.setNext(typeof args.source === "string" ? args.source : null);
        if (this.next) this.host.prefetch(this.next);
        return null;
      case "warm_native_audio":
        if (typeof args.source === "string") this.host.prefetch(args.source);
        return null;
      case "set_native_audio_volume":
        this.volume = Math.min(100, Math.max(0, Number(args.volume) || 0));
        if (this.host.setSystemVolume) this.host.setSystemVolume(this.volume / 100);
        else if (this.player) this.player.volume = this.volume / 100;
        return null;
      case "native_audio_volume": return this.currentVolume();
      case "native_audio_settings": return { version: 1, selectedOutputId: PHONE_DEVICE_ID, presets: [], normalization: "off", normalizationTargetLufs: -18, outputs: [{ id: PHONE_DEVICE_ID, name: "Phone", enabled: true, volume: this.currentVolume(), exclusiveMode: false, resyncDelayMs: 0, latencyMs: (this.host.outputLatencyMs?.() ?? 0), presetId: null }] };
      case "set_output_settings": {
        // Only the delay is the phone's to change; it has no presets, modes or other outputs.
        const change = (args.change ?? {}) as Record<string, unknown>;
        if (typeof change.latencyMs !== "number" || !Number.isFinite(change.latencyMs) || !this.host.setOutputLatencyMs) throw new Error("This audio setting isn't available on the phone.");
        this.host.setOutputLatencyMs(change.latencyMs);
        return null;
      }
      default: throw new Error("This audio setting isn't available on the phone.");
    }
  }

  updateMetadata() {
    if (!this.player || this.loading) return;
    const metadata = this.host.metadata();
    const signature = JSON.stringify(metadata);
    // Updating iOS metadata re-registers remote commands; position reports need no refresh.
    if (signature !== this.metadataSignature) {
      this.player.updateLockScreenMetadata(metadata);
      this.metadataSignature = signature;
    }
  }

  /** Stops and removes the player; `keep`, the next song's, stays as it is with its listeners. */
  release(keep: PhonePlayer | null = null) {
    this.clearSync();
    clearTimeout(this.startCheck);
    this.loading?.abort();
    this.loading = null;
    if (!keep) {
      this.subscription?.remove();
      this.subscription = null;
      this.remoteSubscription?.remove();
      this.remoteSubscription = null;
    }
    this.metadataSignature = "";
    const player = this.player;
    this.player = null;
    this.source = null;
    this.localSeek = null;
    this.next = null;
    this.queued = null;
    this.native = null;
    this.error = null;
    this.ended = false;
    this.busy = false;
    this.previous = null;
    this.intendedPlaying = false;
    this.skipping = false;
    if (player && player !== keep) {
      player.pause();
      player.setActiveForLockScreen(false);
      player.remove();
    }
  }
}
