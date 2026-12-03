import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * A page's `image.getInfinite` prefetch in `getServerSideProps` (the model page's carousel, the post
 * page's image list) is bounded, so a page render never waits on a slow feed (operator decision
 * 2026-12-01, "Short SSR-only timeout"). The procedure's Node implementation is deleted: it forwards to
 * the Go feed service (feed-go-forwarder.ts), and every caller but this one keeps the route's 91 s.
 *
 * - **A short bound**: inside `prefetchWithinSsrBound`, the procedure's forwarded call gives up after
 *   SSR_PREFETCH_TIMEOUT_MS (400 ms; `ssrPrefetchTimeoutMs`, read by image.router.ts). A slow, failed or
 *   unavailable answer leaves the prefetch empty: `prefetchInfinite` does not fail the page and puts no
 *   failed query in the dehydrated state, so the browser loads the feed itself, which the pages
 *   already handle.
 * - **An in-flight cap**: at most SSR_PREFETCH_MAX_IN_FLIGHT (16) bounded prefetches per process run
 *   at once; past it the prefetch is skipped (empty, nothing asked).
 *
 * The page still calls `ssg.image.getInfinite.prefetchInfinite(input)`, so the query key, the cached
 * shape and the dehydrate step are tRPC's own. The scope reaches the procedure through the call's
 * async context (AsyncLocalStorage), so nothing else changes on that path. Counted on the forwarder's
 * `civitai_app_feed_go_forward_total{route="image.getInfinite"}` (a bound reached is its `timeout`).
 * The shared fetch-timeout off-switch drops this bound too, as it drops every other.
 *
 * Its own module, free of `prom-client` and the forwarder, so pages import it cheaply.
 */

/** The page prefetch's bound: about twice the Go service's served p95, as the deleted SSR path had. */
export const SSR_PREFETCH_TIMEOUT_MS = 400;
/** Bounded prefetches at once per process, as the deleted SSR path had. */
export const SSR_PREFETCH_MAX_IN_FLIGHT = 16;

export function createSsrPrefetchBound(opts: { timeoutMs?: number; maxInFlight?: number } = {}) {
  const timeoutMs = opts.timeoutMs ?? SSR_PREFETCH_TIMEOUT_MS;
  const maxInFlight = opts.maxInFlight ?? SSR_PREFETCH_MAX_IN_FLIGHT;
  const scope = new AsyncLocalStorage<{ timeoutMs: number }>();
  let inFlight = 0;

  /**
   * Runs `prefetch` (the page's `prefetchInfinite` call) inside the bound. `true` when it ran,
   * `false` when the cap skipped it. Never rejects: a prefetch never fails the page.
   */
  async function run(prefetch: () => Promise<unknown>): Promise<boolean> {
    if (inFlight >= maxInFlight) return false;
    inFlight++;
    try {
      await scope.run({ timeoutMs }, prefetch);
    } catch {
      // A prefetch never fails the page.
    } finally {
      inFlight--;
    }
    return true;
  }

  /** The bound for the current call: the page prefetch's inside `run`, undefined anywhere else. */
  const current = () => scope.getStore()?.timeoutMs;

  return { run, current, inFlight: () => inFlight };
}

const instance = createSsrPrefetchBound();

/** A page's `image.getInfinite` prefetch, bounded (see the module doc). Never rejects. */
export function prefetchWithinSsrBound(prefetch: () => Promise<unknown>): Promise<boolean> {
  return instance.run(prefetch);
}

/** The forwarded call's bound inside a page prefetch (400 ms), or undefined (the route's own). */
export function ssrPrefetchTimeoutMs(): number | undefined {
  return instance.current();
}

/**
 * The headers a page prefetch forwards: the page request's, without its `origin` and `referer`, so
 * the forwarder names the request's own site (`origin: https://<host>`, its rule for a request with
 * neither). The page request's Referer is wherever the visitor came from (an external link, a search
 * result), which the Go service's origin check refuses; the app's own page render never applied that
 * check to its in-process calls (its helpers' context sets `acceptableOrigin: true`). Outside a page
 * prefetch (`ssrPrefetchTimeoutMs()` undefined) the headers are forwarded as received.
 */
export function pagePrefetchHeaders<T extends Record<string, unknown>>(headers: T): T {
  if (instance.current() === undefined) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    const n = name.toLowerCase();
    if (n === 'origin' || n === 'referer') continue;
    out[name] = value;
  }
  return out as T;
}
