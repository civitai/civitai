import { lookup } from 'node:dns/promises';
import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

import {
  isPrivateIp,
  isPublicHttpsUrl,
  PRIVATE_HOSTNAME_PATTERNS,
} from '~/server/utils/ssrf-hostname';

/**
 * SSRF-hardened server-side fetch — the ONE guarded outbound-fetch primitive for
 * pulling an attacker-influenced URL (an App Blocks external-listing page or its
 * og:image). `safeRequest` (below) is its sibling for SENDING to a user-supplied
 * http(s) URL (webhook delivery), sharing the DNS guard, pinning and per-hop
 * redirect re-validation. `unfurl.js` on its own does UNGUARDED outbound fetches — only reach a
 * user-supplied URL with it through `safeUnfurl` (`safe-unfurl.ts`), which hands it
 * this function as `opts.fetch`.
 *
 * Controls (all enforced on every hop):
 *   1. LEXICAL — https-only + `isPublicHttpsUrl` (rejects hex/int/octal IPv4,
 *      IPv4-mapped IPv6, dot-less/reserved hosts) AND reject URL userinfo
 *      (`user:pass@host`).
 *   2. DNS — resolve the host to ALL A/AAAA addresses and reject if ANY resolves
 *      to a private/loopback/link-local/unique-local/metadata range.
 *   3. CONNECTION PINNING (closes the DNS-rebinding TOCTOU) — the outbound socket
 *      is pinned to the EXACT validated IP via a per-request `lookup` override on
 *      `https.request`. Node's own connect path calls our `lookup`, which returns
 *      the address we validated in step 2 — so the byte we validated IS the byte
 *      we connect to. There is NO second, undici/OS resolution of the
 *      attacker-controlled name at connect time to race (the classic
 *      validate-then-`fetch(url)` TOCTOU, where an authoritative TTL-0 server can
 *      answer PUBLIC to the check and PRIVATE to the connect). SNI + the `Host`
 *      header still carry the real hostname (Node derives both from `hostname`,
 *      not from the pinned IP), so TLS cert validation is against the hostname.
 *   4. REDIRECTS — followed MANUALLY at most `maxRedirects` (default 2) hops; each
 *      hop re-runs the FULL lexical + DNS guard AND re-pins to that hop's freshly
 *      validated IP before any socket is opened to it (a redirect to a private
 *      host is rejected before it is ever connected).
 *   5. TIMEOUT — a hard per-request deadline (an AbortController fired by a timer)
 *      covering connect + headers + the whole body read.
 *   6. SIZE — a hard `maxBytes` cap, enforced by the `Content-Length` header
 *      (pre-buffer) AND by destroying the response stream once the cumulative body
 *      exceeds it.
 *   7. CONTENT-TYPE — a per-call allowlist (text/html for the page; image/* for
 *      the image), matched by prefix on the final response.
 *
 * No cookies, credentials, or auth headers are ever sent (no cookie jar; only a
 * neutral UA + Accept), so a redirect can't be used to exfiltrate ambient creds.
 */

export type SafeFetchErrorCode =
  | 'invalid_url' // lexical reject (non-https, bad host shape, userinfo)
  | 'blocked_host' // DNS resolved to a private/reserved address
  | 'dns_failure' // host didn't resolve
  | 'too_many_redirects'
  | 'bad_status' // non-2xx (and non-followed-3xx) response
  | 'content_type' // response content-type not in the allowlist
  | 'too_large' // body exceeded maxBytes
  | 'timeout' // aborted by the per-request timeout
  | 'network'; // any other transport error

/** A typed, NON-leaky failure. `message` is safe to log; never surface it raw to a client. */
export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;
  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

