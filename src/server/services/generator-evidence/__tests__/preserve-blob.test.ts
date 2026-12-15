import { createHash } from 'crypto';
import type { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type { EvidenceStore } from '~/server/services/generator-evidence/preserve-blob';
import {
  MAX_EVIDENCE_BYTES,
  preserveBlob,
} from '~/server/services/generator-evidence/preserve-blob';

/** Copying one generator blob into the evidence store. Every id, host and byte below is invented. */

const config = {
  base: 'https://orchestrator.example.invalid',
  origin: 'https://orchestrator.example.invalid',
  token: async () => 'test-token',
};
const BLOB = 'ABCDEF0123456789.png';
const bytes = Buffer.from('original bytes of the file');
const sha = createHash('sha256').update(bytes).digest('hex');

type Route = (url: URL, init?: RequestInit) => Response;
let routes: Route;
const calls: { url: URL; method: string }[] = [];

function memoryStore(override?: Partial<EvidenceStore>) {
  const objects = new Map<string, Buffer>();
  const store: EvidenceStore & { objects: Map<string, Buffer> } = {
    objects,
    read: async (key: string) => new Uint8Array(objects.get(key) ?? Buffer.alloc(0)),
    upload: vi.fn(async (key: string, body: Readable) => {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      objects.set(key, Buffer.concat(chunks));
    }),
    head: vi.fn(async (key: string) => {
      const object = objects.get(key);
      return object ? { bytes: object.length } : null;
    }),
    sha256: vi.fn(async (key: string) =>
      createHash('sha256')
        .update(objects.get(key) ?? Buffer.alloc(0))
        .digest('hex')
    ),
    ...override,
  };
  return store;
}

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 308, headers: { location, ...headers } });

beforeEach(() => {
  calls.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? 'GET' });
    return routes(url, init);
  });
});
afterEach(() => vi.restoreAllMocks());

const input = {
  userId: 7,
  jobKey: '7-20261101000000000000',
  blobId: BLOB,
  role: 'output' as const,
  moderatorId: 1,
};

describe('preserveBlob', () => {
  it('copies the original, hashing it, and reads the copy back before calling it preserved', async () => {
    routes = (url) =>
      url.pathname === `/v2/consumer/blobs/${BLOB}`
        ? redirect('/v2/consumer/blobs/content/signed-token')
        : new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } });
    const store = memoryStore();

    const result = await preserveBlob({ config, store }, input);

    expect(result).toMatchObject({ status: 'preserved', sha256: sha, bytes: bytes.length });
    expect(store.objects.get(result.evidenceKey as string)?.equals(bytes)).toBe(true);
  });

  it('never uploads the placeholder a withheld blob redirects to', async () => {
    routes = (url) =>
      url.pathname.endsWith('/refresh')
        ? new Response('{}', { status: 200 })
        : url.pathname === `/v2/consumer/blobs/${BLOB}`
        ? redirect('/v2/consumer/blobs/blocked/placeholder-token', {
            'x-blocked-reason': 'Withheld',
          })
        : new Response(Buffer.from('placeholder png'), {
            status: 403,
            headers: { 'content-type': 'image/png' },
          });
    const store = memoryStore();

    const result = await preserveBlob({ config, store }, input);

    expect(result).toMatchObject({ status: 'blocked-unreadable', blockedReason: 'Withheld' });
    expect(store.upload).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.pathname.includes('/blocked/'))).toBe(false);
  });

  it('never uploads a content response that says it is withheld', async () => {
    routes = (url) =>
      url.pathname.endsWith('/refresh')
        ? new Response('{}', { status: 200 })
        : url.pathname === `/v2/consumer/blobs/${BLOB}`
        ? redirect('/v2/consumer/blobs/content/signed-token')
        : new Response(Buffer.from('placeholder png'), {
            status: 200,
            headers: { 'content-type': 'image/png', 'x-blocked-reason': 'Withheld' },
          });
    const store = memoryStore();

    const result = await preserveBlob({ config, store }, input);

    expect(result.status).toBe('blocked-unreadable');
    expect(store.upload).not.toHaveBeenCalled();
  });

  it('never uploads a body that is not media', async () => {
    routes = (url) =>
      url.pathname === `/v2/consumer/blobs/${BLOB}`
        ? redirect('/v2/consumer/blobs/content/signed-token')
        : new Response('<html>error</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
    const store = memoryStore();

    const result = await preserveBlob({ config, store }, input);

    expect(result.status).toBe('unavailable');
    expect(store.upload).not.toHaveBeenCalled();
  });

  it('does not call a copy preserved when it reads back different bytes', async () => {
    routes = (url) =>
      url.pathname === `/v2/consumer/blobs/${BLOB}`
        ? redirect('/v2/consumer/blobs/content/signed-token')
        : new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } });
    const store = memoryStore({ sha256: vi.fn(async () => 'f'.repeat(64)) });

    const result = await preserveBlob({ config, store }, input);

    expect(result.status).toBe('unavailable');
    expect(result.evidenceKey).toBeUndefined();
  });

  it.each([
    ['the orchestrator refuses it', () => new Response('{}', { status: 503 }), 503],
    [
      'no response comes back',
      () => {
        throw new TypeError('fetch failed');
      },
      0,
    ],
  ])(
    'logs a failed refresh when %s, with the blob id and status only',
    async (_, refresh, status) => {
      loggingMock.logToAxiom.mockClear();
      routes = (url) =>
        url.pathname.endsWith('/refresh')
          ? refresh()
          : redirect('/v2/consumer/blobs/blocked/placeholder-token', {
              'x-blocked-reason': 'Withheld',
            });

      const result = await preserveBlob({ config, store: memoryStore() }, input);

      expect(result).toMatchObject({ status: 'blocked-unreadable' });
      expect(result.refreshedAt).toBeUndefined();
      expect(loggingMock.logToAxiom).toHaveBeenCalledTimes(1);
      expect(loggingMock.logToAxiom).toHaveBeenCalledWith({
        type: 'error',
        name: 'generator-evidence-refresh-failed',
        message: 'the orchestrator did not refresh a withheld blob',
        blobId: BLOB,
        status,
      });
    }
  );

  it('reads by key alone and restarts retention through the blob route, never a workflow route', async () => {
    routes = (url) =>
      url.pathname.endsWith('/refresh')
        ? new Response('{}', { status: 200 })
        : redirect('/v2/consumer/blobs/blocked/placeholder-token', {
            'x-blocked-reason': 'Withheld',
          });

    const result = await preserveBlob({ config, store: memoryStore() }, input);

    expect(result.refreshedAt).toBeDefined();
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      `GET /v2/consumer/blobs/${BLOB}`,
      `POST /v2/consumer/blobs/${BLOB}/refresh`,
    ]);
    for (const { url } of calls) {
      expect(url.pathname).not.toMatch(/workflow/i);
      expect([...url.searchParams.keys()]).toEqual([]);
    }
  });
});

