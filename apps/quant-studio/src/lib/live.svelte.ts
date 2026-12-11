/**
 * A value read from the server and re-read on demand (polling). Each read carries a sequence number
 * and only the newest one may land, so a slow older answer can't overwrite a newer one. The value
 * stays on screen while a re-read is in flight; that is why this isn't a derived promise.
 */
export class Live<T> {
  value = $state<T | undefined>(undefined);
  error = $state<string | null>(null);
  #seq = 0;

  constructor(private readonly load: () => Promise<T>) {}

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
}
