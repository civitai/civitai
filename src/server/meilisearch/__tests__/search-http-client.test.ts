import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeiliSearch, MeiliSearchApiError } from 'meilisearch';
import { searchClientConfig } from '~/server/meilisearch/search-http-client';
import { meiliClientBackendCalls } from '~/server/prom/meili-client.metrics';

const INTERNAL = 'http://search-internal.test';
const PUBLIC = 'http://search.test';
const API_KEY = 'test-key';

type FetchCall = { url: string; init: RequestInit };
type Answer = (url: string, init: RequestInit) => Promise<Response>;

const calls: FetchCall[] = [];
function serve(answer: Answer) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init);
    })
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const refused = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
  });

const reset = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }),
  });

/** Settles after `ms`, or rejects with the signal's reason once it aborts, as fetch does. */
function answerAfter(ms: number, init: RequestInit, response: () => Response) {
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(response()), ms);
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal?.reason);
    });
  });
}

const never = (_url: string, init: RequestInit) =>
  answerAfter(60_000, init, () => json({ hits: [] }));

function client({ internalHost = INTERNAL as string | null, timeoutsDisabled = false } = {}) {
  return new MeiliSearch(
    searchClientConfig({
      host: PUBLIC,
      internalHost: internalHost ?? undefined,
      apiKey: API_KEY,
      timeoutsDisabled: () => timeoutsDisabled,
    })
  );
}

async function count(backend: string, outcome: string) {
  const { values } = await meiliClientBackendCalls.get();
  return (
    values.find((v) => v.labels.backend === backend && v.labels.outcome === outcome)?.value ?? 0
  );
}

const headerOf = (init: RequestInit, name: string) =>
  (init.headers as Record<string, string>)[name];

beforeEach(() => {
  calls.length = 0;
  meiliClientBackendCalls.reset();
});
afterEach(() => vi.unstubAllGlobals());

