/**
 * `civitai_app_feed_go_forward_total`'s `status` label, end to end: the process forwarder
 * (`serveFeedGoForwardRest` / `callFeedGoForwardTrpc`, FEED_GO_PUBLIC_URL read from the env) sends to a
 * loopback Go stand-in through the real `node:http` send, and the counter's series are read back from
 * the instrumentation registry, so the lazily loaded metrics module is part of what is checked.
 *
 * The label is what the client received from the Go service, from a fixed set (`other` for a code
 * outside it), or `none` when the client's answer is the app's own 503. Counts are read as deltas: the
 * worker shares modules across files (`isolate: false`), so the counter may already hold series.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import superjson from 'superjson';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  callFeedGoForwardTrpc,
  resetFeedGoForwarderForTests,
  serveFeedGoForwardRest,
} from '~/server/trpc/feed-go-forwarder';
import type { FeedGoForwardRestRoute, ForwardRestResponse } from '~/server/trpc/feed-go-forwarder';

const METRIC = 'civitai_app_feed_go_forward_total';

type Labels = Record<string, string>;
type Row = { value: number; labels: Record<string, string | number> };

async function rows(): Promise<Row[]> {
  // Loaded the way the forwarder loads it, so the counter is registered before it is read.
  await import('~/server/prom/feed-go-forwarder.metrics');
  const metric = instrumentationRegistry.getSingleMetric(METRIC) as
    | client.Counter<string>
    | undefined;
  return metric ? ((await metric.get()).values as Row[]) : [];
}

/** The sum of every series whose labels include `match`. */
async function count(match: Labels): Promise<number> {
  return (await rows())
    .filter((r) => Object.entries(match).every(([k, v]) => String(r.labels[k]) === v))
    .reduce((n, r) => n + r.value, 0);
}

/** The Go stand-in: every answer carries x-feed-go-served unless the path says otherwise. */
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const status = Number(url.searchParams.get('status') ?? 200);
  if (url.pathname.startsWith('/api/trpc/')) {
    res.setHeader('x-feed-go-served', 'go');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/trpc/image.getInfinite') {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          error: superjson.serialize({
            message: 'No image',
            code: -32004,
            data: { code: 'NOT_FOUND', httpStatus: 404, path: 'image.getInfinite' },
          }),
        })
      );
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ result: { data: superjson.serialize({ items: [] }) } }));
    return;
  }
  if (url.pathname === '/not-the-route') {
    res.statusCode = 404;
    res.end('404 page not found');
    return;
  }
  res.setHeader('x-feed-go-served', 'go');
  const reason = url.searchParams.get('reason');
  if (reason) res.setHeader('x-feed-go-handback-reason', reason);
  res.statusCode = status;
  res.end('{}');
});

let base = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetFeedGoForwarderForTests();
});

function useGo(url: string | undefined = base) {
  vi.stubEnv('FEED_GO_PUBLIC_URL', url ?? '');
  resetFeedGoForwarderForTests();
}

function response(): ForwardRestResponse & { out: { status?: number } } {
  const out: { status?: number } = {};
  return {
    out,
    statusCode: 0,
    setHeader: () => undefined,
    getHeader: () => undefined,
    end() {
      out.status = this.statusCode;
    },
  };
}

/**
 * Forward one REST request and return the counter's change for `labels` (route included), waiting
 * until the call is counted at all (route + outcome), so a missing label reads as a wrong value, not
 * as a race with the lazy metrics import.
 */
async function restDelta(
  path: string,
  labels: Labels
): Promise<{ delta: number; status?: number }> {
  const route = labels.route;
  const anyOf = { route, outcome: labels.outcome };
  const [before, beforeAny] = [await count(labels), await count(anyOf)];
  const res = response();
  await serveFeedGoForwardRest({
    route: route as FeedGoForwardRestRoute,
    req: { method: 'GET', url: path, headers: { host: 'civitai.example' }, query: {} },
    res,
  });
  await vi.waitFor(async () => expect(await count(anyOf)).toBe(beforeAny + 1));
  return { delta: (await count(labels)) - before, status: res.out.status };
}

