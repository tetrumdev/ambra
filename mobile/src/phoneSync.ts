/**
 * The phone's part in a synced group (desktop's `native_audio/sync.rs`, for a player that can't
 * place single samples). The server gives every output the same timeline: song position
 * `position` is heard at `atMs` (here on this phone's monotonic clock). The phone starts as
 * close to it as it can, then keeps measuring what it plays against it: small errors are
 * nudged away by playing a touch faster or slower (pitch-corrected, inaudible), larger ones
 * by seeking to where the group is.
 */
export type SyncAnchor = { atMs: number; position: number };

/** Errors below this are left alone; trimming stops once back within `TRIM_STOP`. */
const TRIM_START = 0.012;
const TRIM_STOP = 0.004;
/** Beyond this a nudge would take too long: seek to the group instead. */
export const REALIGN_ABOVE = 0.25;
/** How far the rate may move from 1: 2% fixes 20 ms a second and stays unnoticeable on music. */
const MAX_RATE_CHANGE = 0.02;
/** A new rate is only set this long after the last: every change costs the player a little. */
export const RATE_HOLD_MS = 1000;
/** Spread each correction over several seconds so we can release it before overshooting. */
const TRIM_SECONDS = 4;
/** How quickly the measured error follows new readings; single readings jitter. */
const SMOOTHING_MS = 300;

/** The song position the group hears at `nowMs`. */
export function positionAt(anchor: SyncAnchor, nowMs: number) {
  return anchor.position + (nowMs - anchor.atMs) / 1000;
}

/** The same timeline carried over a song change: the song that ends at `endedAt` hands over to the next one's start. */
export function carriedOver(anchor: SyncAnchor, endedAt: number): SyncAnchor {
  return { atMs: anchor.atMs + (endedAt - anchor.position) * 1000, position: 0 };
}

/** Keeps a playing phone on the timeline. */
export class SyncTrim {
  private smoothed: number | null = null;
  private measuredAt = 0;
  private correction = 0;

  reset() { this.smoothed = null; this.correction = 0; }

  /** One reading: positive when the phone is ahead of the group. */
  observe(error: number, nowMs: number) {
    if (!Number.isFinite(error)) return;
    if (this.smoothed === null) this.smoothed = error;
    else {
      const elapsed = Math.max(0, nowMs - this.measuredAt);
      this.smoothed += (error - this.smoothed) * (elapsed / (SMOOTHING_MS + elapsed));
    }
    this.measuredAt = nowMs;
  }

  error() { return this.smoothed; }

  /** The playback rate that brings the phone back on the timeline; 1 when it's on it. */
  rate() {
    const error = this.smoothed;
    if (error === null) return 1;
    // Hold one rate through the correction. Recomputing it on each check makes AVPlayer
    // change speed every time the hold expires, even for a few ms of clock jitter.
    // Release on reaching the inner band or crossing the target between samples.
    if (this.correction && Math.sign(this.correction) * error <= TRIM_STOP) this.correction = 0;
    // A new delay (for example a speaker adjustment) can outgrow a small nudge.
    const magnitude = Math.abs(error);
    if (magnitude > TRIM_START && magnitude > 2 * Math.abs(this.correction) * TRIM_SECONDS) {
      this.correction = Math.max(-MAX_RATE_CHANGE, Math.min(MAX_RATE_CHANGE, error / TRIM_SECONDS));
    }
    return 1 - this.correction;
  }
}
