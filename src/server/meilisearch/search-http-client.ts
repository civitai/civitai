import type { Config } from 'meilisearch';
import { httpResponseErrorHandler } from 'meilisearch';
import { meiliClientBackendCalls } from '~/server/prom/meili-client.metrics';
import type { SiteSearchBackend } from '~/server/prom/site-search.metrics';
import { searchBackendOutcome } from '~/server/prom/site-search.metrics';

/**
 * A read's bound on the internal address's time to response headers. It covers connecting plus
 * the backend's work up to its first byte, so a read that slow runs twice. Writes get none: an
 * upload can take longer than this to be answered, and resending it would enqueue the task twice.
 */
export const INTERNAL_READ_HEADERS_TIMEOUT_MS = 1_000;

// The POSTs that only read. Every other POST, and every PUT/PATCH/DELETE, is a write.
const READ_POST_PATHS = [
  /^multi-search$/,
  /^indexes\/[^/]+\/(search|facet-search|documents\/fetch)$/,
];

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

function isRead(method: string, path: string) {
  if (method === 'GET') return true;
  const pathname = path.split('?')[0];
  return method === 'POST' && READ_POST_PATHS.some((pattern) => pattern.test(pathname));
}

type ErrorWithCode = { code?: unknown; cause?: ErrorWithCode & { errors?: ErrorWithCode[] } };

function wasNotSent(error: unknown) {
  const e = error as ErrorWithCode | undefined;
  const codes = [e?.code, e?.cause?.code, ...(e?.cause?.errors ?? []).map((inner) => inner?.code)];
  return codes.some((code) => typeof code === 'string' && NOT_SENT_CODES.has(code));
}

const isResendable = (body: RequestInit['body']) => body == null || typeof body === 'string';

async function attempt(
  url: string,
  init: RequestInit,
  backend: SiteSearchBackend,
  headersTimeoutMs: number | undefined
): Promise<Response> {
  const headersDeadline = new AbortController();
  const timer =
    headersTimeoutMs === undefined
      ? undefined
      : setTimeout(
          () => headersDeadline.abort(new DOMException('No response headers', 'TimeoutError')),
          headersTimeoutMs
        );
  const signal = init.signal
    ? AbortSignal.any([init.signal, headersDeadline.signal])
    : headersDeadline.signal;
  try {
    const res = await fetch(url, { ...init, signal });
    meiliClientBackendCalls.inc({ backend, outcome: searchBackendOutcome(res.status) });
    return res;
  } catch (error) {
    const timedOut = (error as Error)?.name === 'TimeoutError';
    meiliClientBackendCalls.inc({ backend, outcome: timedOut ? 'timeout' : 'error' });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * meilisearch-js's `httpClient`: requests go to `internalHost`, and one with no response is resent
 * once to `publicHost`, the same backend. A response of any status is final. A read is resent on
 * any error or after INTERNAL_READ_HEADERS_TIMEOUT_MS without headers, a write only when it never
 * left this process. Never resent once the caller's own signal has aborted. `timeoutsDisabled`
 * (the outbound-fetch-timeouts-off switch) drops the headers bound.
 *
 * The SDK returns an httpClient's result as the parsed body and skips its own status handling, so
 * this does both exactly as the SDK's default fetch path does.
 */
export function createSearchHttpClient({
  internalHost,
  publicHost,
  timeoutsDisabled,
  readHeadersTimeoutMs = INTERNAL_READ_HEADERS_TIMEOUT_MS,
}: {
  internalHost: string;
  publicHost: string;
  timeoutsDisabled: () => boolean;
  readHeadersTimeoutMs?: number;
}) {
  const internalBase = sdkBaseUrl(internalHost);
  const publicBase = sdkBaseUrl(publicHost);

  return async function searchHttpClient(url: string, init: RequestInit = {}): Promise<unknown> {
    const path = url.startsWith(internalBase) ? url.slice(internalBase.length) : undefined;
    const read = path !== undefined && isRead((init.method ?? 'GET').toUpperCase(), path);
    const headersTimeoutMs = read && !timeoutsDisabled() ? readHeadersTimeoutMs : undefined;

    let res: Response;
    try {
      res = await attempt(url, init, 'internal', headersTimeoutMs);
    } catch (error) {
      const resend =
        path !== undefined &&
        !init.signal?.aborted &&
        isResendable(init.body) &&
        (read || wasNotSent(error));
      if (!resend) throw error;
      res = await attempt(publicBase + path, init, 'public', undefined);
    }

    await httpResponseErrorHandler(res);
    return res.json().catch(() => undefined);
  };
}

/**
 * The `searchClient` config: SEARCH_HOST through the SDK's own fetch, or, with an internal address,
 * that address with SEARCH_HOST as its fallback.
 */
export function searchClientConfig({
  host,
  internalHost,
  apiKey,
  timeoutsDisabled,
}: {
  host: string;
  internalHost: string | undefined;
  apiKey: string | undefined;
  timeoutsDisabled: () => boolean;
}): Config {
  if (!internalHost) return { host, apiKey };
  return {
    host: internalHost,
    apiKey,
    httpClient: createSearchHttpClient({ internalHost, publicHost: host, timeoutsDisabled }),
  };
}