export type SafeFetchOptions = {
  /** Per-hop timeout in ms: connect + headers + body of ONE request in the redirect chain. */
  timeoutMs: number;
  /**
   * One deadline in ms for the WHOLE chain: the connect, headers and body of every hop, together.
   * Each hop's timer is the smaller of `timeoutMs` and what is left, and no hop starts once it is
   * spent. (DNS resolution before a hop is not timed, by this or by `timeoutMs`.) Omitted ⇒ only
   * the per-hop `timeoutMs` applies, as before this existed.
   */
  deadlineMs?: number;
  /** Hard cap on the response body; the stream is destroyed once it is exceeded. */
  maxBytes: number;
  /**
   * Allowed response content-type PREFIXES (matched on the `type/subtype` part,
   * lowercased, before any `;` params). e.g. `['text/html']` or `['image/']`.
   */
  allowedContentTypes: readonly string[];
  /** Max redirect hops to follow (each re-validated). Default 2; 0 refuses any redirect. */
  maxRedirects?: number;
  /** Deadline for the TLS connection to be established, within `timeoutMs`. */
  connectTimeoutMs?: number;
  /** A tighter cap chosen from the body's first bytes (e.g. by file type), applied as it streams. */
  capFromHead?: { headBytes: number; maxBytes: (head: Buffer) => number };
  /**
   * Narrows which URLs may be fetched, checked on EVERY hop before DNS or any socket. For a
   * fetch that must stay on one site (e.g. Bandcamp), so a redirect cannot leave it.
   */
  allowUrl?: (url: URL) => boolean;
};

export type SafeFetchResult = {
  /** The FINAL URL fetched (after any followed redirects) — resolve relative assets against this. */
  finalUrl: string;
  /** The response content-type's `type/subtype` (lowercased, no params). */
  contentType: string;
  /** The fetched body bytes (≤ maxBytes). */
  bytes: Buffer;
};

/** A DNS-resolved, SSRF-validated address the socket is pinned to. */
type ValidatedAddress = { address: string; family: number };

/** Lexical + userinfo validation of a single URL. Throws SafeFetchError on reject. */
function assertLexicallySafe(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SafeFetchError('invalid_url', `unparseable URL`);
  }
  // Reject credentials in the URL (`https://example.com@evil.com`,
  // `https://user:pass@host`) — a display-vs-real-host phishing/SSRF vector.
  if (parsed.username || parsed.password) {
    throw new SafeFetchError('invalid_url', 'URL must not contain credentials (user:pass@host)');
  }
  const lexical = isPublicHttpsUrl(raw);
  if (!lexical.ok) throw new SafeFetchError('invalid_url', lexical.reason);
  return parsed;
}

/**
 * DNS-resolve a host to all A/AAAA addresses, reject if ANY is private, and return
 * the FIRST validated address to pin the outbound socket to. Every returned
 * address has been checked, so pinning to any one of them is safe; pinning is what
 * closes the rebinding TOCTOU (the connect path can't re-resolve to a private IP).
 */
async function resolveAndValidateHost(hostname: string): Promise<ValidatedAddress> {
  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (isPrivateIp(hostname)) {
      throw new SafeFetchError('blocked_host', `host is a non-public address`);
    }
    return { address: hostname, family: literalFamily };
  }
  let addresses: ValidatedAddress[];
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new SafeFetchError('dns_failure', `could not resolve host`);
  }
  if (addresses.length === 0) {
    throw new SafeFetchError('dns_failure', `host resolved to no addresses`);
  }
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new SafeFetchError('blocked_host', `host resolves to a non-public address`);
    }
  }
  return addresses[0];
}

/**
 * A `lookup` override that ALWAYS yields the pre-validated address, so Node's
 * connect path can never re-resolve the attacker-controlled name to a private IP.
 * Handles both callback conventions: `all: true` (array — Node ≥18 happy-eyeballs)
 * and the single-address form.
 */
function pinnedLookup(validated: ValidatedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: validated.address, family: validated.family }]);
    } else {
      callback(null, validated.address, validated.family);
    }
  };
}

/** `URL.hostname` keeps the brackets of an IPv6 literal; DNS, `isIP` and `http.request` want it bare. */
function bareHostname(parsed: URL): string {
  return parsed.hostname.replace(/^\[(.*)\]$/, '$1');
}

