/**
 * Shares one load between callers asking for the same key at the same time, and hands the
 * result to callers that come within `ttlMs` after it settled. A failed load isn't kept.
 *
 * The sidebar, the board and every open window ask for the same session lists; each answer
 * scans the host's whole agent store, so overlapping asks are answered once.
 */
export class SingleFlight<T> {
  private readonly pending = new Map<string, Promise<T>>();
  private readonly settled = new Map<string, { value: T; at: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  run(key: string, load: () => Promise<T>): Promise<T> {
    const kept = this.settled.get(key);
    if (kept && this.now() - kept.at < this.ttlMs) return Promise.resolve(kept.value);
    if (kept) this.settled.delete(key);
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;
    const promise = (async () => {
      try {
        const value = await load();
        this.settled.set(key, { value, at: this.now() });
        return value;
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, promise);
    return promise;
  }

  /** Forgets kept results, so the next ask loads again (for example after a change the caller made). */
  clear(key?: string): void {
    if (key === undefined) this.settled.clear();
    else this.settled.delete(key);
  }
}
