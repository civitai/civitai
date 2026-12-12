/**
 * A value read from the server and re-read on demand or by polling. Each read carries a sequence
 * number and only the newest one may land, so a slow older answer can't overwrite a newer one. The
 * value stays on screen while a re-read is in flight; that is why this isn't a derived promise.
 */
export class Live<T> {
  value = $state<T | undefined>(undefined);
  error = $state<string | null>(null);
  #seq = 0;

  constructor(private readonly load: () => Promise<T>, initial?: T) {
    this.value = initial;
  }

  async refresh(): Promise<void> {
    const seq = ++this.#seq;
    try {
      const value = await this.load();
      if (seq !== this.#seq) return;
      this.value = value;
      this.error = null;
    } catch (err) {
      if (seq !== this.#seq) return;
      this.error = (err as Error).message;
    }
  }

  /** Re-reads every `ms` after the previous read settles, so a slow read is never overtaken by the
   *  next tick. Returns the stop function; made for an `$effect` to return. */
  poll(ms: number): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await this.refresh();
      if (!stopped) timer = setTimeout(tick, ms);
    };
    timer = setTimeout(tick, ms);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }
}
