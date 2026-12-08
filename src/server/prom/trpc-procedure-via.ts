// The `via` label on `civitai_app_trpc_procedure_duration_seconds`: how a call to image.getInfinite
// reached this app, so the callers that still call it here directly can be told apart. Set for
// image.getInfinite only; every other path's observation carries the constant
// TRPC_PROCEDURE_VIA_PLACEHOLDER, so the label adds no series on any other path.
//
// CARDINALITY: one fixed set of six values (TRPC_PROCEDURE_VIA_VALUES) on one path, so at most five
// more rows of (buckets + sum + count) per pod than the path had, and none elsewhere. A `sum by
// (path)` (or `sum by (path, le)`) reads exactly what it read before the label.
//
// Pure, and free of prom-client: the tRPC middleware reads it, and so does its test.

/** The one procedure whose calls carry a real `via`. */
export const TRPC_PROCEDURE_VIA_PATH = 'image.getInfinite';

/**
 * The marker feed-go's fallback proxy sets on every request it hands back to this app
 * (apps/feed-go/cmd/feed-go/proxy.go), replacing any value the client sent. Present, whatever its
 * value, means handed back. A client calling this app directly can send it too and so count itself
 * as a hand-back: `forwarded-handback` is an upper bound, the other values lower bounds.
 */
export const FEED_GO_HANDED_BACK_HEADER = 'x-feed-go-handed-back';

/**
 * - `forwarded-handback`: feed-go handed the request back (FEED_GO_HANDED_BACK_HEADER), whatever
 *   its shape: feed-go hands a batch back as it came.
 * - `batch`: a batched tRPC call (a `batch` query key), GET or POST.
 * - `unbatched-get`: an unbatched GET.
 * - `post`: an unbatched POST.
 * - `ssr`: an in-process server-side call (a page's getServerSideProps prefetch): `cache: null`,
 *   the same signal the caller classifier reads as `internal`.
 * - `other`: anything else (another method, or no request to read).
 */
export const TRPC_PROCEDURE_VIA_VALUES = [
  'forwarded-handback',
  'batch',
  'unbatched-get',
  'post',
  'ssr',
  'other',
] as const;
export type TrpcProcedureVia = (typeof TRPC_PROCEDURE_VIA_VALUES)[number];

/** The `via` of every call to a path other than TRPC_PROCEDURE_VIA_PATH. */
export const TRPC_PROCEDURE_VIA_PLACEHOLDER = '-';

/** The request fields the classifier reads. */
export type TrpcViaRequest =
  | {
      method?: string;
      url?: string;
      headers?: Record<string, string | string[] | undefined>;
    }
  | null
  | undefined;

/** Whether a request URL has a `batch` query key (a batched tRPC call). */
export function hasBatchKey(url: string | undefined): boolean {
  if (typeof url !== 'string') return false;
  const q = url.indexOf('?');
  if (q === -1 || url.indexOf('batch', q) === -1) return false;
  return new URLSearchParams(url.slice(q + 1)).has('batch');
}

/**
 * The `via` of one call: TRPC_PROCEDURE_VIA_PLACEHOLDER on any path but TRPC_PROCEDURE_VIA_PATH,
 * otherwise one of TRPC_PROCEDURE_VIA_VALUES, checked in the order they are documented above but
 * with `ssr` first (an in-process call has no request of its own). Never throws.
 */
export function trpcProcedureVia(
  path: string,
  input: { cache?: unknown; req?: TrpcViaRequest }
): TrpcProcedureVia | typeof TRPC_PROCEDURE_VIA_PLACEHOLDER {
  if (path !== TRPC_PROCEDURE_VIA_PATH) return TRPC_PROCEDURE_VIA_PLACEHOLDER;
  if (input.cache === null) return 'ssr';
  const req = input.req;
  if (!req) return 'other';
  try {
    if (req.headers?.[FEED_GO_HANDED_BACK_HEADER] !== undefined) return 'forwarded-handback';
    if (hasBatchKey(req.url)) return 'batch';
    if (req.method === 'GET') return 'post'; // MUTANT: probe for #12012
    if (req.method === 'POST') return 'post';
    return 'other';
  } catch {
    return 'other';
  }
}
