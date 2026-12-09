import { env } from '~/env/server';

/**
 * How far below the reuse floor a provider link's refresh lands. Below, not above: a mint reuses a
 * link with at least the floor left, so a refresh any earlier would be handed the same link back
 * with an `X-Expires` already past, and reload on every read until the floor.
 */
const REFRESH_BELOW_REUSE_MS = 10 * 60 * 1000;

/**
 * The least a provider link has left at its refresh point. The orchestrator serves its cached copy
 * past `X-Expires` while it refetches, and the link must outlive that refetch through a site outage
 * and the orchestrator's limited refetch concurrency.
 */
const MIN_PROVIDER_LINK_REFRESH_MARGIN_MS = 60 * 60 * 1000;

/**
 * A provider link is reused while it has at least this left: `DOWNLOAD_LINK_MIN_REUSE_SECONDS`,
 * raised when needed so the refresh point keeps its margin and still mints a fresh link.
 */
export function providerLinkMinReuseMs(): number {
  return Math.max(
    env.DOWNLOAD_LINK_MIN_REUSE_SECONDS * 1000,
    MIN_PROVIDER_LINK_REFRESH_MARGIN_MS + REFRESH_BELOW_REUSE_MS
  );
}

/**
 * When a provider link expiring at `expiresAt` should be refreshed: shortly after a mint stops
 * reusing it, and at least `MIN_PROVIDER_LINK_REFRESH_MARGIN_MS` before it expires.
 */
export function providerLinkRefreshAt(expiresAt: number): number {
  return expiresAt - (providerLinkMinReuseMs() - REFRESH_BELOW_REUSE_MS);
}
