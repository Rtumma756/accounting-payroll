/**
 * Debounced cloud-sync scheduler, keyed by user+profile.
 *
 * The page used to keep ONE shared debounce timer: editing Company
 * books and then Personal books within the debounce window cancelled
 * Company's pending sync, and the next Company load overwrote the
 * browser copy with the older cloud books — the Company edit was
 * lost. Each key now debounces independently: a newer edit for the
 * SAME key supersedes the pending one (its snapshot contains the
 * older edit), edits for other keys never cancel it, and flush()
 * runs a pending sync immediately (before loading that profile's
 * cloud books, clearing, or signing out, so a pending edit can
 * never be overwritten by — or overwrite — what comes next).
 *
 * A save that already fired from its timer is tracked as in-flight
 * per key: flush()/flushAll() await it instead of returning while
 * the write is still running (sign-out / profile load must not race
 * a timer-fired save), and edits scheduled while a flush is in
 * progress are flushed too, not left on a timer nobody may wait for.
 */
export class DebouncedSyncScheduler<T> {
  private pending = new Map<string, { value: T; timer: ReturnType<typeof setTimeout> }>();
  private inFlight = new Map<string, Promise<void>>();
  private run: (key: string, value: T) => void | Promise<void>;
  private delayMs: number;

  constructor(run: (key: string, value: T) => void | Promise<void>, delayMs: number = 1200) {
    this.run = run;
    this.delayMs = delayMs;
  }

  /** Schedule `value` to sync after the debounce; replaces any
      pending value for the same key only. An in-flight save for the
      key is untouched — this value runs after it. */
  schedule(key: string, value: T): void {
    this.cancel(key);
    const timer = setTimeout(() => {
      this.pending.delete(key);
      void this.start(key, value);
    }, this.delayMs);
    this.pending.set(key, { value, timer });
  }

  /** Start a save now, tracked as in-flight for its key. Saves for
      the same key chain in order (a newer snapshot never overtakes
      an older in-flight one); other keys run independently. */
  private start(key: string, value: T): Promise<void> {
    const previous = this.inFlight.get(key);
    const promise = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => this.run(key, value))
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    // A timer-fired save may have no flush() awaiting it yet; keep
    // its rejection from surfacing as unhandled. A flush() that
    // arrives later still awaits `promise` itself and sees it.
    void promise.catch(() => undefined);
    return promise;
  }

  /** Drop the pending sync for one key (explicit save/clear/load
      failure supersedes it). Other keys are untouched. A save
      already in flight cannot be cancelled and still completes. */
  cancel(key: string): void {
    const entry = this.pending.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(key);
    }
  }

  cancelAll(): void {
    for (const key of [...this.pending.keys()]) this.cancel(key);
  }

  has(key: string): boolean {
    return this.pending.has(key);
  }

  /** Run one key's pending sync now and wait for it — including a
      save the timer already fired and any edit scheduled while
      waiting. No-op when nothing is pending or in flight. Safe to
      call concurrently: the pending entry is claimed synchronously,
      so the save runs exactly once and every caller awaits it. */
  async flush(key: string): Promise<void> {
    for (;;) {
      const entry = this.pending.get(key);
      const flight = this.inFlight.get(key);
      if (entry && !flight) {
        clearTimeout(entry.timer);
        this.pending.delete(key);
        await this.start(key, entry.value);
      } else if (flight) {
        // Timer-fired (or another flush's) save still running; a
        // pending newer edit runs after it on the next loop pass.
        await flight;
      } else {
        return;
      }
    }
  }

  /** Run every pending sync now and await every in-flight one
      (sign-out: an edit made inside the debounce window — or one
      whose timer already fired — must reach the cloud before the
      session goes). Edits scheduled while flushAll is running are
      flushed as well; it returns only when nothing is pending or
      in flight. */
  async flushAll(): Promise<void> {
    for (;;) {
      const keys = new Set([...this.pending.keys(), ...this.inFlight.keys()]);
      if (keys.size === 0) return;
      await Promise.all([...keys].map((key) => this.flush(key)));
    }
  }
}
