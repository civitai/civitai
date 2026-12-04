/**
 * At most one log line per key per window, counting the lines held back in between. Shared by the
 * rate-limit refusal log (`rate-limit-refusal.service.ts`) and the serve-time reader's anomaly log
 * (`storage-serve-time.ts`). Import-free.
 */
export function createKeyedLogThrottle(opts: { windowMs: number; maxKeys: number }) {
  const last = new Map<string, { at: number; suppressed: number }>();
  return {
    /** Whether a line for `key` would be written at `now`, without taking the slot. */
    due(key: string, now: number): boolean {
      const prev = last.get(key);
      return !prev || now - prev.at >= opts.windowMs;
    },
    /**
     * Whether to write the line for `key` now, and how many lines were held back before it. Past
     * `maxKeys` keys the whole table is forgotten (every key's next line is written).
     */
    take(key: string, now: number): { log: boolean; suppressed: number } {
      const prev = last.get(key);
      if (prev && now - prev.at < opts.windowMs) {
        prev.suppressed += 1;
        return { log: false, suppressed: 0 };
      }
      if (!prev && last.size >= opts.maxKeys) last.clear();
      last.set(key, { at: now, suppressed: 0 });
      return { log: true, suppressed: prev?.suppressed ?? 0 };
    },
    reset(): void {
      last.clear();
    },
  };
}
