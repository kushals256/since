/**
 * A tiny serial job queue for write-behind work (memory extraction, watch
 * checks). Serial on purpose: SQLite writes are cheap but ordered extraction
 * keeps claim versioning (superseded_by) deterministic. Durability comes from
 * the database, not the queue: on startup, episodes with extracted_at IS NULL
 * are re-enqueued, so a crash loses no memory.
 */
export class JobQueue {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private keys = new Set<string>();

  constructor(private onError: (name: string, err: unknown) => void = (n, e) => console.error(`[job ${n}]`, e)) {}

  push(name: string, fn: () => Promise<unknown>, opts: { retries?: number; key?: string } = {}): void {
    if (opts.key) {
      if (this.keys.has(opts.key)) return;
      this.keys.add(opts.key);
    }
    this.pending++;
    const retries = opts.retries ?? 1;
    this.chain = this.chain.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await fn();
          break;
        } catch (e) {
          if (attempt >= retries) {
            this.onError(name, e);
            break;
          }
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
      this.pending--;
      if (opts.key) this.keys.delete(opts.key);
    });
  }

  get size(): number {
    return this.pending;
  }

  /** Resolves when everything queued so far has finished (used by scripts and tests). */
  idle(): Promise<void> {
    return this.chain;
  }
}
