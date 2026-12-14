import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the DNS resolver AND the node:http / node:https transports the fetch-time
// guard uses; each test drives them. Both are default-imports (`https.request`) in
// the module under test, so the mocks expose a `default`. Each module gets its OWN
// `request` mock, so a test can tell which one a URL reached; both delegate to
// `requestMock`, which drives the fake transport and counts calls across both.
// They are `vi.hoisted` so they exist when the hoisted `vi.mock` factories run.
const { requestMock, httpRequestMock, httpsRequestMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  httpRequestMock: vi.fn(),
  httpsRequestMock: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:https', () => ({ default: { request: httpsRequestMock } }));
vi.mock('node:http', () => ({ default: { request: httpRequestMock } }));

import { lookup } from 'node:dns/promises';
import { SafeFetchError, safeFetch, safeRequest } from '@civitai/shared/safe-fetch';

/**
 * SSRF-hardened fetch. Proves EVERY control: lexical (non-https, userinfo, IP
 * literal) reject, DNS-resolves-to-private reject, redirect-to-private reject,
 * redirect cap, size cap (header + mid-stream), content-type allowlist, non-2xx,
 * timeout — AND, critically, that the outbound SOCKET is PINNED to the validated
 * IP (the DNS-rebinding TOCTOU fix): the `lookup` override handed to
 * `https.request` yields the address `resolveAndValidateHost` validated, so a
 * public-then-private rebind can never land the connect on the private IP.
 * `http.request` / `https.request` + `node:dns` are mocked so the tests are pure + fast.
 */

const lookupMock = vi.mocked(lookup);

type FakeInit = { status?: number; headers?: Record<string, string>; chunks?: string[] };

/** A minimal IncomingMessage stand-in: a real Readable + statusCode/headers. */
function fakeResponse({ status = 200, headers = {}, chunks = [] as string[] }: FakeInit) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const stream = Readable.from(chunks.map((c) => Buffer.from(c)));
  return Object.assign(stream, { statusCode: status, headers: lower });
}

/** The options passed to each `https.request` / `http.request` call (assert pinning on these). */
let capturedOptions: any[] = [];
/** The body handed to each request's `end()`, by hop. */
let capturedBodies: Array<string | undefined> = [];

/**
 * Drive the transport. `responses` is consumed one-per-hop; a value of `'hang'`
 * makes the request never respond (so the abort deadline fires — timeout test);
 * an `Error` is emitted on the request.
 */
function primeTransport(...responses: Array<ReturnType<typeof fakeResponse> | Error | 'hang'>) {
  let i = 0;
  requestMock.mockImplementation((options: any, cb: (res: unknown) => void) => {
    capturedOptions.push(options);
    const req = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    req.end = (body?: string) => {
      capturedBodies.push(body);
      const r = responses[i++];
      if (r === 'hang') {
        options.signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          req.emit('error', e);
        });
        return;
      }
      if (r instanceof Error) {
        queueMicrotask(() => req.emit('error', r));
        return;
      }
      queueMicrotask(() => cb(r));
    };
    return req;
  });
}

beforeEach(() => {
  requestMock.mockReset();
  httpRequestMock.mockReset();
  httpsRequestMock.mockReset();
  httpRequestMock.mockImplementation((...args: unknown[]) => requestMock(...args));
  httpsRequestMock.mockImplementation((...args: unknown[]) => requestMock(...args));
  capturedOptions = [];
  capturedBodies = [];
  lookupMock.mockReset();
  // Default: every host resolves to a single public address.
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const HTML = { timeoutMs: 5000, maxBytes: 1000, allowedContentTypes: ['text/html'] } as const;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return '<<no-throw>>';
  } catch (e) {
    if (e instanceof SafeFetchError) return e.code;
    throw e;
  }
}

