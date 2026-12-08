import client from 'prom-client';

// Signed-in tRPC calls over a caller rate limit (`src/server/trpc/caller-rate-limit.ts`). Every
// label comes from a fixed set, so a caller cannot add series; key and user ids go to the log.
//
// 🔴 Same invariant as `http-errors.ts`: import only from the request webpack graph, which is the
// registry `/api/metrics` scrapes.

declare global {
  // eslint-disable-next-line no-var
  var __civitaiTrpcCallerLimitedCounter: client.Counter<string> | undefined;
  // eslint-disable-next-line no-var
  var __civitaiTrpcCallerLimitCrossedCounter: client.Counter<string> | undefined;
  // eslint-disable-next-line no-var
  var __civitaiTrpcCallerLimitStoreFailureCounter: client.Counter<string> | undefined;
}

const LABELS = ['group', 'caller', 'scope', 'mode'] as const;

const limitedCounter: client.Counter<string> =
  globalThis.__civitaiTrpcCallerLimitedCounter ??
  (globalThis.__civitaiTrpcCallerLimitedCounter = new client.Counter({
    name: 'civitai_trpc_caller_limited_calls_total',
    help: 'Signed-in tRPC calls over a caller rate limit, by limit group (general, image_detail), caller kind (api_key, oauth, session), bucket scope (caller, account) and mode (log: counted only, enforce: refused). One per call per bucket over. UNSAMPLED.',
    labelNames: LABELS,
  }));

const crossedCounter: client.Counter<string> =
  globalThis.__civitaiTrpcCallerLimitCrossedCounter ??
  (globalThis.__civitaiTrpcCallerLimitCrossedCounter = new client.Counter({
    name: 'civitai_trpc_caller_limit_crossed_total',
    help: 'Caller rate-limit buckets that went over their limit, once per bucket per window, by limit group, caller kind, bucket scope and mode. Each crossing writes one trpc-caller-rate-limit log line carrying the user and key ids. UNSAMPLED.',
    labelNames: LABELS,
  }));

const storeFailureCounter: client.Counter<string> =
  globalThis.__civitaiTrpcCallerLimitStoreFailureCounter ??
  (globalThis.__civitaiTrpcCallerLimitStoreFailureCounter = new client.Counter({
    name: 'civitai_trpc_caller_limit_store_failures_total',
    help: 'Signed-in tRPC calls the caller rate limit could not count, by mode and reason (timeout, error, bad_reply). Each was admitted uncounted. UNSAMPLED.',
    labelNames: ['mode', 'reason'],
  }));

export type TrpcCallerLimitLabels = {
  group: string;
  caller: string;
  scope: string;
  mode: string;
};

/** Never throws. */
export function countTrpcCallerLimited(labels: TrpcCallerLimitLabels, crossed: boolean) {
  try {
    limitedCounter.inc(labels);
    if (crossed) crossedCounter.inc(labels);
  } catch {
    // metrics never fail a request
  }
}

/** Never throws. */
export function countTrpcCallerLimitStoreFailure(
  mode: string,
  reason: 'timeout' | 'error' | 'bad_reply'
) {
  try {
    storeFailureCounter.inc({ mode, reason });
  } catch {
    // metrics never fail a request
  }
}
