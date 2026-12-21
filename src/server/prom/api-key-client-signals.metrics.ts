import client from 'prom-client';
import { instrumentationRegistry, registerInstrumentationMetric } from '@civitai/telemetry/client';

// The API-key client signals (src/server/auth/api-key-client-accounts.ts,
// src/server/auth/privileged-route-rejections.ts). No labels: the address, accounts and key ids go
// to the log line, never to a series.
//
// 🔴 Registered on the cross-graph `instrumentationRegistry`, NOT the default registry. This module
// is reachable from instrumentation.node.ts by static imports (the health loop -> ClickHouse
// tracker -> getServerAuthSession -> the signals), so the instrumentation webpack graph evaluates
// it at pod start, before any request. prom-client is bundled once per graph, so a counter built
// with the default registry there lands in a registry nothing scrapes, and a globalThis pin would
// then hand that same unscraped counter to the request graph: the counters were never exported.
// `/api/metrics` scrapes `instrumentationRegistry` from every graph, and registerInstrumentationMetric
// returns the existing instance on the second evaluation, so whichever graph loads this first, the
// one counter is exported.

export const apiKeyMultiAccountClientCounter = registerInstrumentationMetric(
  'civitai_api_key_multi_account_client_total',
  () =>
    new client.Counter({
      name: 'civitai_api_key_multi_account_client_total',
      help: 'Client addresses that presented personal API keys of several different accounts within a window (API_KEY_CLIENT_ACCOUNTS_THRESHOLD accounts in API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS), counted once per address per window. UNSAMPLED.',
      registers: [instrumentationRegistry],
    })
);

// Personal API key authentications (src/server/auth/personal-key-auth-metrics.ts), behind the
// `personal-key-auth-metrics` Flipt flag. Every label is a fixed set (PERSONAL_KEY_AUTH_LABELS there).
export const personalKeyAuthCounter = registerInstrumentationMetric(
  'civitai_personal_key_auth_total',
  () =>
    new client.Counter({
      name: 'civitai_personal_key_auth_total',
      help: 'Requests a personal (User) API key authenticated, by transport (header | query | other), key_format (legacy32hex | prefixed | other), route_group (download | api_v1 | trpc | other) and ua_family (an allowlist of client families, everything else other). Counted while the personal-key-auth-metrics flag is on. UNSAMPLED.',
      labelNames: ['transport', 'key_format', 'route_group', 'ua_family'] as const,
      registers: [instrumentationRegistry],
    })
);

export const apiKeyUsedByRejectedClientCounter = registerInstrumentationMetric(
  'civitai_api_key_used_by_rejected_client_total',
  () =>
    new client.Counter({
      name: 'civitai_api_key_used_by_rejected_client_total',
      help: 'Personal API keys that authenticated from a client address with repeated privileged-route refusals within a window (API_KEY_REJECTED_CLIENT_THRESHOLD), counted once per address and key per window. UNSAMPLED.',
      registers: [instrumentationRegistry],
    })
);

// The failed-API-key-authentication throttle (src/server/auth/api-key-auth-throttle.ts), behind the
// `api-key-auth-throttle` Flipt flag. `bucket` is the source kind (ip | net), never the source itself.
export const apiKeyAuthFailureCounter = registerInstrumentationMetric(
  'civitai_app_api_key_auth_failures_total',
  () =>
    new client.Counter({
      name: 'civitai_app_api_key_auth_failures_total',
      help: 'Failed API-key authentications (a key presented that matched no live key) counted against a source, by bucket (ip | net). Counted while the api-key-auth-throttle flag is shadow or enforce, for requests with an edge-attested client address. UNSAMPLED.',
      labelNames: ['bucket'] as const,
      registers: [instrumentationRegistry],
    })
);

export const apiKeyAuthThrottleDecisionCounter = registerInstrumentationMetric(
  'civitai_app_api_key_auth_throttle_total',
  () =>
    new client.Counter({
      name: 'civitai_app_api_key_auth_throttle_total',
      help: 'API-key requests from a source in its failed-authentication cooldown, by mode (shadow: would have been refused; enforce: refused with 429) and bucket (ip | net, the more specific when both are throttled). UNSAMPLED.',
      labelNames: ['mode', 'bucket'] as const,
      registers: [instrumentationRegistry],
    })
);

// feed-go's signed parity-replay proof, checked by src/server/auth/feed-go-parity-replay-auth.ts on a
// request carrying the replay marker (never on any other request), by result: accepted, absent (the
// marker without a proof), malformed, wrong_route (a proof anywhere but GET /api/v1/model-versions/<id>),
// stale, bad_mac, no_secret. A soak reads `accepted` to see the app takes the replays' proofs.
export const feedGoParityReplayVerifyCounter = registerInstrumentationMetric(
  'civitai_app_feed_go_parity_replay_verify_total',
  () =>
    new client.Counter({
      name: 'civitai_app_feed_go_parity_replay_verify_total',
      help: 'feed-go parity-replay proofs checked on requests carrying the replay marker, by result (accepted, absent, malformed, wrong_route, stale, bad_mac, no_secret). UNSAMPLED.',
      labelNames: ['result'] as const,
      registers: [instrumentationRegistry],
    })
);
