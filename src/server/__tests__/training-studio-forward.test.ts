import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';

/** The embed's forward to the Studio server: which requests leave this app, to where, carrying what,
 *  and what comes back to the browser. The outbound request is caught at `fetch`. */

const access = vi.hoisted(() => ({
  allow: vi.fn(async (..._args: unknown[]) => true),
  userId: 7,
  quantStudioFor: new Set<string>(),
}));
vi.mock('~/server/utils/training-studio-access', () => ({
  allowTrainingStudio: (...args: unknown[]) => access.allow(...args),
}));
vi.mock('~/env/client', () => ({
  env: { NEXT_PUBLIC_TRAINING_STUDIO_URL: 'https://studio.example' },
}));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof EndpointHelpers>()),
  AuthedEndpoint:
    (handler: (req: unknown, res: unknown, user: unknown) => unknown) =>
    (req: unknown, res: unknown) =>
      handler(req, res, { id: access.userId }),
}));
// Flipt is a network service: only Quant Studio's per-user evaluation is answered here.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (flag: string, entityId: string) =>
    flag === 'quantStudio' ? access.quantStudioFor.has(entityId) : undefined,
}));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import quantHandler from '~/pages/api/quant-studio/studio/[...path]';
import handler, { config } from '~/pages/api/training-studio/studio/[route]';
import { studioOrigin } from '~/server/services/training-studio-forward.service';

const SESSION = '__Secure-civ-token=jwt.a.b';
const COOKIES = `${SESSION}; other=secret; __Secure-civitai-token=legacy`;

function call({
  route,
  method = 'POST',
  query = {},
  body = { runs: [] },
  headers = {},
  quant = false,
}: {
  route: unknown;
  method?: string;
  query?: Record<string, string | string[]>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Quant Studio's forward, whose catch-all takes the route as `path` segments. */
  quant?: boolean;
}) {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, unknown>,
    setHeader(name: string, value: unknown) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  const req = {
    method,
    query: quant ? { ...query, path: route } : { ...query, route },
    body,
    headers: {
      cookie: COOKIES,
      'content-type': 'application/json',
      authorization: 'Bearer user-key',
      'x-forwarded-host': 'evil.example',
      ...headers,
    },
  };
  return Promise.resolve(
    ((quant ? quantHandler : handler) as unknown as (q: unknown, s: unknown) => unknown)(req, res)
  ).then(() => res);
}