/** Invoke a captured `lookup` override and return the address(es) it yields. */
function invokeLookup(
  lookupFn: any,
  all: boolean
): { address: string; family: number } | Array<{ address: string; family: number }> {
  let out: any;
  lookupFn('ignored.example.com', { all }, (_err: unknown, a: unknown, family?: number) => {
    out = all ? a : { address: a, family };
  });
  return out;
}

describe('safeFetch — lexical rejects (no DNS / no request)', () => {
  it('rejects a non-https URL', async () => {
    expect(await code(safeFetch('http://example.com', HTML))).toBe('invalid_url');
    expect(requestMock).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('rejects userinfo (user:pass@host)', async () => {
    expect(await code(safeFetch('https://user:pass@example.com', HTML))).toBe('invalid_url');
    expect(await code(safeFetch('https://example.com@evil.com', HTML))).toBe('invalid_url');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('rejects an IP-literal host lexically', async () => {
    expect(await code(safeFetch('https://127.0.0.1', HTML))).toBe('invalid_url');
    expect(await code(safeFetch('https://2130706433', HTML))).toBe('invalid_url');
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('safeFetch — DNS-resolve guard', () => {
  it('rejects when the host resolves to a private address (DNS-rebinding)', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
    expect(await code(safeFetch('https://rebind.example.com', HTML))).toBe('blocked_host');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('rejects if ANY resolved address is private (mixed A records)', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ] as never);
    expect(await code(safeFetch('https://mixed.example.com', HTML))).toBe('blocked_host');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('maps a DNS failure to dns_failure', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    expect(await code(safeFetch('https://nxdomain.example.com', HTML))).toBe('dns_failure');
  });
});

describe('safeFetch — connection pinning (DNS-rebinding TOCTOU fix)', () => {
  it('pins the outbound socket to the validated IP; SNI/Host keep the hostname', async () => {
    lookupMock.mockResolvedValue([{ address: '203.0.113.7', family: 4 }] as never);
    primeTransport(fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['ok'] }));
    await safeFetch('https://vendor.example.com/app', HTML);

    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(httpRequestMock).not.toHaveBeenCalled();
    const opts = capturedOptions[0];
    // Host header + SNI + cert identity ride the real hostname, NOT the pinned IP.
    expect(opts.hostname).toBe('vendor.example.com');
    // The lookup override is what pins the socket — it yields ONLY the validated IP.
    expect(typeof opts.lookup).toBe('function');
    expect(invokeLookup(opts.lookup, true)).toEqual([{ address: '203.0.113.7', family: 4 }]);
    expect(invokeLookup(opts.lookup, false)).toEqual({ address: '203.0.113.7', family: 4 });
  });

  it('a public-then-private rebind cannot make the connect target the private IP', async () => {
    // Validation time: the authoritative server answers PUBLIC.
    lookupMock.mockResolvedValue([{ address: '198.51.100.9', family: 4 }] as never);
    primeTransport(fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['ok'] }));
    await safeFetch('https://rebind.example.com', HTML);

    const opts = capturedOptions[0];
    // Connect time: even if DNS now flips to a private IP, Node calls OUR pinned
    // lookup, which returns ONLY the validated public IP — never 169.254.169.254.
    const all = invokeLookup(opts.lookup, true) as Array<{ address: string }>;
    expect(all.map((a) => a.address)).toEqual(['198.51.100.9']);
    expect(all.some((a) => a.address === '169.254.169.254')).toBe(false);
    expect(invokeLookup(opts.lookup, false)).toEqual({ address: '198.51.100.9', family: 4 });
  });
});

describe('safeFetch — response controls', () => {
  it('returns bytes + content-type + finalUrl on a good response', async () => {
    primeTransport(
      fakeResponse({
        headers: { 'content-type': 'text/html; charset=utf-8' },
        chunks: ['<html>hi'],
      })
    );
    const r = await safeFetch('https://example.com/page', HTML);
    expect(r.contentType).toBe('text/html');
    expect(r.bytes.toString('utf8')).toBe('<html>hi');
    expect(r.finalUrl).toBe('https://example.com/page');
  });

  it('rejects a disallowed content-type', async () => {
    primeTransport(
      fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: ['{}'] })
    );
    expect(await code(safeFetch('https://example.com', HTML))).toBe('content_type');
  });

  it('rejects a non-2xx status', async () => {
    primeTransport(fakeResponse({ status: 404 }));
    expect(await code(safeFetch('https://example.com', HTML))).toBe('bad_status');
  });

  it('rejects an oversize body via the Content-Length header (pre-buffer)', async () => {
    primeTransport(
      fakeResponse({ headers: { 'content-type': 'text/html', 'content-length': '999999' } })
    );
    expect(await code(safeFetch('https://example.com', { ...HTML, maxBytes: 100 }))).toBe(
      'too_large'
    );
  });

  it('aborts mid-stream once the body exceeds maxBytes (lying/absent Content-Length)', async () => {
    // No content-length; body is 12 bytes but the cap is 5.
    primeTransport(
      fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['abcd', 'efgh', 'ijkl'] })
    );
    expect(await code(safeFetch('https://example.com', { ...HTML, maxBytes: 5 }))).toBe(
      'too_large'
    );
  });

  it('applies a tighter cap chosen from the first bytes as the body streams', async () => {
    primeTransport(
      fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['abcd', 'efgh', 'ijkl'] })
    );
    const capFromHead = { headBytes: 4, maxBytes: (head: Buffer) => (head[0] === 0x61 ? 6 : 100) };
    expect(
      await code(safeFetch('https://example.com', { ...HTML, maxBytes: 100, capFromHead }))
    ).toBe('too_large');
  });

  it('maps a request timeout (abort deadline) to timeout', async () => {
    primeTransport('hang');
    expect(await code(safeFetch('https://example.com', { ...HTML, timeoutMs: 20 }))).toBe(
      'timeout'
    );
  });

  it('maps a transport error to network', async () => {
    primeTransport(new Error('ECONNRESET'));
    expect(await code(safeFetch('https://example.com', HTML))).toBe('network');
  });
});

