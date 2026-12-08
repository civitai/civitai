import client from 'prom-client';

// Clients (one address, one window) that presented personal API keys belonging to at least
// API_KEY_MULTI_ACCOUNT_CLIENT_THRESHOLD different accounts. Counted once per client per window. No
// labels: the address, accounts and key ids go to the log line, never to a series.
//
// 🔴 Same invariant as `http-errors.ts`: import only from the request webpack graph, which is the
// registry `/api/metrics` scrapes.

declare global {
  // eslint-disable-next-line no-var
  var __civitaiApiKeyMultiAccountClientCounter: client.Counter<string> | undefined;
}

export const apiKeyMultiAccountClientCounter: client.Counter<string> =
  globalThis.__civitaiApiKeyMultiAccountClientCounter ??
  (globalThis.__civitaiApiKeyMultiAccountClientCounter = new client.Counter({
    name: 'civitai_api_key_multi_account_client_total',
    help: 'Client addresses that presented personal API keys of API_KEY_MULTI_ACCOUNT_CLIENT_THRESHOLD or more different accounts within one window, counted once per address per window. UNSAMPLED.',
  }));