describe('preserveBlob, copying a withheld blob through the orchestrator', () => {
  const SECRET = 'X-Amz-Signature=not-a-real-signature';
  const STORE_ORIGIN = 'https://evidence.example.invalid';
  const meta = (metadata: Record<string, string>) =>
    new Response(JSON.stringify({ blobId: BLOB, metadata, url: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const described = {
    'Content-Length': String(bytes.length),
    'Content-Type': 'image/png',
    'blocked-reason': 'Withheld',
  };

  /** The orchestrator side: a withheld probe, a describe, and a copy that writes `sent` to the url's key. */
  function orchestrator(
    store: ReturnType<typeof memoryStore>,
    opts: {
      metadata?: Record<string, string>;
      copyStatus?: number;
      sent?: Buffer;
      reportedSha?: string;
      reportedBytes?: number;
      reportedType?: string;
      describeStatus?: number;
    } = {}
  ): Route {
    return (url, init) => {
      if (url.pathname.endsWith('/refresh')) return new Response('{}', { status: 200 });
      if (url.pathname === `/v2/consumer/blobs/${BLOB}`)
        return redirect('/v2/consumer/blobs/blocked/placeholder-token', {
          'x-blocked-reason': 'Withheld',
        });
      if (url.pathname === `/v1/manager/blobs/${BLOB}`)
        return opts.describeStatus
          ? new Response(null, { status: opts.describeStatus })
          : meta(opts.metadata ?? described);
      if (url.pathname === `/v1/manager/blobs/${BLOB}/copies`) {
        const body = JSON.parse(String(init?.body)) as { url: string; bytes: number };
        if (opts.copyStatus)
          return new Response(JSON.stringify({ detail: `could not PUT ${body.url}` }), {
            status: opts.copyStatus,
          });
        const sent = opts.sent ?? bytes;
        store.objects.set(decodeURIComponent(new URL(body.url).pathname.slice(1)), sent);
        return new Response(
          JSON.stringify({
            blobId: BLOB,
            bytes: opts.reportedBytes ?? body.bytes,
            sha256: opts.reportedSha ?? createHash('sha256').update(sent).digest('hex'),
            contentType: opts.reportedType ?? 'image/png',
            blockedReason: 'Withheld',
          }),
          { status: 201 }
        );
      }
      return new Response(null, { status: 500 });
    };
  }

  function copyingStore(override?: Partial<EvidenceStore>) {
    return memoryStore({
      presignPut: vi.fn(async (key: string) => `${STORE_ORIGIN}/${key}?${SECRET}`),
      ...override,
    });
  }
  const on = { copyWithheld: async () => true };

  it('preserves the copy, keeping its screening reason, when every size and hash agrees', async () => {
    const store = copyingStore();
    routes = orchestrator(store);

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result).toMatchObject({
      status: 'preserved',
      blockedReason: 'Withheld',
      sha256: sha,
      bytes: bytes.length,
      contentType: 'image/png',
    });
    expect(store.objects.get(result.evidenceKey as string)?.equals(bytes)).toBe(true);
    expect(store.presignPut).toHaveBeenCalledWith(result.evidenceKey, bytes.length, 'image/png');
    expect(store.upload).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.pathname.includes('/blocked/'))).toBe(false);
  });

  it('records the type the upload was signed for, not the one the orchestrator reports', async () => {
    const store = copyingStore();
    routes = orchestrator(store, { reportedType: 'application/octet-stream' });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result).toMatchObject({ status: 'preserved', contentType: 'image/png' });
  });

  it('gives the copy an opaque key, a fresh one each time, since the orchestrator logs its path', async () => {
    const store = copyingStore();
    routes = orchestrator(store);

    const first = await preserveBlob({ config, store, ...on }, input);
    const second = await preserveBlob({ config, store, ...on }, input);

    expect(first).toMatchObject({
      status: 'preserved',
      evidenceKey: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(second.evidenceKey).toMatch(/^[0-9a-f]{32}$/);
    expect(second.evidenceKey).not.toBe(first.evidenceKey);
  });

  it('does not call a copy preserved when the store reads back a different sha256', async () => {
    const store = copyingStore({ sha256: vi.fn(async () => 'f'.repeat(64)) });
    routes = orchestrator(store);

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('unavailable');
    expect(result.evidenceKey).toBeUndefined();
    expect(result.sha256).toBeUndefined();
    expect(result.refreshedAt).toBeDefined();
  });

  it('does not call a copy preserved when the orchestrator reports a different sha256', async () => {
    const store = copyingStore();
    routes = orchestrator(store, { reportedSha: 'e'.repeat(64) });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('unavailable');
    expect(result.evidenceKey).toBeUndefined();
  });

  it('does not call a copy preserved when the orchestrator reports a different size', async () => {
    const store = copyingStore();
    routes = orchestrator(store, { reportedBytes: bytes.length + 1 });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('unavailable');
  });

  it('does not call a copy preserved when the store holds a different size', async () => {
    const store = copyingStore({ head: vi.fn(async () => ({ bytes: bytes.length - 1 })) });
    routes = orchestrator(store);

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('unavailable');
  });

  it('never signs an upload for a file described as larger than the evidence limit', async () => {
    const store = copyingStore();
    routes = orchestrator(store, {
      metadata: { ...described, 'Content-Length': String(MAX_EVIDENCE_BYTES + 1) },
    });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result).toMatchObject({ status: 'unavailable', reason: 'too large to preserve' });
    expect(store.presignPut).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.pathname.endsWith('/copies'))).toBe(false);
  });

  it('never signs an upload for a file described as something other than media', async () => {
    const store = copyingStore();
    routes = orchestrator(store, { metadata: { ...described, 'Content-Type': 'text/html' } });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('unavailable');
    expect(store.presignPut).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'gone'],
    [409, 'unavailable'],
    [400, 'unavailable'],
    [502, 'unavailable'],
  ] as const)('records a copy refused with %i as %s', async (status, recorded) => {
    const store = copyingStore();
    routes = orchestrator(store, { copyStatus: status });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result).toMatchObject({ status: recorded, blockedReason: 'Withheld' });
    expect(result.evidenceKey).toBeUndefined();
  });

  it('records a file the orchestrator no longer describes as gone, without signing', async () => {
    const store = copyingStore();
    routes = orchestrator(store, { describeStatus: 404 });

    const result = await preserveBlob({ config, store, ...on }, input);

    expect(result.status).toBe('gone');
    expect(store.presignPut).not.toHaveBeenCalled();
  });

  it('never puts the presigned url in the record, whatever the copy answers', async () => {
    const outcomes: unknown[] = [];
    for (const copyStatus of [400, 404, 409, 500, 502]) {
      const store = copyingStore();
      routes = orchestrator(store, { copyStatus });
      outcomes.push(await preserveBlob({ config, store, ...on }, input));
    }
    const store = copyingStore();
    routes = orchestrator(store);
    vi.mocked(globalThis.fetch).mockImplementation(async (request, init) => {
      const url = new URL(String(request));
      if (url.pathname.endsWith('/copies')) throw new Error(`socket closed for ${init?.body}`);
      return routes(url, init);
    });
    outcomes.push(await preserveBlob({ config, store, ...on }, input));

    expect(outcomes).toHaveLength(6);
    for (const outcome of outcomes) {
      const text = JSON.stringify(outcome);
      expect(text).not.toContain('X-Amz-Signature');
      expect(text).not.toContain(STORE_ORIGIN);
    }
  });

  it('with the switch off, records the blob as unreadable and asks only the probe and refresh', async () => {
    const store = copyingStore();
    routes = orchestrator(store);

    const result = await preserveBlob({ config, store, copyWithheld: async () => false }, input);

    expect(result).toMatchObject({ status: 'blocked-unreadable', blockedReason: 'Withheld' });
    expect(store.presignPut).not.toHaveBeenCalled();
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      `GET /v2/consumer/blobs/${BLOB}`,
      `POST /v2/consumer/blobs/${BLOB}/refresh`,
    ]);
  });
});