const fetchMock = vi.fn();
beforeEach(() => {
  access.allow.mockReset().mockResolvedValue(true);
  access.userId = 7;
  access.quantStudioFor = new Set(['7']);
  loggingMock.logToAxiom.mockClear();
  fetchMock.mockReset().mockResolvedValue(Response.json({ workflowIds: ['wf-1'] }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const outbound = () =>
  fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];

describe('/api/training-studio/studio/[route]', () => {
  it("sends a submit to the Studio's fixed origin with the session cookie and nothing else", async () => {
    const res = await call({ route: 'train', body: { runs: [{ trigger: 'x' }] } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ workflowIds: ['wf-1'] });
    const [url, init] = outbound();
    expect(url).toBe('https://studio.example/api/train');
    expect(init.method).toBe('POST');
    // Followed, a Studio redirect to sign-in would come back as that page instead of a 401.
    expect(init.redirect).toBe('manual');
    expect(JSON.parse(String(init.body))).toEqual({ runs: [{ trigger: 'x' }] });
    expect(init.headers.cookie).toBe(SESSION);
    expect(Object.keys(init.headers).map((h) => h.toLowerCase())).not.toEqual(
      expect.arrayContaining(['authorization'])
    );
    expect(JSON.stringify(init.headers)).not.toContain('evil.example');
  });

  it("answers with the Studio's refusal, so the embed can show the mature confirm", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { message: 'confirm', matureCount: 2 },
        { status: 409, headers: { 'set-cookie': 'studio=1' } }
      )
    );
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ message: 'confirm', matureCount: 2 });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  // The Studio's own log of a refusal is not shipped anywhere readable; this row is.
  it("logs the Studio's refusal with the user and the reason", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ message: 'still processing', code: 'filesProcessing' }, { status: 400 })
    );
    await call({ route: 'train' });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'training-studio-forward-refused',
        userId: 7,
        route: 'train',
        status: 400,
        message: 'still processing',
        code: 'filesProcessing',
      })
    );
  });

  it('does not log a submit that started, or a session the Studio did not accept', async () => {
    await call({ route: 'train' });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await call({ route: 'train' });
    expect(loggingMock.logToAxiom).not.toHaveBeenCalled();
  });

  it("prices a continuation with the caller's query, minus the route", async () => {
    await call({
      route: 'continue-training',
      method: 'GET',
      body: undefined,
      query: { id: 'wf', fromEpoch: '1', addEpochs: '2', currencies: ['green', 'yellow'] },
    });
    const [url, init] = outbound();
    expect(url).toBe(
      'https://studio.example/api/continue-training?id=wf&fromEpoch=1&addEpochs=2&currencies=green&currencies=yellow'
    );
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  });

  it.each([
    ['edit-image', {}, { prompt: 'p' }, 'https://studio.example/api/edit-image'],
    [
      'suggest-instruction',
      {},
      { beforeUrl: 'a' },
      'https://studio.example/api/suggest-instruction',
    ],
    [
      'epoch-archive',
      { id: 'wf', kind: 'weights' },
      {},
      'https://studio.example/api/epoch-archive?id=wf&kind=weights',
    ],
  ])('forwards a %s submit, with its query', async (route, query, body, url) => {
    const res = await call({ route, query, body });
    expect(res.statusCode).toBe(200);
    const [sent, init] = outbound();
    expect(sent).toBe(url);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  // Their quotes and polls stay browser calls; only the submit is forwarded.
  it.each(['edit-image', 'suggest-instruction', 'epoch-archive'])(
    'sends nothing for a GET to %s',
    async (route) => {
      const res = await call({ route, method: 'GET' });
      expect(res.statusCode).toBe(405);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a Studio route outside the list', 'rename'],
    ['a path', 'train/../rename'],
    ['an encoded path', 'train%2F..%2Frename'],
    ['an inherited key', '__proto__'],
    ['an inherited key', 'constructor'],
    ['several segments', ['train', 'x']],
  ])('sends nothing for %s (%j)', async (_label, route) => {
    const res = await call({ route });
    expect(res.statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a method the route does not take', { route: 'train', method: 'GET' }, 405],
    ['a body that is not JSON', { route: 'train', headers: { 'content-type': 'text/plain' } }, 415],
    ['a caller with no session cookie', { route: 'train', headers: { cookie: 'other=1' } }, 401],
  ] as const)('sends nothing for %s', async (_label, input, status) => {
    const res = await call(input);
    expect(res.statusCode).toBe(status);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing for a user the embed's own gates refuse", async () => {
    access.allow.mockImplementationOnce(async (...args: unknown[]) => {
      (args[1] as { status: (n: number) => { json: (b: unknown) => void } })
        .status(403)
        .json({ error: 'no' });
      return false;
    });
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the Studio's closed-beta page as a run that never started", 403, 403, /didn't start/],
    ['a 2xx page as an unconfirmed submit', 200, 502, /check your runs/],
    ['any other page as an unconfirmed submit', 503, 502, /check your runs/],
  ])('answers %s', async (_label, upstream, status, message) => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>page</html>', {
        status: upstream,
        headers: { 'content-type': 'text/html' },
      })
    );
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual({ message: expect.stringMatching(message) });
  });

  it('answers a 2xx whose body breaks off mid-read as an unconfirmed submit', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"workflowIds":['));
        controller.error(new Error('connection reset'));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ message: expect.stringMatching(/check your runs/) });
  });

  // A 502 at Start otherwise leaves no trace: the Studio's log is not shipped anywhere readable.
  it.each([
    [
      "the Studio's own failure, with its reason",
      () =>
        fetchMock.mockResolvedValueOnce(
          Response.json({ message: 'Could not start training: bad model.' }, { status: 502 })
        ),
      // Its own 502 carries no upstreamStatus: that marks an answer this app wrote.
      { message: 'Could not start training: bad model.', payload: undefined },
    ],
    [
      'a page the Studio answered with, with its status',
      () =>
        fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 503 })),
      { payload: { upstreamStatus: 503 } },
    ],
    [
      'a Studio that never answered',
      () => fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')),
      { payload: { upstreamStatus: null } },
    ],
  ])('logs %s as a failed forward', async (_label, arrange, logged) => {
    arrange();
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'training-studio-forward-failed',
        type: 'error',
        userId: 7,
        route: 'train',
        status: res.statusCode,
        ...logged,
      })
    );
  });

  it("sends the session cookie's bytes as the browser sent them", async () => {
    const raw = '__Host-civ-token=a%2fb.c';
    await call({ route: 'train', headers: { cookie: `x=1; ${raw}` } });
    expect(outbound()[1].headers.cookie).toBe(raw);
  });

  it('never sends the session to a local Studio outside development', () => {
    expect(() => studioOrigin('http://localhost:5174')).toThrow();
    expect(() => studioOrigin('http://studio.example')).toThrow();
    expect(studioOrigin('https://studio.example/x')).toBe('https://studio.example');
  });

  it('answers a Studio that cannot be reached, or times out, as unconfirmed', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'));
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ message: expect.stringMatching(/check your runs/) });
  });

  it('reads a Studio redirect as a session it did not accept', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://hub.example/login' } })
    );
    const res = await call({ route: 'train' });
    expect(res.statusCode).toBe(401);
  });
});

