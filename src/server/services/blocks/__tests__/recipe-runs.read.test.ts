import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RecipeRunsRead from '~/server/services/blocks/recipe-runs.read';

const env = vi.hoisted(() => ({
  RECIPE_RUNS_INDEX_URL: 'http://index.test' as string | undefined,
  RECIPE_RUNS_REGISTRY_URL: 'http://registry.test' as string | undefined,
  LOGGING: [] as string[],
}));
vi.mock('~/env/server', () => ({ env }));

let read: typeof RecipeRunsRead;
const fetchMock = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>();

beforeEach(async () => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
  read = await import('~/server/services/blocks/recipe-runs.read');
});
afterEach(() => vi.unstubAllGlobals());

const RUN = 'urn:data.civitai.com:recipe-runs/runs/';
const upsert = (urn: string, body: object) =>
  `event: upsert\ndata: ${JSON.stringify({
    entity: { urn, schemas: [], rev: 1, body, meta: {} },
    cursor: 'c',
  })}\n\n`;
const sse = (text: string) =>
  new Response(text, { headers: { 'content-type': 'text/event-stream' } });

describe('parseSubscribeStream', () => {
  it('collects upserted bodies, drops deleted ones, and is done at live', () => {
    const text =
      upsert(`${RUN}a`, { status: 'requested' }) +
      upsert(`${RUN}b`, { status: 'requested' }) +
      `event: delete\ndata: ${JSON.stringify({ urn: `${RUN}b`, cursor: 'c' })}\n\n` +
      'event: live\ndata: {"cursor":"c"}\n\n';
    const parsed = read.parseSubscribeStream(text);
    expect(parsed.done).toBe('live');
    expect([...parsed.records]).toEqual([[`${RUN}a`, { status: 'requested' }]]);
  });

  it('is not done until the frame after the last blank line is complete', () => {
    expect(read.parseSubscribeStream('event: live\ndata: {}').done).toBeNull();
  });

  it('reads a stream split mid-frame the same as whole, carrying only the partial tail', () => {
    const text = upsert(`${RUN}a`, { status: 'requested' }) + 'event: live\ndata: {}\n\n';
    const cut = text.indexOf('data:') + 10;
    const first = read.parseSubscribeStream(text.slice(0, cut));
    expect(first.done).toBeNull();
    expect(first.records.size).toBe(0);
    const second = read.parseSubscribeStream(first.rest + text.slice(cut), first.records);
    expect(second.done).toBe('live');
    expect([...second.records]).toEqual([[`${RUN}a`, { status: 'requested' }]]);
  });

  it('reads end and error as done but not live', () => {
    expect(read.parseSubscribeStream('event: end\ndata: {}\n\n').done).toBe('ended');
    expect(read.parseSubscribeStream('event: error\ndata: {}\n\n').done).toBe('ended');
  });
});

// Incomplete never reads as absent: the loop does nothing with a short read.
describe('recipeRunsReader().getRecords', () => {
  it('is complete only when the relay reached live with every asked URN', async () => {
    fetchMock.mockResolvedValueOnce(
      sse(upsert(`${RUN}a`, { status: 'requested' }) + 'event: live\ndata: {}\n\n')
    );
    const got = await read
      .recipeRunsReader()!
      .getRecords(read.RECIPE_RUNS_SCHEMAS.run, [`${RUN}a`]);
    expect(got.complete).toBe(true);
    expect(got.records.get(`${RUN}a`)).toEqual({ status: 'requested' });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('http://registry.test/subscribe');
    expect(url.searchParams.get('schema')).toBe('urn:schema:data.civitai.com:recipe-run@v1');
    expect(url.searchParams.getAll('urn')).toEqual([`${RUN}a`]);
  });

  it.each([
    ['a URN the relay did not send', () => sse('event: live\ndata: {}\n\n')],
    ['a stream that closes before live', () => sse(upsert(`${RUN}a`, {}))],
    ['a 410', () => new Response('gone', { status: 410 })],
  ])('is incomplete for %s', async (_name, response) => {
    fetchMock.mockResolvedValueOnce(response());
    const got = await read
      .recipeRunsReader()!
      .getRecords(read.RECIPE_RUNS_SCHEMAS.run, [`${RUN}a`]);
    expect(got.complete).toBe(false);
  });
});

describe('recipeRunsReader().getRecords over several chunks', () => {
  it('is incomplete when an early chunk failed, even if the last one reached live', async () => {
    const urns = Array.from({ length: 51 }, (_, i) => `${RUN}${i}`);
    fetchMock
      .mockResolvedValueOnce(new Response('gone', { status: 410 }))
      .mockResolvedValueOnce(sse(upsert(urns[50], {}) + 'event: live\ndata: {}\n\n'));
    const got = await read.recipeRunsReader()!.getRecords(read.RECIPE_RUNS_SCHEMAS.run, urns);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(got.complete).toBe(false);
  });
});

describe('recipeRunsReader().listIndex', () => {
  it('sends one eq node per field, sorted by at, and follows the cursor', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ urns: [`${RUN}a`], cursor: 'next', total: 2 }))
      .mockResolvedValueOnce(Response.json({ urns: [`${RUN}b`], cursor: null, total: 2 }));
    const got = await read
      .recipeRunsReader()!
      .listIndex('runs', { filter: { status: 'requested' }, dir: 'asc', cap: 10 });
    expect(got).toEqual({ urns: [`${RUN}a`, `${RUN}b`], complete: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://index.test/query');
    expect(JSON.parse(String(init!.body))).toEqual({
      index: 'urn:data.civitai.com:recipe-runs/indexes/runs',
      filter: { eq: { status: 'requested' } },
      sort: { field: 'at', dir: 'asc' },
      limit: 10,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]!.body)).cursor).toBe('next');
  });

  it.each([
    ['a 503', () => new Response('unavailable', { status: 503 })],
    ['an answer that ended', () => Response.json({ urns: [], ended: true })],
  ])('is incomplete for %s', async (_name, response) => {
    fetchMock.mockResolvedValueOnce(response());
    const got = await read.recipeRunsReader()!.listIndex('runs', { dir: 'asc', cap: 10 });
    expect(got.complete).toBe(false);
  });

  it('stops at the cap as incomplete, and asks each page only for what is left', async () => {
    // The cursor runs out after 50 pages, so a loop that ignored the cap ends (and fails) instead of hanging.
    let n = 0;
    fetchMock.mockImplementation(async () =>
      Response.json({ urns: [`${RUN}${n++}`, `${RUN}${n++}`], cursor: n < 100 ? 'more' : null })
    );
    const got = await read.recipeRunsReader()!.listIndex('runs', { dir: 'asc', cap: 3 });
    expect(got.complete).toBe(false);
    expect(got.urns.length).toBeLessThanOrEqual(4);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).limit)).toEqual([
      3, 1,
    ]);
  });

  it('is incomplete, not an endless loop, for an empty page that still has a cursor', async () => {
    // The third page ends the cursor, so a loop without the guard finishes (complete) rather than hangs.
    let page = 0;
    fetchMock.mockImplementation(async () =>
      Response.json({ urns: [], cursor: ++page < 3 ? 'again' : null })
    );
    const got = await read.recipeRunsReader()!.listIndex('runs', { dir: 'asc', cap: 10 });
    expect(got).toEqual({ urns: [], complete: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads nothing when either URL is unset', () => {
    env.RECIPE_RUNS_REGISTRY_URL = undefined;
    expect(read.recipeRunsReader()).toBeNull();
    env.RECIPE_RUNS_REGISTRY_URL = 'http://registry.test';
  });
});
