/** At most `max` events per `windowMs`, counted over a sliding window. */
export class RateLimit {
  private times: number[] = [];

  constructor(
    readonly max: number,
    readonly windowMs: number,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  /**
   * Counts one event if allowed; otherwise says how long until one is. `release` gives the slot
   * back, for an event that turned out not to happen (a review workspace Orca did not make).
   */
  take(): { ok: true; release: () => void } | { ok: false; retryAfterMs: number } {
    const t = this.clock();
    this.times = this.times.filter((x) => t - x < this.windowMs);
    if (this.times.length >= this.max) {
      return {
        ok: false,
        retryAfterMs: Math.max(0, (this.times[0] as number) + this.windowMs - t),
      };
    }
    this.times.push(t);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const i = this.times.indexOf(t);
        if (i >= 0) this.times.splice(i, 1);
      },
    };
  }
}