describe('searchClient with SEARCH_CLIENT_INTERNAL_HOST', () => {
  it('a 200 from the internal address is the answer, parsed, in one call', async () => {
    serve(async () => json({ hits: [{ id: 7 }], query: 'cat' }));

    const res = await client().index('models').search('cat');

    expect(res).toEqual({ hits: [{ id: 7 }], query: 'cat' });
    expect(calls.map((c) => c.url)).toEqual([`${INTERNAL}/indexes/models/search`]);
    expect(await count('internal', 'ok')).toBe(1);
    expect(await count('public', 'ok')).toBe(0);
  });

  it('a search the internal address refuses is resent unchanged to SEARCH_HOST', async () => {
    serve(async (url) => {
      if (url.startsWith(INTERNAL)) throw refused();
      return json({ hits: [{ id: 3 }] });
    });

    const res = await client().index('models').search('cat', { limit: 5 });

    expect(res).toEqual({ hits: [{ id: 3 }] });
    const [first, retry] = calls;
    expect(calls).toHaveLength(2);
    expect(first.url).toBe(`${INTERNAL}/indexes/models/search`);
    expect(retry.url).toBe(`${PUBLIC}/indexes/models/search`);
    expect(retry.init.method).toBe('POST');
    expect(JSON.parse(retry.init.body as string)).toEqual({ q: 'cat', limit: 5 });
    expect(retry.init.body).toBe(first.init.body);
    expect(headerOf(retry.init, 'Authorization')).toBe(`Bearer ${API_KEY}`);
    expect(await count('internal', 'error')).toBe(1);
    expect(await count('public', 'ok')).toBe(1);
  });

  it('a GET keeps its query string on the resend', async () => {
    serve(async (url) => {
      if (url.startsWith(INTERNAL)) throw reset();
      return json({ results: [], limit: 5, offset: 0, total: 0 });
    });

    await client()
      .index('models')
      .getDocuments({ limit: 5, fields: ['id', 'name'] });

    expect(calls).toHaveLength(2);
    const sent = new URL(calls[1].url);
    expect(sent.origin + sent.pathname).toBe(`${PUBLIC}/indexes/models/documents`);
    expect(sent.search).toBe(new URL(calls[0].url).search);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ limit: '5', fields: 'id,name' });
    expect(calls[1].init.method).toBe('GET');
  });

  it('a read with no response headers within 1 s is resent to SEARCH_HOST', async () => {
    serve(async (url, init) => (url.startsWith(INTERNAL) ? never(url, init) : json({ hits: [] })));

    const started = performance.now();
    await client().index('models').search('cat');
    const elapsed = performance.now() - started;

    expect(calls.map((c) => new URL(c.url).origin)).toEqual([INTERNAL, PUBLIC]);
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4_000);
    expect(await count('internal', 'timeout')).toBe(1);
    expect(await count('public', 'ok')).toBe(1);
  });

  it('with the timeouts-off switch thrown, a slow read is waited for, not resent', async () => {
    serve(async (_url, init) => answerAfter(1_500, init, () => json({ hits: [{ id: 1 }] })));

    const res = await client({ timeoutsDisabled: true }).index('models').search('cat');

    expect(res).toEqual({ hits: [{ id: 1 }] });
    expect(calls).toHaveLength(1);
  });

  it('a write answered after 1.5 s is neither cut off nor resent', async () => {
    serve(async (_url, init) =>
      answerAfter(1_500, init, () =>
        json({ taskUid: 1, indexUid: 'models', status: 'enqueued' }, 202)
      )
    );

    const task = await client()
      .index('models')
      .updateDocuments([{ id: 1 }]);

    expect(task.taskUid).toBe(1);
    expect(calls.map((c) => c.url)).toEqual([`${INTERNAL}/indexes/models/documents`]);
    expect(calls[0].init.method).toBe('PUT');
    expect(await count('internal', 'ok')).toBe(1);
  });

  it('a write is resent only when it never left this process', async () => {
    serve(async (url) => {
      if (url.startsWith(INTERNAL)) throw refused();
      return json({ taskUid: 2, indexUid: 'models', status: 'enqueued' }, 202);
    });
    await client()
      .index('models')
      .addDocuments([{ id: 1 }]);
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['POST', `${INTERNAL}/indexes/models/documents`],
      ['POST', `${PUBLIC}/indexes/models/documents`],
    ]);

    // A reset can come after the backend took the write, so resending could apply it twice.
    calls.length = 0;
    serve(async () => {
      throw reset();
    });
    await expect(
      client()
        .index('models')
        .addDocuments([{ id: 1 }])
    ).rejects.toMatchObject({ name: 'MeiliSearchCommunicationError' });
    expect(calls).toHaveLength(1);
  });

  it('a response of any status is final and fails exactly as without the internal address', async () => {
    const answers: (() => Response)[] = [
      () => json({ message: 'down', code: 'internal', type: 'internal', link: 'x' }, 503),
      () =>
        json({ message: 'bad filter', code: 'invalid_search_filter', type: 'x', link: 'x' }, 400),
      () => new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }),
    ];
    for (const answer of answers) {
      const failureOf = async (internalHost: string | null) => {
        calls.length = 0;
        serve(async () => answer());
        const error = (await client({ internalHost })
          .index('models')
          .search('cat')
          .then(
            () => undefined,
            (e: unknown) => e
          )) as Record<string, unknown> | undefined;
        return {
          calls: calls.length,
          error: {
            class: error?.constructor,
            name: error?.name,
            message: error?.message,
            httpStatus: error?.httpStatus,
            code: error?.code,
            statusCode: error?.statusCode,
          },
        };
      };

      const withFallback = await failureOf(INTERNAL);
      const without = await failureOf(null);

      expect(withFallback.calls).toBe(1);
      expect(withFallback.error).toEqual(without.error);
    }

    serve(async () => answers[0]());
    const apiError = await client()
      .index('models')
      .search('cat')
      .catch((e: unknown) => e);
    expect(apiError).toBeInstanceOf(MeiliSearchApiError);
    expect(apiError).toMatchObject({ httpStatus: 503, code: 'internal', message: 'down' });
  });

  it('a call the caller aborted is not resent', async () => {
    serve(never);
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 50);

    await expect(
      client().index('models').search('cat', {}, { signal: caller.signal })
    ).rejects.toMatchObject({ name: 'MeiliSearchCommunicationError' });

    expect(calls).toHaveLength(1);
    const { values } = await meiliClientBackendCalls.get();
    expect(values.map((v) => v.labels)).toEqual([{ backend: 'internal', outcome: 'error' }]);
  });
});

describe('searchClient without SEARCH_CLIENT_INTERNAL_HOST', () => {
  it('queries SEARCH_HOST through the SDK default fetch and counts nothing', async () => {
    expect(
      searchClientConfig({
        host: PUBLIC,
        internalHost: undefined,
        apiKey: API_KEY,
        timeoutsDisabled: () => false,
      })
    ).toEqual({ host: PUBLIC, apiKey: API_KEY });

    serve(async () => json({ hits: [] }));
    await client({ internalHost: null }).index('models').search('cat');

    expect(calls.map((c) => c.url)).toEqual([`${PUBLIC}/indexes/models/search`]);
    expect((await meiliClientBackendCalls.get()).values).toEqual([]);
  });
});