/** Parse a `Content-Type` header down to its lowercased `type/subtype`. */
function normalizeContentType(raw: string | undefined): string {
  return (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function contentTypeAllowed(ct: string, allowed: readonly string[]): boolean {
  return allowed.some((prefix) => ct.startsWith(prefix.toLowerCase()));
}

/** Read a single header value (first, if a multi-value array). */
function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

type Hop = {
  statusCode: number;
  headers: IncomingHttpHeaders;
  stream: IncomingMessage;
};

type HopRequest = {
  method: string;
  headers: Record<string, string>;
  body?: string;
};

/**
 * Open ONE request to `parsed`, pinned to `validated`. Resolves once the
 * response headers are in (the body stream is returned unread). The `signal`
 * (a timeout deadline) aborts the request at any stage.
 */
function requestHop(
  parsed: URL,
  validated: ValidatedAddress,
  hopRequest: HopRequest,
  connectTimeoutMs: number | undefined,
  signal: AbortSignal
): Promise<Hop> {
  const isHttps = parsed.protocol === 'https:';
  return new Promise<Hop>((resolve, reject) => {
    const req = (isHttps ? https : http).request(
      {
        protocol: parsed.protocol,
        // Real hostname → drives the Host header, SNI, and cert identity check.
        hostname: bareHostname(parsed),
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: hopRequest.method,
        // Pin the socket to the validated IP — the crux of the TOCTOU fix.
        lookup: pinnedLookup(validated),
        // A pooled keep-alive socket is keyed without `lookup`, so reusing one could bypass the pin.
        agent: false,
        signal,
        headers: hopRequest.headers,
      },
      (res) => {
        clearTimeout(connectTimer);
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, stream: res });
      }
    );
    const connectTimer = connectTimeoutMs
      ? setTimeout(
          () => req.destroy(new SafeFetchError('timeout', 'connect timed out')),
          connectTimeoutMs
        )
      : undefined;
    req.on('socket', (socket) =>
      socket.once(isHttps ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer))
    );
    req.on('error', (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });
    req.end(hopRequest.body);
  });
}

/** Map a raw transport error to a typed, non-leaky SafeFetchError. */
function mapTransportError(err: unknown): SafeFetchError {
  if (err instanceof SafeFetchError) return err;
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || code === 'ABORT_ERR') {
      return new SafeFetchError('timeout', 'request timed out');
    }
  }
  return new SafeFetchError('network', 'transport error');
}

/**
 * Read a response stream into a Buffer, destroying it once `maxBytes` is exceeded
 * or the deadline `signal` fires. The `Content-Length` header (when present +
 * oversize) short-circuits before a byte is read.
 */