describe('safeFetch — redirects (re-validated + re-pinned per hop)', () => {
  it('re-validates a redirect Location and rejects one pointing at a private host', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'internal.example.com'
        ? ([{ address: '10.1.2.3', family: 4 }] as never)
        : ([{ address: '93.184.216.34', family: 4 }] as never)
    );
    primeTransport(
      fakeResponse({ status: 302, headers: { location: 'https://internal.example.com/x' } })
    );
    expect(await code(safeFetch('https://example.com', HTML))).toBe('blocked_host');
    // Only the FIRST hop opened a socket; the private redirect target never did.
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to a public host, re-pinning to the new host IP', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'www.example.com'
        ? ([{ address: '198.51.100.20', family: 4 }] as never)
        : ([{ address: '203.0.113.5', family: 4 }] as never)
    );
    primeTransport(
      fakeResponse({ status: 301, headers: { location: 'https://www.example.com/final' } }),
      fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['final'] })
    );
    const r = await safeFetch('https://example.com', HTML);
    expect(r.finalUrl).toBe('https://www.example.com/final');
    expect(r.bytes.toString('utf8')).toBe('final');
    // Hop 1 pinned the origin IP; hop 2 re-pinned to the redirect target's IP.
    expect(capturedOptions[0].hostname).toBe('example.com');
    expect(invokeLookup(capturedOptions[0].lookup, false)).toEqual({
      address: '203.0.113.5',
      family: 4,
    });
    expect(capturedOptions[1].hostname).toBe('www.example.com');
    expect(invokeLookup(capturedOptions[1].lookup, false)).toEqual({
      address: '198.51.100.20',
      family: 4,
    });
  });

  it('refuses a redirect outside allowUrl before resolving or connecting to it', async () => {
    // The second hop is primed so a missing check fails as a wrong code, not a hang.
    primeTransport(
      fakeResponse({ status: 302, headers: { location: 'https://evil.example/x' } }),
      fakeResponse({ headers: { 'content-type': 'text/html' }, chunks: ['evil'] })
    );
    const opts = { ...HTML, allowUrl: (u: URL) => u.hostname === 'example.com' };
    expect(await code(safeFetch('https://example.com', opts))).toBe('blocked_host');
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });

  it('caps the redirect chain', async () => {
    primeTransport(
      fakeResponse({ status: 302, headers: { location: 'https://example.com/loop' } }),
      fakeResponse({ status: 302, headers: { location: 'https://example.com/loop' } }),
      fakeResponse({ status: 302, headers: { location: 'https://example.com/loop' } }),
      fakeResponse({ status: 302, headers: { location: 'https://example.com/loop' } })
    );
    expect(await code(safeFetch('https://example.com', HTML))).toBe('too_many_redirects');
  });
});

