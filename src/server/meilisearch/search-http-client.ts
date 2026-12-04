import type { Config } from 'meilisearch';
import { httpResponseErrorHandler } from 'meilisearch';
import { connect } from 'node:net';
import type {
  MeiliClientOutcome,
  MeiliClientProbeResult,
} from '~/server/prom/meili-client.metrics';
import {
  meiliClientBackendCalls,
  meiliClientInternalProbes,
} from '~/server/prom/meili-client.metrics';
import type { SiteSearchBackend } from '~/server/prom/site-search.metrics';
import { searchBackendOutcome } from '~/server/prom/site-search.metrics';
import type { SearchKeyPair } from '~/server/meilisearch/search-key-pair';

export const INTERNAL_PROBE_TIMEOUT_MS = 1_000;
export const INTERNAL_PROBE_INTERVAL_MS = 10_000;

// Failures before the request left this process, so the backend cannot have acted on it.
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The base URL meilisearch-js resolves request paths against (its constructHostURL). */
function sdkBaseUrl(host: string) {
  let base = host.startsWith('https://') || host.startsWith('http://') ? host : `http://${host}`;
  if (!base.endsWith('/')) base += '/';
  return new URL(base).toString();
}

type ErrorWithCode = { code?: unknown; cause?: ErrorWithCode & { errors?: ErrorWithCode[] } };

function errorCodes(error: unknown) {
  const e = error as ErrorWithCode | undefined;
  return [e?.code, e?.cause?.code, ...(e?.cause?.errors ?? []).map((inner) => inner?.code)];
}

const wasNotSent = (error: unknown) =>
  errorCodes(error).some((code) => typeof code === 'string' && NOT_SENT_CODES.has(code));

const isResendable = (body: RequestInit['body']) => body == null || typeof body === 'string';

/**
 * Whether a TCP connection to `host` opens within `timeoutMs`. The socket is closed at once; only
 * reachability is checked, since a black-holed connection is the one failure fetch does not report
 * quickly.
 */
export function probeConnect(
  host: string,
  timeoutMs = INTERNAL_PROBE_TIMEOUT_MS
): Promise<MeiliClientProbeResult> {
  const url = new URL(sdkBaseUrl(host));
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port });
    const done = (result: MeiliClientProbeResult) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    socket.once('connect', () => done('ok'));
    socket.once('error', () => done('error'));
  });
}

async function attempt(url: string, init: RequestInit, backend: SiteSearchBackend) {
  try {
    const res = await fetch(url, init);
    meiliClientBackendCalls.inc({ backend, outcome: searchBackendOutcome(res.status) });
    return res;
  } catch (error) {
    let outcome: MeiliClientOutcome = 'error';
    if (init.signal?.aborted) outcome = 'canceled';
    else if (errorCodes(error).includes('UND_ERR_CONNECT_TIMEOUT')) outcome = 'timeout';
    meiliClientBackendCalls.inc({ backend, outcome });
    throw error;
  }
}

/**
 * meilisearch-js's `httpClient`: requests go to `internalHost` while its last connect probe
 * succeeded, and to `publicHost`, the same backend, while it failed. A request whose connection to
 * the internal address fails before anything is sent is resent once to `publicHost`, and marks
 * the address down until the next probe. Nothing is resent once sent: Meilisearch answers only
 * when the work is done, so a slow request is still running. Nor after the caller's own signal
 * aborted. `timeoutsDisabled` (the outbound-fetch-timeouts-off switch) also turns the internal
 * address off.
 *
 * The first request waits for the first probe; later probes run in the background, at most every
 * INTERNAL_PROBE_INTERVAL_MS, or at once after a caller aborts an internal request. The SDK
 * returns an httpClient's result as the parsed body and skips its own status handling, so this
 * does both exactly as the SDK's default fetch path does.
 */
