import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { usePagesManifestFixture } from '~/server/utils/__tests__/pages-manifest.fixture';

// Drives the real `publicProcedure` chain, so the assertions cover the middleware wiring in
// `~/server/trpc`, not just the helper. The switch is read at module load, so each case
// re-imports under its own env. The OFF case must run first: it asserts the registry is still
// empty.

const NAME = 'civitai_app_trpc_caller_seconds_total';
const CALLS = 'civitai_app_trpc_caller_calls_total';

function ctxFor(
  user: Record<string, unknown> | null,
  headers: Record<string, string>,
  extra: Record<string, unknown> = {}
) {
  return {
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { canViewNsfw: true },
    track: {},
    ip: '127.0.0.1',
    cache: {},
    req: { headers },
    res: undefined,
    ...extra,
  } as never;
}

const sleep = () => new Promise((resolve) => setTimeout(resolve, 5));

async function loadCaller(flag: 'true' | 'false') {
  vi.stubEnv('TRPC_CALLER_METRICS', flag);
  vi.resetModules();
  const { createCallerFactory, publicProcedure, router } = await import('~/server/trpc');
  const appRouter = router({
    probe: router({
      // A measurable duration, so the seconds assertion cannot pass on a zero.
      ping: publicProcedure.query(async () => {
        await sleep();
        return 'pong';
      }),
      // Distinct paths, so each case below reads only its own row.
      fail: publicProcedure.query(async () => {
        await sleep();
        throw new Error('boom');
      }),
      internal: publicProcedure.query(async () => {
        await sleep();
        return 'pong';
      }),
      keyed: publicProcedure.query(async () => {
        await sleep();
        return 'pong';
      }),
      // Only the SSR prefetch counter case calls this one.
      ssr: publicProcedure.query(async () => 'pong'),
      // Only the calls counter case calls these two, so the seconds cases keep their own rows.
      counted: publicProcedure.query(async () => 'pong'),
      countedFail: publicProcedure.query(async () => {
        throw new Error('boom');
      }),
      // A non-feed procedure, called with a request that would otherwise carry a shape.
      shaped: publicProcedure.query(async () => 'pong'),
    }),
    // A feed procedure, by its real path: only the request-shape case calls it.
    model: router({ getAll: publicProcedure.query(async () => 'pong') }),
  });
  return createCallerFactory(appRouter);
}

async function secondsFor(path: string) {
  return Object.fromEntries(
    (await rows())
      .filter((r) => (r.labels as { path: string }).path === path)
      .map((r) => [(r.labels as { caller: string }).caller, r.value])
  );
}

async function rows(name = NAME) {
  const metric = instrumentationRegistry.getSingleMetric(name) as
    | client.Counter<string>
    | undefined;
  return metric ? ((await metric.get()).values as { value: number; labels: object }[]) : [];
}

