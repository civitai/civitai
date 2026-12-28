import { faro } from '@grafana/faro-web-sdk';
import { fetchBlob, MEDIA_IDLE_TIMEOUT_MS } from '~/utils/file-utils';

export const ORCHESTRATOR_MEDIA_FETCH_ERROR_TYPE = 'orchestrator_media_fetch_failed';

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

/** Error name and host only: the URL path and query can carry a signed token. */
export function reportFetchFailure(url: string, reason: unknown) {
  // Duck-typed: a DOMException is not `instanceof Error` in every browser this targets.
  const name = (reason as { name?: unknown } | null)?.name;
  const errorName = typeof name === 'string' ? name : typeof reason;
  try {
    faro?.api?.pushError?.(new Error(`${ORCHESTRATOR_MEDIA_FETCH_ERROR_TYPE}: ${errorName}`), {
      type: ORCHESTRATOR_MEDIA_FETCH_ERROR_TYPE,
      context: { errorName, host: hostOf(url) },
      // Same call site every time, so Faro's dedupe would collapse a batch into one report.
      skipDedupe: true,
    });
  } catch {
    // Reporting must never break the import.
  }
}

/**
 * Fetches every item's media with the idle timeout, reports each failure, and keeps the rest.
 * One failed fetch drops only that item; `failedCount` lets the caller say so.
 */
export async function fetchMediaFiles<T, R>(
  items: T[],
  {
    getUrl,
    toFile,
    limit = (task) => task(),
  }: {
    getUrl: (item: T) => string;
    toFile: (item: T, blob: Blob, index: number) => R;
    /** Bounds concurrent fetches, e.g. a `pLimit`. */
    limit?: (task: () => Promise<R>) => Promise<R>;
  }
) {
  const results = await Promise.allSettled(
    items.map((item, i) =>
      limit(async () => {
        // requireOk: an expired or refused URL's error body is not an image.
        const blob = await fetchBlob(getUrl(item), undefined, {
          requireOk: true,
          idleTimeoutMs: MEDIA_IDLE_TIMEOUT_MS,
        });
        if (!blob) throw Object.assign(new Error('no blob'), { name: 'NoBlob' });
        return toFile(item, blob, i);
      })
    )
  );
  const files: R[] = [];
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') files.push(result.value);
    else reportFetchFailure(getUrl(items[i]), result.reason);
  }
  return { files, failedCount: results.length - files.length };
}