describe('safeFetch — deadlineMs (ONE deadline for the whole chain)', () => {
  it('a redirect that used most of the budget leaves the next hop only the remainder', async () => {
    // Hop 1 answers a redirect after ~60 ms; hop 2 never answers. Per hop the limit is 5 s, so
    // without the overall deadline this would wait the full 5 s on hop 2.
    let hop = 0;
    requestMock.mockImplementation((options: any, cb: (res: unknown) => void) => {
      capturedOptions.push(options);
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => {
        if (hop++ === 0) {
          setTimeout(
            () => cb(fakeResponse({ status: 302, headers: { location: 'https://example.com/b' } })),
            60
          );
          return;
        }
        options.signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          req.emit('error', e);
        });
      };
      return req;
    });
    const started = Date.now();
    expect(
      await code(safeFetch('https://example.com', { ...HTML, timeoutMs: 5000, deadlineMs: 100 }))
    ).toBe('timeout');
    const elapsed = Date.now() - started;
    expect(requestMock).toHaveBeenCalledTimes(2);
    // ~100 ms; the per-hop limit alone would be 5000+.
    expect(elapsed).toBeLessThan(1500);
  });
});

describe('safeRequest — webhook-style sends to a user-supplied http(s) URL', () => {
  const POST = {
    method: 'POST',
    body: '{"event":"e"}',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic dTpw' },
    timeoutMs: 5000,
  } as const;

  async function requestCode(url: string, opts: Parameters<typeof safeRequest>[1] = POST) {
    return code(safeRequest(url, opts));
  }

  it('refuses a non-public IP-literal host before resolving or connecting', async () => {
    for (const url of [
      'http://127.0.0.1/hook',
      'http://10.20.30.40/hook',
      'http://172.16.5.4/hook',
      'http://192.168.1.10/hook',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.1.2/hook',
      'http://0.0.0.0/hook',
      'http://[::1]/hook',
      'http://[fc00::5]/hook',
      'http://[fe80::5]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      // The URL parser normalises these to 127.0.0.1.
      'http://2130706433/hook',
      'http://0x7f000001/hook',
      'http://0177.0.0.1/hook',
      'http://127.1/hook',
    ]) {
      expect(await requestCode(url), url).toBe('blocked_host');
    }
    expect(lookupMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('refuses non-http(s) schemes, userinfo, and internal or dot-less names', async () => {
    for (const url of [
      'ftp://example.com/hook',
      'file:///etc/passwd',
      'https://user:pass@example.com/hook',
      'http://localhost:3000/hook',
      'http://intranet/hook',
      'http://metadata.google.internal/hook',
      'http://hooks.corp/hook',
    ]) {
      expect(await requestCode(url), url).toBe('invalid_url');
    }
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('refuses a hostname when ANY resolved address is non-public, without connecting', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ] as never);
    expect(await requestCode('https://rebind.example.com/hook')).toBe('blocked_host');
    lookupMock.mockResolvedValue([{ address: 'fd00::7', family: 6 }] as never);
    expect(await requestCode('https://v6.example.com/hook')).toBe('blocked_host');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('sends the method, headers and body over a socket pinned to the vetted address', async () => {
    lookupMock.mockResolvedValue([{ address: '203.0.113.7', family: 4 }] as never);
    primeTransport(fakeResponse({ status: 204 }));
    const r = await safeRequest('http://hooks.example.com:8080/in?x=1', POST);

    expect(httpRequestMock).toHaveBeenCalledTimes(1);
    expect(httpsRequestMock).not.toHaveBeenCalled();

    expect(r).toEqual({ status: 204, finalUrl: 'http://hooks.example.com:8080/in?x=1' });
    const opts = capturedOptions[0];
    expect(opts.protocol).toBe('http:');
    expect(opts.hostname).toBe('hooks.example.com');
    expect(opts.port).toBe('8080');
    expect(opts.path).toBe('/in?x=1');
    expect(opts.method).toBe('POST');
    expect(opts.headers).toEqual(POST.headers);
    expect(capturedBodies).toEqual(['{"event":"e"}']);
    expect(invokeLookup(opts.lookup, true)).toEqual([{ address: '203.0.113.7', family: 4 }]);
    expect(invokeLookup(opts.lookup, false)).toEqual({ address: '203.0.113.7', family: 4 });
  });

  it('delivers to public IP literals (v4 and bracketed v6) without a DNS lookup', async () => {
    primeTransport(fakeResponse({ status: 200 }), fakeResponse({ status: 200 }));
    expect((await safeRequest('https://1.1.1.1/hook', POST)).status).toBe(200);
    expect((await safeRequest('https://[2606:4700:4700::1111]/hook', POST)).status).toBe(200);
    expect(lookupMock).not.toHaveBeenCalled();
    expect(capturedOptions[1].hostname).toBe('2606:4700:4700::1111');
    expect(invokeLookup(capturedOptions[1].lookup, false)).toEqual({
      address: '2606:4700:4700::1111',
      family: 6,
    });
  });

  it('delivers to a fully-qualified name with one trailing dot, resolving it without the dot', async () => {
    lookupMock.mockResolvedValue([{ address: '203.0.113.9', family: 4 }] as never);
    primeTransport(fakeResponse({ status: 200 }));
    expect((await safeRequest('https://hooks.example.com./in', POST)).status).toBe(200);
    expect(lookupMock).toHaveBeenCalledWith('hooks.example.com', { all: true });
    expect(invokeLookup(capturedOptions[0].lookup, false)).toEqual({
      address: '203.0.113.9',
      family: 4,
    });
  });

  it('still refuses localhost. after dropping the trailing dot', async () => {
    expect(await requestCode('http://localhost./hook')).toBe('invalid_url');
    expect(await requestCode('http://localhost.:3000/hook')).toBe('invalid_url');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('opens every request with agent: false so no pooled socket bypasses the pin', async () => {
    primeTransport(fakeResponse({ status: 200 }));
    await safeRequest('https://example.com/in', POST);
    expect(capturedOptions[0].agent).toBe(false);
  });

  it('applies timeoutMs once across the whole redirect chain', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let hop = 0;
      requestMock.mockImplementation((options: any, cb: (res: unknown) => void) => {
        capturedOptions.push(options);
        const req = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
        req.end = () => {
          if (hop++ === 0) {
            // Hop 1 uses 10 s of the 15 s budget, then redirects.
            setTimeout(
              () => cb(fakeResponse({ status: 307, headers: { location: '/next' } })),
              10_000
            );
            return;
          }
          // Hop 2 never answers; only the deadline can end it.
          options.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            req.emit('error', e);
          });
        };
        return req;
      });

      let outcome: string | undefined;
      void requestCode('https://example.com/in', { ...POST, timeoutMs: 15_000 }).then((c) => {
        outcome = c;
      });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(requestMock).toHaveBeenCalledTimes(2);
      expect(outcome).toBeUndefined();
      // A per-hop timer would still have 10 s left on hop 2 here.
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends an https: URL through https.request and a redirect to http: through http.request', async () => {
    primeTransport(
      fakeResponse({ status: 307, headers: { location: 'http://plain.example.net/in' } }),
      fakeResponse({ status: 200 })
    );
    const r = await safeRequest('https://example.com/in', POST);

    expect(r.status).toBe(200);
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(httpsRequestMock.mock.calls[0][0]).toMatchObject({
      protocol: 'https:',
      hostname: 'example.com',
    });
    expect(httpRequestMock).toHaveBeenCalledTimes(1);
    expect(httpRequestMock.mock.calls[0][0]).toMatchObject({
      protocol: 'http:',
      hostname: 'plain.example.net',
    });
  });

  it('returns a non-2xx status instead of throwing', async () => {
    primeTransport(fakeResponse({ status: 503 }));
    expect((await safeRequest('https://example.com/hook', POST)).status).toBe(503);
  });

  it('refuses a redirect to a host that resolves to a private address', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'internal.example.com'
        ? ([{ address: '10.1.2.3', family: 4 }] as never)
        : ([{ address: '93.184.216.34', family: 4 }] as never)
    );
    // The second hop is primed so a missing check fails as a wrong code, not a hang.
    primeTransport(
      fakeResponse({ status: 307, headers: { location: 'http://internal.example.com/x' } }),
      fakeResponse({ status: 200 })
    );
    expect(await requestCode('https://example.com/hook')).toBe('blocked_host');
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to a private IP literal', async () => {
    primeTransport(
      fakeResponse({ status: 302, headers: { location: 'http://169.254.169.254/latest' } }),
      fakeResponse({ status: 200 })
    );
    expect(await requestCode('https://example.com/hook')).toBe('blocked_host');
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('follows a 308 to a public host with the same method and body, re-pinned, minus cross-origin auth', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'new.example.net'
        ? ([{ address: '198.51.100.20', family: 4 }] as never)
        : ([{ address: '203.0.113.5', family: 4 }] as never)
    );
    primeTransport(
      fakeResponse({ status: 308, headers: { location: 'https://new.example.net/in' } }),
      fakeResponse({ status: 202 })
    );
    const r = await safeRequest('https://old.example.com/in', POST);

    expect(r).toEqual({ status: 202, finalUrl: 'https://new.example.net/in' });
    expect(capturedOptions[1].method).toBe('POST');
    expect(capturedBodies).toEqual(['{"event":"e"}', '{"event":"e"}']);
    expect(capturedOptions[1].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(invokeLookup(capturedOptions[1].lookup, false)).toEqual({
      address: '198.51.100.20',
      family: 4,
    });
  });

  it('turns a 302 into a bodiless GET and keeps auth on the same origin', async () => {
    primeTransport(
      fakeResponse({ status: 302, headers: { location: '/moved' } }),
      fakeResponse({ status: 200 })
    );
    await safeRequest('https://example.com/in', POST);
    expect(capturedOptions[1].method).toBe('GET');
    expect(capturedBodies[1]).toBeUndefined();
    expect(capturedOptions[1].headers).toEqual({ Authorization: 'Basic dTpw' });
  });

  it('caps the redirect chain, and maxRedirects: 0 refuses any redirect', async () => {
    const loop = () => fakeResponse({ status: 307, headers: { location: '/again' } });
    primeTransport(loop(), loop(), loop(), loop(), loop());
    expect(await requestCode('https://example.com/in')).toBe('too_many_redirects');
    expect(requestMock).toHaveBeenCalledTimes(4);

    requestMock.mockReset();
    primeTransport(loop(), fakeResponse({ status: 200 }));
    expect(await requestCode('https://example.com/in', { ...POST, maxRedirects: 0 })).toBe(
      'too_many_redirects'
    );
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});