describe('/api/training-studio/studio/[route] body limit', () => {
  // Each limit in the one spelling its own parser reads: Next's `bytes` takes "16mb" (and reads "16m"
  // as 16 bytes); adapter-node takes "16M" (and refuses "16MB" at startup).
  const forward = /^(\d+)mb$/.exec(config.api.bodyParser.sizeLimit);
  const dockerfile = readFileSync(
    resolve(process.cwd(), 'apps/training-studio/Dockerfile'),
    'utf8'
  );
  const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM .* AS runtime$/m));
  const studio = /^ENV BODY_SIZE_LIMIT=(\d+)M$/m.exec(runtimeStage);
  // The Studio's own caps on a Start, read from its source: its modules do not load here.
  const studioConst = (file: string, name: string) =>
    Number(
      new RegExp(`export const ${name} = ([0-9]+);`).exec(
        readFileSync(resolve(process.cwd(), 'apps/training-studio/src/lib', file), 'utf8')
      )?.[1]
    );
  const MAX_RUNS = studioConst('submit-limits.ts', 'MAX_RUNS');
  const MAX_DATASET_BLOBS = studioConst('orchestrator-core.ts', 'MAX_DATASET_BLOBS');

  it("matches the Studio server's own limit, set in the image it runs", () => {
    expect(forward).not.toBeNull();
    expect(dockerfile.search(/^FROM .* AS runtime$/m)).toBeGreaterThan(0);
    expect(studio).not.toBeNull();
    expect(Number(studio![1])).toBe(Number(forward![1]));
  });

  // 16 MB is chosen to hold a maximal Start at realistic captions; longer ones get the "too large" answer.
  it('the 16 MB limit holds the largest Start the Studio accepts, at 1,000-character captions', () => {
    const item = {
      air: `urn:air:other:other:orchestrator:blob@${'A'.repeat(26)}.jpeg`,
      caption: 'c'.repeat(1000),
    };
    const run = {
      items: Array.from({ length: MAX_DATASET_BLOBS }, () => item),
      prompts: ['p'.repeat(500)],
    };
    const body = JSON.stringify({ runs: Array.from({ length: MAX_RUNS }, () => run) });
    // Read from source: a missed read would size an empty body and pass.
    expect(MAX_RUNS).toBeGreaterThan(0);
    expect(MAX_DATASET_BLOBS).toBeGreaterThan(0);
    expect(Buffer.byteLength(body)).toBeLessThan(Number(forward![1]) * 1024 * 1024);
  });
});