beforeEach(() => {
  usePagesManifestFixture();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('publicProcedure records caller-class seconds only when TRPC_CALLER_METRICS is on', () => {
  it('OFF: a procedure call registers and records nothing', async () => {
    // Precondition: nothing in this worker registered it first, so absence below means something.
    expect(instrumentationRegistry.getSingleMetric(NAME)).toBeUndefined();

    const createCaller = await loadCaller('false');
    await createCaller(ctxFor({ id: 1 }, { 'user-agent': 'Mozilla/5.0' })).probe.ping();
    await createCaller(ctxFor(null, { 'user-agent': 'curl/8.4.0' })).probe.ping();

    expect(instrumentationRegistry.getSingleMetric(NAME)).toBeUndefined();
    expect(instrumentationRegistry.getSingleMetric(CALLS)).toBeUndefined();
    expect(await instrumentationRegistry.metrics()).not.toContain('trpc_caller_seconds');
    expect(await instrumentationRegistry.metrics()).not.toContain('trpc_caller_calls');
  });

  it('ON: each call adds its duration under its procedure path and caller class', async () => {
    const createCaller = await loadCaller('true');
    await createCaller(ctxFor({ id: 1 }, { 'user-agent': 'Mozilla/5.0' })).probe.ping();
    await createCaller(ctxFor(null, { 'user-agent': 'curl/8.4.0' })).probe.ping();
    await createCaller(ctxFor(null, { 'user-agent': 'curl/8.4.0' })).probe.ping();

    const out = (await rows()).filter((r) => (r.labels as { path: string }).path === 'probe.ping');
    expect(out.map((r) => r.labels)).toEqual(
      expect.arrayContaining([
        { path: 'probe.ping', caller: 'session', method: '-', batch: '-', credential: '-' },
        { path: 'probe.ping', caller: 'anon_tool_ua', method: '-', batch: '-', credential: '-' },
      ])
    );
    expect(out).toHaveLength(2);
    const byCaller = Object.fromEntries(
      out.map((r) => [(r.labels as { caller: string }).caller, r.value])
    );
    // Each call sleeps >= 5 ms; a timer can fire a little early, so allow 4 ms per call.
    expect(byCaller.session).toBeGreaterThanOrEqual(0.004);
    expect(byCaller.anon_tool_ua).toBeGreaterThanOrEqual(0.008);
    expect(await instrumentationRegistry.metrics()).toContain(`# TYPE ${NAME} counter`);
  });

  it('ON: the calls counter counts each call exactly once, by path and caller class', async () => {
    const createCaller = await loadCaller('true');
    await createCaller(ctxFor({ id: 1 }, { 'user-agent': 'Mozilla/5.0' })).probe.counted();
    await createCaller(ctxFor(null, { 'user-agent': 'Mozilla/5.0' })).probe.counted();
    await createCaller(ctxFor(null, { 'user-agent': 'Mozilla/5.0' })).probe.counted();
    await createCaller(
      ctxFor(null, { 'user-agent': 'Mozilla/5.0' }, { apiKeyId: 7 })
    ).probe.counted();
    await expect(
      createCaller(ctxFor({ id: 2 }, { 'user-agent': 'Mozilla/5.0' })).probe.countedFail()
    ).rejects.toThrow('boom');

    const calls = Object.fromEntries(
      (await rows(CALLS)).map((r) => {
        const l = r.labels as { path: string; caller: string };
        return [`${l.path} ${l.caller}`, r.value];
      })
    );
    expect(calls['probe.counted session']).toBe(1);
    expect(calls['probe.counted anon_browser']).toBe(2);
    expect(calls['probe.counted api_key']).toBe(1);
    expect(calls['probe.countedFail session']).toBe(1);
    expect(await instrumentationRegistry.metrics()).toContain(`# TYPE ${CALLS} counter`);
  });

  it('ON: a procedure that throws still adds its duration for its caller', async () => {
    // tRPC turns a resolver throw into a resolved `{ ok: false }` result, so this pins that a
    // failed call is recorded on the settle path, not skipped as a non-success.
    const createCaller = await loadCaller('true');
    await expect(
      createCaller(ctxFor(null, { 'user-agent': 'curl/8.4.0' })).probe.fail()
    ).rejects.toThrow('boom');

    const byCaller = await secondsFor('probe.fail');
    expect(Object.keys(byCaller)).toEqual(['anon_tool_ua']);
    expect(byCaller.anon_tool_ua).toBeGreaterThanOrEqual(0.004);
  });

  it('ON: a context with cache: null counts as internal, whoever the viewer is', async () => {
    const createCaller = await loadCaller('true');
    await createCaller(
      ctxFor({ id: 1 }, { 'user-agent': 'Mozilla/5.0' }, { cache: null })
    ).probe.internal();

    const byCaller = await secondsFor('probe.internal');
    expect(Object.keys(byCaller)).toEqual(['internal']);
    expect(byCaller.internal).toBeGreaterThanOrEqual(0.004);
  });

  it('ON: a context with an API key id counts as api_key', async () => {
    const createCaller = await loadCaller('true');
    await createCaller(
      ctxFor(null, { 'user-agent': 'Mozilla/5.0' }, { apiKeyId: 42 })
    ).probe.keyed();

    const byCaller = await secondsFor('probe.keyed');
    expect(Object.keys(byCaller)).toEqual(['api_key']);
    expect(byCaller.api_key).toBeGreaterThanOrEqual(0.004);
  });
});

describe('publicProcedure labels feed-procedure calls by request shape', () => {
  it('ON: model.getAll carries method, batch and credential; other paths and internal calls carry -', async () => {
    const createCaller = await loadCaller('true');
    const req = (method: string, url: string, headers: Record<string, string>) => ({
      req: { method, url, headers: { 'user-agent': 'Mozilla/5.0', ...headers } },
    });
    // POST, batch=1, session cookie, signed in.
    await createCaller(
      ctxFor(
        { id: 1 },
        {},
        req('POST', '/api/trpc/model.getAll?batch=1', { cookie: '__Secure-civ-token=v' })
      )
    ).model.getAll();
    // GET, unbatched, ?token= query credential, resolved to an API key.
    await createCaller(
      ctxFor(null, {}, { apiKeyId: 7, ...req('GET', '/api/trpc/model.getAll?token=k', {}) })
    ).model.getAll();
    // GET, unbatched, Authorization header, resolved to an API key.
    await createCaller(
      ctxFor(
        null,
        {},
        { apiKeyId: 7, ...req('GET', '/api/trpc/model.getAll', { authorization: 'Bearer k' }) }
      )
    ).model.getAll();
    // GET, unbatched, no credential.
    await createCaller(ctxFor(null, {}, req('GET', '/api/trpc/model.getAll', {}))).model.getAll();
    // A server-side helper call to the same procedure: internal, so no shape.
    await createCaller(
      ctxFor({ id: 1 }, {}, { cache: null, ...req('GET', '/models?batch=1', {}) })
    ).model.getAll();
    // A non-feed procedure with a shaped request: no shape.
    await createCaller(
      ctxFor(
        { id: 1 },
        {},
        req('POST', '/api/trpc/probe.shaped?batch=1', { cookie: '__Secure-civ-token=v' })
      )
    ).probe.shaped();

    const calls = Object.fromEntries(
      (await rows(CALLS))
        .filter((r) =>
          ['model.getAll', 'probe.shaped'].includes((r.labels as { path: string }).path)
        )
        .map((r) => {
          const l = r.labels as Record<string, string>;
          return [`${l.path} ${l.caller} ${l.method} ${l.batch} ${l.credential}`, r.value];
        })
    );
    expect(calls).toEqual({
      'model.getAll session POST 1 session_cookie': 1,
      'model.getAll api_key GET 0 query_token': 1,
      'model.getAll api_key GET 0 authorization': 1,
      'model.getAll anon_browser GET 0 none': 1,
      'model.getAll internal - - -': 1,
      'probe.shaped session - - -': 1,
    });
  });
});

describe('publicProcedure records server-side (cache: null) calls on the SSR prefetch counter', () => {
  const SSR = 'civitai_app_ssr_prefetch_calls_total';

  it('counts a cache: null call by viewer and request, and never an HTTP (cache object) call', async () => {
    // Independent of TRPC_CALLER_METRICS: the SSR pool does not set it.
    const createCaller = await loadCaller('false');
    await createCaller(
      ctxFor(
        null,
        { 'user-agent': 'Mozilla/5.0' },
        {
          cache: null,
          req: { url: '/posts/1/slug', headers: { 'user-agent': 'Mozilla/5.0' } },
        }
      )
    ).probe.ssr();
    await createCaller(
      ctxFor(
        { id: 1 },
        { 'user-agent': 'Mozilla/5.0' },
        {
          cache: null,
          req: { url: '/_next/data/b/posts/1.json', headers: {} },
        }
      )
    ).probe.ssr();
    // An HTTP tRPC call: its context always has a cache object.
    await createCaller(ctxFor(null, { 'user-agent': 'Mozilla/5.0' })).probe.ssr();

    const byKey = Object.fromEntries(
      (await rows(SSR))
        .filter((r) => (r.labels as { path: string }).path === 'probe.ssr')
        .map((r) => {
          const l = r.labels as { viewer: string; request: string; bot_class: string };
          return [`${l.viewer} ${l.request} ${l.bot_class}`, r.value];
        })
    );
    expect(byKey).toEqual({ 'anon document none': 1, 'session next_data none': 1 });
  });
});