export function createSearchHttpClient({
  internalHost,
  publicHost,
  timeoutsDisabled,
  probe = () => probeConnect(internalHost),
  now = Date.now,
}: {
  internalHost: string;
  publicHost: string;
  timeoutsDisabled: () => boolean;
  probe?: () => Promise<MeiliClientProbeResult>;
  now?: () => number;
}) {
  const internalBase = sdkBaseUrl(internalHost);
  const publicBase = sdkBaseUrl(publicHost);
  let internal: { reachable: boolean; checkedAt: number } | undefined;
  let probing: Promise<void> | undefined;

  const runProbe = () =>
    (probing ??= probe()
      .catch((): MeiliClientProbeResult => 'error')
      .then((result) => {
        meiliClientInternalProbes.inc({ result });
        internal = { reachable: result === 'ok', checkedAt: now() };
      })
      .finally(() => {
        probing = undefined;
      }));

  async function internalReachable() {
    if (!internal) await runProbe();
    else if (now() - internal.checkedAt >= INTERNAL_PROBE_INTERVAL_MS) void runProbe();
    return internal?.reachable ?? false;
  }

  return async function searchHttpClient(url: string, init: RequestInit = {}): Promise<unknown> {
    const path = url.startsWith(internalBase) ? url.slice(internalBase.length) : undefined;

    let res: Response;
    if (path === undefined) res = await attempt(url, init, 'internal');
    else if (timeoutsDisabled() || !(await internalReachable()))
      res = await attempt(publicBase + path, init, 'public');
    else {
      try {
        res = await attempt(url, init, 'internal');
      } catch (error) {
        // A black-holed address fails its connect only after the caller's deadline, so an abort
        // here re-checks the address now instead of waiting out the interval.
        if (init.signal?.aborted) {
          void runProbe();
          throw error;
        }
        if (!wasNotSent(error) || !isResendable(init.body)) throw error;
        internal = { reachable: false, checkedAt: now() };
        res = await attempt(publicBase + path, init, 'public');
      }
    }

    await httpResponseErrorHandler(res);
    return res.json().catch(() => undefined);
  };
}

type SearchHttpClient = (url: string, init?: RequestInit) => Promise<unknown>;

/** The SDK's own request path (fetch, its status handling, the parsed body), as an httpClient. */
async function sdkFetch(url: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(url, init);
  await httpResponseErrorHandler(res);
  return res.json().catch(() => undefined);
}

const refusal = (error: unknown) => {
  const { httpStatus, code } = (error ?? {}) as { httpStatus?: unknown; code?: unknown };
  return typeof httpStatus === 'number' ? { status: httpStatus, code } : undefined;
};

/**
 * `httpClient` sending each request with the pair's active key. A request refused with
 * `invalid_api_key` is resent once with the other key (`SearchKeyPair`); every other error is
 * thrown as it came. A first send that succeeds is reported with `accepted`.
 */
export function withSearchKeyPair(httpClient: SearchHttpClient, keys: SearchKeyPair) {
  const send = (url: string, init: RequestInit, key: string | undefined) => {
    const headers = new Headers(init.headers);
    if (key) headers.set('Authorization', `Bearer ${key}`);
    return httpClient(url, { ...init, headers });
  };
  return async function keyedSearchHttpClient(url: string, init: RequestInit = {}) {
    const key = keys.key;
    try {
      const answer = await send(url, init, key);
      keys.accepted(key);
      return answer;
    } catch (error) {
      const refused = refusal(error);
      const retry = refused && keys.retryKey(key, refused.status, refused.code);
      if (retry === undefined) throw error;
      try {
        const answer = await send(url, init, retry);
        keys.resent(retry, 200, undefined);
        return answer;
      } catch (retryError) {
        const again = refusal(retryError);
        keys.resent(retry, again?.status, again?.code);
        throw retryError;
      }
    }
  };
}

/**
 * The `searchClient` config: SEARCH_HOST through the SDK's own fetch, or, with an internal address,
 * that address with SEARCH_HOST as its fallback. With a rotating key pair, each request carries the
 * pair's active key (`withSearchKeyPair`).
 */
export function searchClientConfig({
  host,
  internalHost,
  apiKey,
  keys,
  ...options
}: {
  host: string;
  internalHost: string | undefined;
  apiKey: string | undefined;
  keys?: SearchKeyPair;
} & Omit<Parameters<typeof createSearchHttpClient>[0], 'internalHost' | 'publicHost'>): Config {
  if (!keys?.rotating) {
    if (!internalHost) return { host, apiKey };
    return {
      host: internalHost,
      apiKey,
      httpClient: createSearchHttpClient({ internalHost, publicHost: host, ...options }),
    };
  }
  const httpClient = internalHost
    ? createSearchHttpClient({ internalHost, publicHost: host, ...options })
    : sdkFetch;
  return {
    host: internalHost ?? host,
    apiKey: keys.current,
    httpClient: withSearchKeyPair(httpClient, keys),
  };
}
