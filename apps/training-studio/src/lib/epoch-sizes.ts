import type { TrainingDetailEpoch } from '$lib/data/trainingRows';
import { browser } from '$lib/host';
import { signedPath } from '$lib/stable-src';

/** `138.4 MB`-style label for a byte count. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** A blob's total size in bytes, read from a one-byte ranged GET of its signed URL; null when the
 *  answer names none. An ai-toolkit epoch's weights blob carries no size field, but its storage
 *  answers the range with `Content-Range: bytes 0-0/<total>` and exposes that header cross-origin. */
export async function remoteSize(
  url: string,
  fetchImpl: typeof fetch = fetch
): Promise<number | null> {
  const res = await fetchImpl(url, { headers: { Range: 'bytes=0-0' } });
  // A store that ignores the range answers 200 with the whole file: read its length, never its body.
  await res.body?.cancel().catch(() => undefined);
  if (res.status === 206) {
    const total = res.headers.get('content-range')?.match(/\/(\d+)$/)?.[1];
    return total ? Number(total) : null;
  }
  if (res.status !== 200) return null;
  const length = Number(res.headers.get('content-length'));
  return length > 0 ? length : null;
}

/** Each checkpoint's weights size: the payload's own (legacy runs), else read once per blob from its
 *  storage; null when unknown. The same promise comes back for the same blobs, so a poll's fresh
 *  detail doesn't put an `{#await}` back to pending. */
export function epochWeightSizes(fresh: <T extends string | undefined>(url: T) => T) {
  const cache = new Map<string, Promise<number | null>>();
  const keyOf = (e: TrainingDetailEpoch) => e.modelKey ?? (e.modelUrl && signedPath(e.modelUrl));
  const once = (key: string, load: () => Promise<number | null>) => {
    let p = cache.get(key);
    if (!p) cache.set(key, (p = load().catch(() => null)));
    return p;
  };

  const of = (e: TrainingDetailEpoch): Promise<number | null> => {
    if (!browser) return new Promise(() => {});
    const key = keyOf(e);
    if (!key || !e.modelUrl) return Promise.resolve(null);
    const url = e.modelUrl;
    return once(key, () =>
      e.sizeBytes != null ? Promise.resolve(e.sizeBytes) : remoteSize(fresh(url))
    );
  };
  return {
    of,
    /** The summed size of `epochs`, or null unless every one is known. */
    total(epochs: TrainingDetailEpoch[]): Promise<number | null> {
      if (!browser) return new Promise(() => {});
      if (!epochs.length) return Promise.resolve(null);
      const keys = epochs.map(keyOf);
      if (keys.some((k) => !k)) return Promise.resolve(null);
      return once(`total:${keys.join(',')}`, async () => {
        const sizes = await Promise.all(epochs.map(of));
        return sizes.every((s) => s != null)
          ? sizes.reduce<number>((a, s) => a + (s ?? 0), 0)
          : null;
      });
    },
  };
}