describe('/api/quant-studio/studio/[...path]', () => {
  const QUANT_ORIGIN = 'https://quant.civitai.com';
  const quant = (path: string[], opts: Omit<Parameters<typeof call>[0], 'route' | 'quant'> = {}) =>
    call({ ...opts, route: path, quant: true });

  it.each([
    ['GET', ['source'], { modelVersionId: '12' }, '/api/source?modelVersionId=12'],
    [
      'GET',
      ['quote'],
      { modelVersionId: '12', format: 'fp8' },
      '/api/quote?modelVersionId=12&format=fp8',
    ],
    ['GET', ['quants'], {}, '/api/quants'],
    ['POST', ['quants'], {}, '/api/quants'],
    ['GET', ['quants', 'wf-1'], {}, '/api/quants/wf-1'],
    ['POST', ['quants', 'wf-1', 'download'], {}, '/api/quants/wf-1/download'],
    ['POST', ['quants', 'wf-1', 'share'], {}, '/api/quants/wf-1/share'],
  ] as const)(
    'forwards %s %j to the same route on Quant Studio',
    async (method, path, query, url) => {
      const res = await quant([...path], { method, query: { ...query } });

      expect(res.statusCode).toBe(200);
      expect(outbound()[0]).toBe(`${QUANT_ORIGIN}${url}`);
      expect(outbound()[1].method).toBe(method);
      expect(outbound()[1].headers.cookie).toBe(SESSION);
    }
  );

  it.each([
    [['train']],
    [['quants', 'wf-1', 'delete']],
    [['quants', '..', 'admin']],
    [['quants', 'wf/1']],
    [['source', 'x']],
    [[]],
  ])('answers 404 for %j, a route it does not forward', async (path) => {
    expect((await quant(path, { method: 'GET' })).statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', ['source']],
    ['GET', ['quants', 'wf-1', 'share']],
    ['POST', ['quants', 'wf-1']],
  ] as const)('answers 405 to %s %j', async (method, path) => {
    expect((await quant([...path], { method })).statusCode).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 415 to a POST that is not JSON', async () => {
    const res = await quant(['quants'], { headers: { 'content-type': 'text/plain' } });
    expect(res.statusCode).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 403 to a user Quant Studio is off for', async () => {
    // Flag answers are cached per user, so this is a user no other case has asked about.
    access.userId = 8;
    const res = await quant(['quants'], { method: 'GET' });
    expect(res.statusCode).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('the quant list of a user with none', () => {
    beforeEach(() => void installFakeCacheRedis());
    const answer = (body: unknown) => fetchMock.mockResolvedValueOnce(Response.json(body));
    const list = () => quant(['quants'], { method: 'GET' });

    it('is asked of Quant Studio once, then answered here', async () => {
      answer([]);
      await list();
      const res = await list();
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('is asked again as soon as they start a quant', async () => {
      answer([]);
      await list();
      answer({ workflowId: 'wf-1' });
      await quant(['quants'], { method: 'POST' });
      answer([{ workflowId: 'wf-1' }]);
      expect((await list()).body).toEqual([{ workflowId: 'wf-1' }]);
    });

    it('is not remembered from a list with quants', async () => {
      answer([{ workflowId: 'wf-1' }]);
      await list();
      answer([{ workflowId: 'wf-1' }]);
      expect((await list()).body).toEqual([{ workflowId: 'wf-1' }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    describe('while Quant Studio is failing', () => {
      beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
      afterEach(() => void vi.useRealTimers());
      const fail = () => fetchMock.mockRejectedValueOnce(new Error('timed out'));

      it('is asked once, then refused here for a minute, then asked again', async () => {
        fail();
        expect((await list()).statusCode).toBe(502);
        const refused = await list();
        expect(refused.statusCode).toBe(503);
        expect(refused.body).not.toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 61_000);
        answer([{ workflowId: 'wf-1' }]);
        expect((await list()).body).toEqual([{ workflowId: 'wf-1' }]);
      });

      it('lets a submit through, and lists its quant', async () => {
        fail();
        await list();
        answer({ workflowId: 'wf-1' });
        expect((await quant(['quants'], { method: 'POST' })).statusCode).toBe(200);
        answer([{ workflowId: 'wf-1' }]);
        expect((await list()).body).toEqual([{ workflowId: 'wf-1' }]);
      });

      it('gives up on the list after 5 seconds, and on nothing else', async () => {
        const deadline = vi.spyOn(AbortSignal, 'timeout');
        const used = async (run: () => Promise<unknown>) => {
          deadline.mockClear();
          answer([{ workflowId: 'wf-1' }]);
          await run();
          return deadline.mock.calls.map(([ms]) => ms);
        };
        expect(await used(list)).toEqual([5_000]);
        expect(await used(() => quant(['quote'], { method: 'GET' }))).toEqual([120_000]);
        expect(await used(() => quant(['quants'], { method: 'POST' }))).toEqual([120_000]);
        deadline.mockRestore();
      });
    });

    it('does not hide a quant started while an empty list was being read', async () => {
      fetchMock.mockImplementationOnce(async () => {
        answer({ workflowId: 'wf-1' });
        await quant(['quants'], { method: 'POST' });
        return Response.json([]);
      });
      await list();
      answer([{ workflowId: 'wf-1' }]);
      expect((await list()).body).toEqual([{ workflowId: 'wf-1' }]);
    });
  });
});
