import { SequentialReader } from '~/components/EdgeMedia/seamless-loop/sequential-reader';

/** Two files at the 128 MiB cap the detail view allows the player. */
const BUDGET_BYTES = 256 * 1024 * 1024;

type Entry = { reader: SequentialReader; refs: number; lastUsed: number };

const entries = new Map<string, Entry>();

/**
 * One downloaded file per URL for the whole page, so a slide that comes back, or a second player of
 * the same video, reuses the bytes: the CDN's responses can't be served again by the browser's cache.
 * Each `acquire` is matched by its `release`. Released files stay until the budget needs their room.
 */
export function acquireReader(url: string, size: number) {
  let entry = entries.get(url);
  if (!entry || entry.reader.size !== size) {
    entry?.reader.dispose();
    entry = { reader: new SequentialReader(url, size), refs: 0, lastUsed: 0 };
    entries.set(url, entry);
  }
  entry.refs++;
  entry.lastUsed = performance.now();
  evictBeyondBudget();
  const held = entry;
  let released = false;
  return {
    reader: held.reader,
    release() {
      if (released) return;
      released = true;
      held.refs--;
      held.lastUsed = performance.now();
      // A released slide stops downloading, as a removed media element stops loading.
      if (held.refs === 0) held.reader.pause();
      evictBeyondBudget();
    },
  };
}

/** Drops every file no player holds: the detail view closed. */
export function releaseIdleReaders() {
  for (const [url, entry] of entries) {
    if (entry.refs > 0) continue;
    entry.reader.dispose();
    entries.delete(url);
  }
}

function evictBeyondBudget() {
  let total = 0;
  for (const entry of entries.values()) total += entry.reader.size;
  const idle = [...entries]
    .filter(([, e]) => e.refs === 0)
    .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
  for (const [url, entry] of idle) {
    if (total <= BUDGET_BYTES) break;
    entry.reader.dispose();
    entries.delete(url);
    total -= entry.reader.size;
  }
}
