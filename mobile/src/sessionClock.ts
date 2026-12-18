import { estimateClockOffset, type ClockSample } from "../../desktop/src/utils/clockEstimate";

/** How long readings are kept: long enough to see the clocks drift apart. */
const WINDOW_MS = 120_000;
// A long projection interval keeps rounding in large clock offsets from dominating the slope.
const PROJECTION_MS = 2 ** 20;

/**
 * Maps the server's monotonic clock onto this phone: the quickest recent round trips, fitted
 * with the drift between the two clocks (`estimateClockOffset`, shared with desktop).
 */
export class SessionClock {
  private samples: ClockSample[] = [];
  private fit?: { from: number; until: number; at: number; offset: number | null; skew: number };

  reset() { this.samples = []; this.fit = undefined; }

  sample(serverTime: number, sent: number, received: number) {
    if (!Number.isFinite(serverTime) || received < sent) return;
    this.samples = [...this.samples.filter(sample => received - sample.at < WINDOW_MS),
      { offset: serverTime - (sent + received) / 2, roundTrip: received - sent, at: received }].slice(-60);
    this.fit = undefined;
  }

  recent(now: number) { return this.samples.some(sample => now - sample.at < 15_000); }

  /** The server's clock less this phone's at `now`, or null before any round trip. */
  offset(now: number) {
    if (!this.fit || now < this.fit.from || now >= this.fit.until) {
      let from = -Infinity;
      let until = Infinity;
      const valid = this.samples.filter(sample => {
        const expiration = sample.at + WINDOW_MS;
        if (now < expiration) { until = Math.min(until, expiration); return true; }
        from = Math.max(from, expiration);
        return false;
      });
      const offset = estimateClockOffset(valid, now);
      const projected = offset === null ? null : estimateClockOffset(valid, now + PROJECTION_MS);
      this.fit = { from, until, at: now, offset, skew: projected === null || offset === null ? 0 : (projected - offset) / PROJECTION_MS };
    }
    const { offset, skew, at } = this.fit;
    return offset === null ? null : offset + skew * (now - at);
  }

  age(serverTime: number | undefined, receivedAt: number, now: number) {
    const offset = this.offset(now);
    return Math.max(0, (offset !== null && serverTime !== undefined && Number.isFinite(serverTime)
      ? now + offset - serverTime : now - receivedAt) / 1000);
  }
}
