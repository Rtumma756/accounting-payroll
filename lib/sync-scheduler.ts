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
 */
export class DebouncedSyncScheduler<T> {
  private pending = new Map<string, { value: T; timer: ReturnType<typeof setTimeout> }>();
  private run: (key: string, value: T) => void | Promise<void>;
  private delayMs: number;

  constructor(run: (key: string, value: T) => void | Promise<void>, delayMs: number = 1200) {
    this.run = run;
    this.delayMs = delayMs;
  }

  /** Schedule `value` to sync after the debounce; replaces any
      pending value for the same key only. */
  schedule(key: string, value: T): void {
    this.cancel(key);
    const timer = setTimeout(() => {
      this.pending.delete(key);
      void this.run(key, value);
    }, this.delayMs);
    this.pending.set(key, { value, timer });
  }

  /** Drop the pending sync for one key (explicit save/clear/load
      failure supersedes it). Other keys are untouched. */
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

  /** Run one key's pending sync now and wait for it. No-op when
      nothing is pending for that key. */
  async flush(key: string): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    await this.run(key, entry.value);
  }

  /** Run every pending sync now (sign-out: an edit made inside the
      debounce window must reach the cloud before the session goes). */
  async flushAll(): Promise<void> {
    for (const key of [...this.pending.keys()]) {
      await this.flush(key);
    }
  }
}