describe('civitai_app_feed_go_forward_total status label', () => {
  it('records a forwarded Go 404 as status 404 (go_status), as the client received it', async () => {
    useGo();
    const got = await restDelta('/api/v1/models/42?status=404', {
      route: 'v1-models-id',
      outcome: 'go_status',
      reason: 'none',
      status: '404',
    });
    expect(got).toEqual({ delta: 1, status: 404 });
  });

  it('records a forwarded Go 451 as status 451, not folded into 404 or a class', async () => {
    useGo();
    const want = { route: 'v1-images', outcome: 'go_status', reason: 'none' };
    const before404 = await count({ ...want, status: '404' });
    const got = await restDelta('/api/v1/images?status=451', { ...want, status: '451' });
    expect(got).toEqual({ delta: 1, status: 451 });
    expect(await count({ ...want, status: '404' })).toBe(before404);
  });

  it('control: a Go 200 records served with status 200', async () => {
    useGo();
    const got = await restDelta('/api/v1/models?status=200', {
      route: 'v1-models',
      outcome: 'served',
      reason: 'none',
      status: '200',
    });
    expect(got).toEqual({ delta: 1, status: 200 });
  });

  it('records a code outside the fixed set as other, never the raw code', async () => {
    useGo();
    const got = await restDelta('/api/v1/images?status=418', {
      route: 'v1-images',
      outcome: 'go_status',
      reason: 'none',
      status: 'other',
    });
    expect(got).toEqual({ delta: 1, status: 418 });
    expect((await rows()).some((r) => String(r.labels.status) === '418')).toBe(false);
  });

  it("records a hand-back with the Go service's 503 and its reason", async () => {
    useGo();
    const got = await restDelta('/api/v1/images?status=503&reason=v1-image-id', {
      route: 'v1-images',
      outcome: 'handed_back',
      reason: 'v1-image-id',
      status: '503',
    });
    expect(got).toEqual({ delta: 1, status: 503 });
  });

  it("records none when the client's 503 is the app's own (an answer that is not the route's)", async () => {
    useGo();
    const got = await restDelta('/not-the-route', {
      route: 'site-search',
      outcome: 'rejected',
      reason: 'none',
      status: 'none',
    });
    expect(got).toEqual({ delta: 1, status: 503 });
  });

  it('records none when nothing is sent (FEED_GO_PUBLIC_URL unset)', async () => {
    useGo('');
    const got = await restDelta('/api/v1/images', {
      route: 'v1-images',
      outcome: 'off',
      reason: 'none',
      status: 'none',
    });
    expect(got).toEqual({ delta: 1, status: 503 });
  });

  it("records a tRPC call's Go status: NOT_FOUND as 404, a result as 200", async () => {
    useGo();
    const notFound = {
      route: 'image.getInfinite',
      outcome: 'go_status',
      reason: 'none',
      status: '404',
    };
    const served = { route: 'model.getAll', outcome: 'served', reason: 'none', status: '200' };
    const anyNotFound = { route: 'image.getInfinite', outcome: 'go_status' };
    const anyServed = { route: 'model.getAll', outcome: 'served' };
    const before = await Promise.all([notFound, served, anyNotFound, anyServed].map(count));
    const req = { headers: { host: 'civitai.example' }, query: {} };
    await expect(
      callFeedGoForwardTrpc({ procedure: 'image.getInfinite', input: {}, req })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      callFeedGoForwardTrpc({ procedure: 'model.getAll', input: {}, req })
    ).resolves.toEqual({ items: [] });
    // Both calls counted at all (route + outcome) before the status is read.
    await vi.waitFor(async () =>
      expect([
        (await count(anyNotFound)) - before[2],
        (await count(anyServed)) - before[3],
      ]).toEqual([1, 1])
    );
    expect([(await count(notFound)) - before[0], (await count(served)) - before[1]]).toEqual([
      1, 1,
    ]);
  });

  it('seeds one zero series per route for served/200, go_status/404 and /451, and none for the 503 outcomes', async () => {
    const present = new Set(
      (await rows()).map((r) =>
        ['route', 'outcome', 'reason', 'status'].map((k) => String(r.labels[k])).join('|')
      )
    );
    const want: string[] = [];
    for (const route of [
      'image.getImagesAsPostsInfinite',
      'model.getAll',
      'image.getInfinite',
      'v1-images',
      'v1-models',
      'v1-models-id',
      'v1-model-versions',
      'site-search',
    ]) {
      want.push(`${route}|served|none|200`, `${route}|go_status|none|404`);
      want.push(`${route}|go_status|none|451`);
      for (const outcome of ['rejected', 'timeout', 'error', 'off']) {
        want.push(`${route}|${outcome}|none|none`);
      }
    }
    expect(want.filter((k) => !present.has(k))).toEqual([]);
  });
});
