import client from 'prom-client';

// The API-key client signals (src/server/auth/api-key-client-accounts.ts,
// src/server/auth/privileged-route-rejections.ts). No labels: the address, accounts and key ids go
// to the log line, never to a series.
//
// 🔴 Same invariant as `http-errors.ts`: import only from the request webpack graph, which is the
// registry `/api/metrics` scrapes.

declare global {
  // eslint-disable-next-line no-var
  var __civitaiApiKeyMultiAccountClientCounter: client.Counter<string> | undefined;
  // eslint-disable-next-line no-var
  var __civitaiApiKeyUsedByRejectedClientCounter: client.Counter<string> | undefined;
}

export const apiKeyMultiAccountClientCounter: client.Counter<string> =
  globalThis.__civitaiApiKeyMultiAccountClientCounter ??
  (globalThis.__civitaiApiKeyMultiAccountClientCounter = new client.Counter({
    name: 'civitai_api_key_multi_account_client_total',
    help: 'Client addresses that presented personal API keys of several different accounts within a window (API_KEY_CLIENT_ACCOUNTS_THRESHOLD), counted once per address per window. UNSAMPLED.',
  }));

export const apiKeyUsedByRejectedClientCounter: client.Counter<string> =
  globalThis.__civitaiApiKeyUsedByRejectedClientCounter ??
  (globalThis.__civitaiApiKeyUsedByRejectedClientCounter = new client.Counter({
    name: 'civitai_api_key_used_by_rejected_client_total',
    help: 'Personal API keys that authenticated from a client address with repeated privileged-route refusals within a window (API_KEY_REJECTED_CLIENT_THRESHOLD), counted once per address and key per window. UNSAMPLED.',
  }));
