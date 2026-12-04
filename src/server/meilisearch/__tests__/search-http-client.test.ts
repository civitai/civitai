import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeiliSearch, MeiliSearchApiError } from 'meilisearch';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { allowConnection } from '~/__tests__/network-guard';
import * as searchHttpClient from '~/server/meilisearch/search-http-client';
import * as metrics from '~/server/prom/meili-client.metrics';
import { SearchKeyPair } from '~/server/meilisearch/search-key-pair';
import { logToAxiom } from '~/server/logging/client';

vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/server/logging/client')>()),
  logToAxiom: vi.fn(),
}));

const { searchClientConfig } = searchHttpClient;
const { meiliClientBackendCalls } = metrics;

const INTERNAL = 'http://search-internal.test';
const PUBLIC = 'http://search.test';
const API_KEY = 'test-key';

type FetchCall = { url: string; init: RequestInit };
type Answer = (url: string, init: RequestInit) => Promise<Response>;
type ProbeResult = 'ok' | 'timeout' | 'error';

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

function client({
  internalHost = INTERNAL as string | null,
  timeoutsDisabled = false,
  probe = vi.fn(async (): Promise<ProbeResult> => 'ok'),
  now = Date.now,
} = {}) {
  return new MeiliSearch(
    searchClientConfig({
      host: PUBLIC,
      internalHost: internalHost ?? undefined,
      apiKey: API_KEY,
      timeoutsDisabled: () => timeoutsDisabled,
      probe,
      now,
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

const enqueued = (taskUid: number) =>
  json({ taskUid, indexUid: 'models', status: 'enqueued' }, 202);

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

  // Meilisearch sends headers only once the query is done, so a slow read is a running read:
  // resending it ran it twice and pushed a 1.5 s read past the 2.5 s call timeout.
  it('a read that takes 1.5 s on the internal address is sent once and succeeds', async () => {
    serve(async (_url, init) => answerAfter(1_500, init, () => json({ hits: [{ id: 1 }] })));

    const res = await client().index('models').search('cat');

    expect(res).toEqual({ hits: [{ id: 1 }] });
    expect(calls.map((c) => c.url)).toEqual([`${INTERNAL}/indexes/models/search`]);
    expect(await count('internal', 'ok')).toBe(1);
  });

  it('while the probe fails, requests go straight to SEARCH_HOST', async () => {
    serve(async () => json({ hits: [] }));
    const probe = vi.fn(async (): Promise<ProbeResult> => 'timeout');
    const probeTimeouts = async () =>
      (await metrics.meiliClientInternalProbes.get()).values.find(
        (v) => v.labels.result === 'timeout'
      )?.value ?? 0;
    const timeoutsBefore = await probeTimeouts();

    const search = client({ probe });
    await search.index('models').search('cat');
    await search.index('models').search('dog');

    expect(calls.map((c) => c.url)).toEqual([
      `${PUBLIC}/indexes/models/search`,
      `${PUBLIC}/indexes/models/search`,
    ]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await count('public', 'ok')).toBe(2);
    expect(await probeTimeouts()).toBe(timeoutsBefore + 1);
  });

  it('a read refused by the internal address is resent unchanged, and the address marked down', async () => {
    serve(async (url) => {
      if (url.startsWith(INTERNAL)) throw refused();
      return json({ hits: [{ id: 3 }] });
    });
    const probe = vi.fn(async (): Promise<ProbeResult> => 'ok');
    const search = client({ probe });

    const res = await search.index('models').search('cat', { limit: 5 });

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

    await search.index('models').search('dog');
    expect(calls.map((c) => new URL(c.url).origin)).toEqual([INTERNAL, PUBLIC, PUBLIC]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('a GET keeps its query string on the resend', async () => {
    serve(async (url) => {
      if (url.startsWith(INTERNAL)) throw refused();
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

  it('a read reset mid-request is not resent', async () => {
    serve(async () => {
      throw reset();
    });

    await expect(client().index('models').search('cat')).rejects.toMatchObject({
      name: 'MeiliSearchCommunicationError',
    });
    expect(calls).toHaveLength(1);
    expect(await count('internal', 'error')).toBe(1);
  });

  it('a write answered after 1.5 s is neither cut off nor resent', async () => {
    serve(async (_url, init) => answerAfter(1_500, init, () => enqueued(1)));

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
      return enqueued(2);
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

  it('a call the caller aborted is counted canceled and not resent', async () => {
    // Answers at 300 ms whether or not the signal arrives, so a lost signal fails the assertion.
    serve(async (_url, init) => answerAfter(300, init, () => json({ hits: [] })));
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 50);

    const outcome = await client()
      .index('models')
      .search('cat', {}, { signal: caller.signal })
      .then(
        () => 'resolved',
        (e: { name?: string }) => e.name
      );

    expect(outcome).toBe('MeiliSearchCommunicationError');
    expect(calls).toHaveLength(1);
    const { values } = await meiliClientBackendCalls.get();
    expect(values.map((v) => v.labels)).toEqual([{ backend: 'internal', outcome: 'canceled' }]);
  });

  it('reuses a probe for 10 s, then re-probes in the background', async () => {
    serve(async () => json({ hits: [] }));
    let clock = 1_000_000;
    const results: ProbeResult[] = ['ok', 'error'];
    const probe = vi.fn(async () => results.shift() ?? 'error');
    const search = client({ probe, now: () => clock });
    const origins = () => calls.map((c) => new URL(c.url).origin);

    await search.index('models').search('a');
    clock += 9_999;
    await search.index('models').search('b');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(origins()).toEqual([INTERNAL, INTERNAL]);

    clock += 1;
    // This call does not wait for the re-probe, which then marks the address down.
    await search.index('models').search('c');
    expect(probe).toHaveBeenCalledTimes(2);
    await search.index('models').search('d');
    expect(origins()).toEqual([INTERNAL, INTERNAL, INTERNAL, PUBLIC]);
  });

  // A black-holed address fails its connect after the caller's deadline, so only the abort shows it.
  it('re-probes at once when a caller aborts an internal request', async () => {
    serve(async (url, init) =>
      url.startsWith(INTERNAL)
        ? answerAfter(300, init, () => json({ hits: [] }))
        : json({ hits: [] })
    );
    const results: ProbeResult[] = ['ok', 'timeout'];
    const probe = vi.fn(async () => results.shift() ?? 'timeout');
    const clock = 1_000_000;
    const search = client({ probe, now: () => clock });
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 50);

    await search
      .index('models')
      .search('cat', {}, { signal: caller.signal })
      .catch(() => undefined);
    expect(await count('internal', 'canceled')).toBe(1);
    expect(probe).toHaveBeenCalledTimes(2);

    await new Promise((resolve) => setTimeout(resolve, 0)); // let the re-probe settle
    await search.index('models').search('dog');
    expect(calls.map((c) => new URL(c.url).origin)).toEqual([INTERNAL, PUBLIC]);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('with the timeouts-off switch thrown, only SEARCH_HOST is used and nothing is probed', async () => {
    serve(async () => json({ hits: [{ id: 1 }] }));
    const probe = vi.fn(async (): Promise<ProbeResult> => 'ok');

    const res = await client({ timeoutsDisabled: true, probe }).index('models').search('cat');

    expect(res).toEqual({ hits: [{ id: 1 }] });
    expect(calls.map((c) => c.url)).toEqual([`${PUBLIC}/indexes/models/search`]);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('probeConnect', () => {
  it('is ok for a listening port and an error once nothing listens there', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const host = `http://127.0.0.1:${port}`;

    expect(await searchHttpClient.probeConnect(host)).toBe('ok');
    await new Promise((resolve) => server.close(resolve));
    allowConnection('127.0.0.1', port);
    expect(await searchHttpClient.probeConnect(host)).toBe('error');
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

describe('searchClient while the search keys are rotated (SEARCH_API_KEY_NEXT)', () => {
  const OLD = 'old-key';
  const NEW = 'new-key';
  const sentKeys = () =>
    calls.map((c) => new Headers(c.init.headers).get('Authorization')?.replace('Bearer ', ''));

  function rotatingClient(keys: SearchKeyPair, internalHost: string | undefined) {
    return new MeiliSearch(
      searchClientConfig({
        host: PUBLIC,
        internalHost,
        apiKey: keys.current,
        keys,
        timeoutsDisabled: () => false,
        probe: async () => 'ok',
      })
    );
  }

  /** The backend accepts only the `known` keys and answers any other with `refusal`. */
  const backendKnows = (known: string[], refusal = { status: 403, code: 'invalid_api_key' }) =>
    serve(async (_url, init) =>
      known.includes(new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? '')
        ? json({ hits: [] })
        : json({ message: 'refused', code: refusal.code, type: 'auth', link: '' }, refusal.status)
    );

  describe.each([
    ['with SEARCH_CLIENT_INTERNAL_HOST', INTERNAL],
    ['without SEARCH_CLIENT_INTERNAL_HOST', undefined],
  ])('%s', (_label, internalHost) => {
    it('a key the backend no longer knows is resent once with the other key, which then holds', async () => {
      const keys = new SearchKeyPair('test', OLD, NEW);
      const search = rotatingClient(keys, internalHost);
      backendKnows([NEW]);

      await expect(search.index('models').search('cat')).resolves.toEqual({ hits: [] });
      await search.index('models').search('cat');
      expect(sentKeys()).toEqual([OLD, NEW, NEW]);
      expect(keys.activeSlot).toBe('next');

      // A rollback to the old master: the pair goes back the same way.
      backendKnows([OLD]);
      calls.length = 0;
      await search.index('models').search('cat');
      expect(sentKeys()).toEqual([NEW, OLD]);
      expect(keys.activeSlot).toBe('current');
    });

    it.each([
      [500, 'internal'],
      [404, 'index_not_found'],
      [403, 'invalid_search_filter'],
      [401, 'missing_authorization_header'],
    ])('a %i %s is thrown as it came, not resent', async (status, code) => {
      const keys = new SearchKeyPair('test', OLD, NEW);
      backendKnows([], { status, code });
      await expect(
        rotatingClient(keys, internalHost).index('models').search('cat')
      ).rejects.toMatchObject({
        httpStatus: status,
        code,
      });
      expect(sentKeys()).toEqual([OLD]);
      expect(keys.activeSlot).toBe('current');
    });

    it.each([
      [
        'a 5xx',
        () => json({ message: 'internal', code: 'internal', type: 'internal', link: '' }, 500),
      ],
      ['no response', () => Promise.reject(refused())],
    ])('a resend answered with %s does not switch the pair', async (_label, answer) => {
      const keys = new SearchKeyPair('test', OLD, NEW);
      serve(async (_url, init) =>
        new Headers(init.headers).get('Authorization') === `Bearer ${NEW}`
          ? answer()
          : json({ message: 'refused', code: 'invalid_api_key', type: 'auth', link: '' }, 403)
      );
      await expect(
        rotatingClient(keys, internalHost).index('models').search('cat')
      ).rejects.toThrow();
      expect(sentKeys().slice(0, 2)).toEqual([OLD, NEW]);
      expect(keys.activeSlot).toBe('current');
    });

    it('a backend that refuses both keys leaves the pair on the current key', async () => {
      const keys = new SearchKeyPair('test', OLD, NEW);
      backendKnows([]);
      await expect(
        rotatingClient(keys, internalHost).index('models').search('cat')
      ).rejects.toBeInstanceOf(MeiliSearchApiError);
      expect(sentKeys()).toEqual([OLD, NEW]);
      expect(keys.activeSlot).toBe('current');
    });

    it('a first send the backend accepts re-arms the both-keys-refused log', async () => {
      const keys = new SearchKeyPair('test', OLD, NEW);
      const search = rotatingClient(keys, internalHost);
      const bothRefusedLogs = () =>
        vi
          .mocked(logToAxiom)
          .mock.calls.filter(
            ([entry]) =>
              (entry as { message?: string }).message === 'Search backend refused both keys'
          );
      vi.mocked(logToAxiom).mockClear();

      backendKnows([]);
      await expect(search.index('models').search('cat')).rejects.toThrow();
      await expect(search.index('models').search('cat')).rejects.toThrow();
      expect(bothRefusedLogs()).toHaveLength(1);

      // The backend takes the active key again: the request succeeds on its first send.
      backendKnows([OLD]);
      calls.length = 0;
      await search.index('models').search('cat');
      expect(sentKeys()).toEqual([OLD]);

      backendKnows([]);
      await expect(search.index('models').search('cat')).rejects.toThrow();
      expect(bothRefusedLogs()).toHaveLength(2);
    });
  });

  it('without a next key the config is the one-key config, and a refusal is not resent', async () => {
    const keys = new SearchKeyPair('test', OLD, undefined);
    expect(
      searchClientConfig({
        host: PUBLIC,
        internalHost: undefined,
        apiKey: OLD,
        keys,
        timeoutsDisabled: () => false,
      })
    ).toEqual({ host: PUBLIC, apiKey: OLD });

    backendKnows([]);
    await expect(
      rotatingClient(keys, INTERNAL).index('models').search('cat')
    ).rejects.toMatchObject({
      httpStatus: 403,
    });
    expect(sentKeys()).toEqual([OLD]);
  });
});
