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

export const apiKeyUsedByRejectedClientCounter = registerInstrumentationMetric(
  'civitai_api_key_used_by_rejected_client_total',
  () =>
    new client.Counter({
      name: 'civitai_api_key_used_by_rejected_client_total',
      help: 'Personal API keys that authenticated from a client address with repeated privileged-route refusals within a window (API_KEY_REJECTED_CLIENT_THRESHOLD), counted once per address and key per window. UNSAMPLED.',
      registers: [instrumentationRegistry],
    })
);
