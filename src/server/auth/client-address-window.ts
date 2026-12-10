import { logToAxiom, safeError } from '~/server/logging/client';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { ClusterCacheUnavailableError } from '~/server/redis/cluster-cache-guard';
import { getEdgeAttestedClientIp } from '~/server/utils/client-ip';

/**
 * The per-client-address, fixed-window plumbing shared by the API-key client signals
 * (api-key-client-accounts.ts, privileged-route-rejections.ts). Signals only: nothing built on this
 * refuses, challenges or revokes anything.
 *
 * The address is `getEdgeAttestedClientIp`: the address the edge stamped, accepted only with the
 * edge's corroborating header, and never the transport peer (behind a proxy that is the proxy, which
 * would fold every caller into one address). These are abuse signals, so an address the caller
 * could have written itself is not used. A request without one is skipped.
 *
 * Windows are fixed (counted from the epoch), not sliding, so a busy shared address cannot carry
 * one window's state into the next. Each key also carries a TTL of one window.
 */
export const CLIENT_WINDOW_SECONDS = 60 * 60;

/** The cluster cache guard's `fn` for every call these signals make. */
export const CLIENT_SIGNAL_GUARD_FN = 'apiKeyClientSignals';

export type ClientWindow = { ip: string; window: number };

/**
 * The request's edge-attested client address and current window, or null when it has none.
 * `windowSeconds` sets the window's length (one hour unless a signal configures its own).
 */
export function clientWindow(
  req: unknown,
  now = Date.now(),
  windowSeconds = CLIENT_WINDOW_SECONDS
): ClientWindow | null {
  // A caller with no request (a server-side tRPC caller, say) has no client address.
  if (!req || typeof req !== 'object') return null;
  const ip = getEdgeAttestedClientIp(req as Parameters<typeof getEdgeAttestedClientIp>[0]);
  if (!ip) return null;
  return { ip, window: Math.floor(now / (windowSeconds * 1000)) };
}

/** `<prefix>:<window>:<address>[:<suffix>…]` on the cache cluster. */
export function clientWindowKey(
  prefix: string,
  { ip, window }: ClientWindow,
  ...suffix: Array<string | number>
) {
  return [prefix, window, ip, ...suffix].join(':') as RedisKeyTemplateCache;
}

/**
 * Swallow a signal's error. The cluster cache guard has already counted and logged a Redis failure,
 * timeout or open breaker; anything else is logged here. Never rethrows.
 */
export function reportClientSignalError(name: string, error: unknown) {
  if (error instanceof ClusterCacheUnavailableError) return;
  logToAxiom({ type: 'error', name, error: safeError(error) });
}