function readCappedBody(
  stream: IncomingMessage,
  contentLength: string | undefined,
  initialMaxBytes: number,
  signal: AbortSignal,
  capFromHead?: SafeFetchOptions['capFromHead']
): Promise<Buffer> {
  let maxBytes = initialMaxBytes;
  const declared = Number(contentLength);
  if (Number.isFinite(declared) && declared > maxBytes) {
    stream.destroy();
    return Promise.reject(
      new SafeFetchError('too_large', `Content-Length ${declared} exceeds cap ${maxBytes}`)
    );
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };
    const fail = (e: SafeFetchError) => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(e);
    };
    const onAbort = () => fail(new SafeFetchError('timeout', 'request timed out'));
    let headChecked = !capFromHead;
    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (!headChecked && capFromHead && total >= capFromHead.headBytes) {
        headChecked = true;
        maxBytes = Math.min(maxBytes, capFromHead.maxBytes(Buffer.concat([...chunks, chunk])));
      }
      if (total > maxBytes) {
        fail(new SafeFetchError('too_large', `body exceeds cap ${maxBytes}`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(mapTransportError(err));
    };

    if (signal.aborted) {
      fail(new SafeFetchError('timeout', 'request timed out'));
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/** Discard a response body (free the socket) without reading it into memory. */
function drain(stream: IncomingMessage): void {
  stream.destroy();
}

/**
 * Perform an SSRF-hardened GET. Validates (lexical + DNS) the URL and every
 * redirect hop, PINS the outbound socket to the validated IP (closing the
 * DNS-rebinding TOCTOU), enforces the timeout / size / content-type controls, and
 * returns the final URL + content-type + capped body bytes. Throws
 * {@link SafeFetchError} (a typed, non-leaky failure) on any control violation or
 * transport error.
 */
export async function safeFetch(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxRedirects = opts.maxRedirects ?? 2;
  const deadlineAt = opts.deadlineMs != null ? Date.now() + opts.deadlineMs : null;
  let currentUrl = url;

  for (let hop = 0; ; hop++) {
    const parsed = assertLexicallySafe(currentUrl);
    if (opts.allowUrl && !opts.allowUrl(parsed)) {
      throw new SafeFetchError('blocked_host', 'URL outside the allowed set');
    }
    const validated = await resolveAndValidateHost(parsed.hostname);

    const remaining = deadlineAt != null ? deadlineAt - Date.now() : Infinity;
    if (remaining <= 0) throw new SafeFetchError('timeout', 'overall deadline exceeded');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(opts.timeoutMs, remaining));
    try {
      let res: Hop;
      try {
        res = await requestHop(
          parsed,
          validated,
          {
            method: 'GET',
            headers: {
              // A neutral UA + explicit Accept keeps some origins from serving a
              // login/redirect wall; harmless if ignored. NO cookie / auth headers.
              'user-agent': 'CivitaiBot/1.0 (+https://civitai.com)',
              accept: opts.allowedContentTypes.join(', ') || '*/*',
            },
          },
          opts.connectTimeoutMs,
          controller.signal
        );
      } catch (err) {
        throw mapTransportError(err);
      }

      // Manual redirect handling: re-validate + re-pin the Location host next hop.
      if (res.statusCode >= 300 && res.statusCode < 400) {
        drain(res.stream); // free the redirect response's socket before following.
        const location = headerValue(res.headers, 'location');
        if (!location) throw new SafeFetchError('bad_status', `redirect without a Location`);
        if (hop >= maxRedirects) {
          throw new SafeFetchError('too_many_redirects', `exceeded ${maxRedirects} redirects`);
        }
        // Resolve a possibly-relative Location against the current URL, then loop
        // (the top of the loop re-runs the lexical + DNS + pin guard on it).
        let next: string;
        try {
          next = new URL(location, parsed).toString();
        } catch {
          throw new SafeFetchError('invalid_url', 'malformed redirect Location');
        }
        currentUrl = next;
        continue;
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        drain(res.stream);
        throw new SafeFetchError('bad_status', `non-2xx status ${res.statusCode}`);
      }

      const contentType = normalizeContentType(headerValue(res.headers, 'content-type'));
      if (!contentTypeAllowed(contentType, opts.allowedContentTypes)) {
        drain(res.stream);
        throw new SafeFetchError('content_type', `disallowed content-type "${contentType}"`);
      }

      const bytes = await readCappedBody(
        res.stream,
        headerValue(res.headers, 'content-length'),
        opts.maxBytes,
        controller.signal,
        opts.capFromHead
      );
      return { finalUrl: parsed.toString(), contentType, bytes };
    } finally {
      clearTimeout(timer);
    }
  }
}

export type SafeRequestOptions = {
  method: 'POST' | 'PUT' | 'GET';
  headers?: Record<string, string>;
  body?: string;
  /**
   * One deadline in ms for the whole redirect chain (connect + response headers of every hop);
   * each hop gets what remains. DNS resolution is not timed. The response body is never read.
   */
  timeoutMs: number;
  /** Max redirect hops to follow (each re-validated and re-pinned). Default 3; 0 refuses any redirect. */
  maxRedirects?: number;
};

export type SafeRequestResult = { status: number; finalUrl: string };

/**
 * Lexical check for {@link safeRequest}: http(s) only, no userinfo, and a host that is either an
 * IP literal (vetted by `isPrivateIp` before connecting) or a public dotted name.
 */
function assertRequestUrlShape(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SafeFetchError('invalid_url', 'unparseable URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SafeFetchError('invalid_url', 'must be http or https');
  }
  if (parsed.username || parsed.password) {
    throw new SafeFetchError('invalid_url', 'URL must not contain credentials (user:pass@host)');
  }
  const host = checkedHostname(parsed);
  if (isIP(host)) return parsed;
  if (!host.includes('.') || host.endsWith('.')) {
    throw new SafeFetchError('invalid_url', 'hostname must be a public dotted name');
  }
  if (PRIVATE_HOSTNAME_PATTERNS.some((re) => re.test(host))) {
    throw new SafeFetchError('invalid_url', 'private/internal hostname');
  }
  return parsed;
}

/**
 * The host as {@link safeRequest} checks and resolves it: bare, with ONE trailing dot dropped so a
 * fully-qualified `example.com.` passes and `localhost.` still meets the dot-less/pattern checks.
 */
function checkedHostname(parsed: URL): string {
  return bareHostname(parsed).replace(/\.$/, '');
}

const REDIRECT_KEEPS_METHOD = new Set([307, 308]);

/**
 * SSRF-hardened request that SENDS to a user-supplied http(s) URL (e.g. a webhook delivery) and
 * reports only the status; the response body is discarded. Every hop is resolved, refused if ANY
 * resolved address is non-public, and connected to the vetted address (same pinning as
 * {@link safeFetch}). Redirects are re-validated per hop; 307/308 keep the method and body, other
 * 3xx become a bodiless GET, and `authorization` is dropped when the origin changes (as `fetch`
 * does). A non-2xx status is returned, not thrown. Throws {@link SafeFetchError} on a refused
 * target or a transport failure.
 */
export async function safeRequest(
  url: string,
  opts: SafeRequestOptions
): Promise<SafeRequestResult> {
  const maxRedirects = opts.maxRedirects ?? 3;
  let currentUrl = url;
  let hopRequest: HopRequest = {
    method: opts.method,
    headers: { ...opts.headers },
    body: opts.body,
  };

  const deadlineAt = Date.now() + opts.timeoutMs;

  for (let hop = 0; ; hop++) {
    const parsed = assertRequestUrlShape(currentUrl);
    const validated = await resolveAndValidateHost(checkedHostname(parsed));

    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new SafeFetchError('timeout', 'overall deadline exceeded');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let res: Hop;
    try {
      res = await requestHop(parsed, validated, hopRequest, undefined, controller.signal);
    } catch (err) {
      throw mapTransportError(err);
    } finally {
      clearTimeout(timer);
    }
    drain(res.stream);

    if (res.statusCode < 300 || res.statusCode >= 400) {
      return { status: res.statusCode, finalUrl: parsed.toString() };
    }

    const location = headerValue(res.headers, 'location');
    if (!location) return { status: res.statusCode, finalUrl: parsed.toString() };
    if (hop >= maxRedirects) {
      throw new SafeFetchError('too_many_redirects', `exceeded ${maxRedirects} redirects`);
    }
    let next: URL;
    try {
      next = new URL(location, parsed);
    } catch {
      throw new SafeFetchError('invalid_url', 'malformed redirect Location');
    }

    const headers = { ...hopRequest.headers };
    if (next.origin !== parsed.origin) {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') delete headers[name];
      }
    }
    if (REDIRECT_KEEPS_METHOD.has(res.statusCode)) {
      hopRequest = { ...hopRequest, headers };
    } else {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'content-type') delete headers[name];
      }
      hopRequest = { method: 'GET', headers };
    }
    currentUrl = next.toString();
  }
}
