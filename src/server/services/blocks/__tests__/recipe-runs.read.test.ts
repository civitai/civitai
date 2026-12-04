import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import type * as RecipeRunsRead from '~/server/services/blocks/recipe-runs.read';
import type { KeySet } from '~/server/services/blocks/recipe-runs.origin-sig';
import {
  entityPayload,
  JwksFetcher,
  SeqGuard,
} from '~/server/services/blocks/recipe-runs.origin-sig';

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
const ISS = 'data.civitai.com';
const KID = 'k1';
const pair = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const publicX = (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x;
/** The issuer's key set as the runner would fetch it: one Ed25519 key, `k1`. */
const keys: KeySet = {
  keyFor: async (iss, kid) =>
    iss === ISS && kid === KID
      ? { kty: 'OKP', crv: 'Ed25519', kid: KID, x: publicX, use: 'sig' }
      : undefined,
};
const origin = () => ({ keys, seqs: new SeqGuard() });

type Entity = { urn: string; schemas: unknown; rev: unknown; body: Record<string, unknown> };
/** `meta.signing` as signing.md defines it, signed with the issuer's own key unless told otherwise. */
function signing(
  e: Entity,
  seq = '0001',
  opts: { key?: typeof pair.privateKey; iss?: string; kid?: string } = {}
) {
  const header = Buffer.from(
    JSON.stringify({ alg: 'EdDSA', iss: opts.iss ?? ISS, kid: opts.kid ?? KID })
  ).toString('base64url');
  const payload = Buffer.from(entityPayload(e, seq)).toString('base64url');
  const sig = sign(null, Buffer.from(`${header}.${payload}`), opts.key ?? pair.privateKey);
  return { seq, jws: `${header}..${sig.toString('base64url')}` };
}
const frame = (entity: object) =>
  `event: upsert\ndata: ${JSON.stringify({ entity, cursor: 'c' })}\n\n`;
/** A signed upsert, as the relay serves an origin-signed record. */
const upsert = (urn: string, body: Record<string, unknown>, seq = '0001') => {
  const e = { urn, schemas: [], rev: 1, body };
  return frame({ ...e, meta: { signing: signing(e, seq) } });
};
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
    expect([...parsed.records].map(([u, e]) => [u, e.body])).toEqual([
      [`${RUN}a`, { status: 'requested' }],
    ]);
  });

  it('drops an earlier body when a later upsert for the URN has none', () => {
    const later = `event: upsert\ndata: ${JSON.stringify({
      entity: { urn: `${RUN}a` },
      cursor: 'c',
    })}\n\n`;
    const parsed = read.parseSubscribeStream(upsert(`${RUN}a`, { status: 'requested' }) + later);
    expect(parsed.records.has(`${RUN}a`)).toBe(false);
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
    expect([...second.records].map(([u, e]) => [u, e.body])).toEqual([
      [`${RUN}a`, { status: 'requested' }],
    ]);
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
      .recipeRunsReader(origin())!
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
      .recipeRunsReader(origin())!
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
    const got = await read
      .recipeRunsReader(origin())!
      .getRecords(read.RECIPE_RUNS_SCHEMAS.run, urns);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(got.complete).toBe(false);
  });
});

// The origin check: a bad record is left out on its own and the read stays complete; unreachable
// keys, or every record failing, make it incomplete.
describe('recipeRunsReader().getRecords origin check', () => {
  const A = `${RUN}a`;
  const B = `${RUN}b`;
  const live = 'event: live\ndata: {}\n\n';
  const get = async (text: string, urns = [A, B], o: RecipeRunsRead.OriginCheck = origin()) => {
    fetchMock.mockResolvedValueOnce(sse(text));
    return read.recipeRunsReader(o)!.getRecords(read.RECIPE_RUNS_SCHEMAS.run, urns);
  };
  const entity = (urn: string, body: Record<string, unknown>) => ({
    urn,
    schemas: [],
    rev: 1,
    body,
  });

  it('verifies a record signed over hand-written canonical bytes, not over entityPayload', async () => {
    // The signer side never calls entityPayload: the bytes are written out here, keys in UTF-16
    // order at every level and seq a string, as signing.md defines them. A change to what
    // entityPayload signs (a field dropped or added, another order, seq as a number) breaks this.
    const e = {
      urn: A,
      schemas: ['s@v1'],
      rev: 'r2',
      body: { z: 1, status: 'requested', Z: [true] },
    };
    const bytes =
      '{"body":{"Z":[true],"status":"requested","z":1},"rev":"r2","schemas":["s@v1"],"seq":"7","urn":"' +
      A +
      '"}';
    const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', iss: ISS, kid: KID })).toString(
      'base64url'
    );
    const payload = Buffer.from(bytes).toString('base64url');
    const sig = sign(null, Buffer.from(`${header}.${payload}`), pair.privateKey);
    const signed = { seq: '7', jws: `${header}..${sig.toString('base64url')}` };
    const got = await get(frame({ ...e, meta: { signing: signed } }) + upsert(B, {}) + live);
    expect(got.records.get(A)).toEqual(e.body);
  });

  it('keeps validly signed records (the control every refusal below is measured against)', async () => {
    const got = await get(upsert(A, { status: 'requested' }) + upsert(B, { status: 'x' }) + live);
    expect(got.complete).toBe(true);
    expect([...got.records.keys()]).toEqual([A, B]);
  });

  it.each([
    ['unsigned', () => frame({ ...entity(A, { status: 'requested' }), meta: {} })],
    [
      'tampered after signing',
      () => {
        const e = entity(A, { status: 'requested' });
        return frame({ ...e, body: { status: 'settled' }, meta: { signing: signing(e) } });
      },
    ],
    [
      'signed by another key under the same kid',
      () => {
        const e = entity(A, { status: 'requested' });
        return frame({ ...e, meta: { signing: signing(e, '0001', { key: other.privateKey }) } });
      },
    ],
    [
      'signed by a foreign issuer',
      () => {
        const e = entity(A, { status: 'requested' });
        return frame({ ...e, meta: { signing: signing(e, '0001', { iss: 'evil.example' }) } });
      },
    ],
    [
      'signed under a kid the issuer does not have',
      () => {
        const e = entity(A, { status: 'requested' });
        return frame({ ...e, meta: { signing: signing(e, '0001', { kid: 'k2' }) } });
      },
    ],
    [
      'whose seq is not a decimal integer',
      () => {
        const e = entity(A, { status: 'requested' });
        return frame({ ...e, meta: { signing: signing(e, '1e3') } });
      },
    ],
  ])('leaves out a record %s and keeps the rest, the read complete', async (_name, bad) => {
    const got = await get(bad() + upsert(B, { status: 'requested' }) + live);
    expect(got.records.has(A)).toBe(false);
    expect(got.records.get(B)).toEqual({ status: 'requested' });
    expect(got.complete).toBe(true);
  });

  it('lets a bad later upsert erase an earlier good body for the URN', async () => {
    const e = entity(A, { status: 'settled' });
    const tampered = frame({
      ...e,
      body: { status: 'requested' },
      meta: { signing: signing(e, '0002') },
    });
    const got = await get(upsert(A, { status: 'requested' }) + tampered + upsert(B, {}) + live);
    expect(got.records.has(A)).toBe(false);
    expect(got.records.has(B)).toBe(true);
  });

  it('refuses a replayed lower seq once a higher one was accepted', async () => {
    const o = origin();
    const first = await get(upsert(A, { status: 'settled' }, '0002') + live, [A], o);
    expect(first.records.has(A)).toBe(true);
    const replay = await get(
      upsert(A, { status: 'requested' }, '0001') + upsert(B, {}) + live,
      [A, B],
      o
    );
    expect(replay.records.has(A)).toBe(false);
    expect(replay.records.has(B)).toBe(true);
  });

  it('is incomplete when every record the relay sent fails', async () => {
    const got = await get(frame({ ...entity(A, {}), meta: {} }) + live, [A]);
    expect(got.complete).toBe(false);
  });

  it('refuses a record outside the trusted namespace, even signed by the trusted key and issuer', async () => {
    const X = 'urn:evil.example:recipe-runs/runs/a';
    const got = await get(upsert(X, {}) + upsert(B, {}) + live, [X, B]);
    expect(got.records.has(X)).toBe(false);
    expect(got.records.has(B)).toBe(true);
  });

  it('refuses a seq that is not a decimal integer even with no seq guard', async () => {
    const e = entity(A, {});
    const bad = frame({ ...e, meta: { signing: signing(e, '1e3') } });
    const got = await get(bad + upsert(B, {}) + live, [A, B], { keys });
    expect(got.records.has(A)).toBe(false);
    expect(got.records.has(B)).toBe(true);
  });

  it('refuses a foreign issuer before looking up any key for it', async () => {
    const asked: string[] = [];
    const anyIssuer: KeySet = {
      keyFor: async (iss) => {
        asked.push(iss);
        return { kty: 'OKP', crv: 'Ed25519', kid: KID, x: publicX, use: 'sig' };
      },
    };
    const e = entity(A, { status: 'requested' });
    const foreign = frame({ ...e, meta: { signing: signing(e, '0001', { iss: 'evil.example' }) } });
    const got = await get(foreign + upsert(B, {}) + live, [A, B], {
      keys: anyIssuer,
      seqs: new SeqGuard(),
    });
    expect(got.records.has(A)).toBe(false);
    expect(got.records.has(B)).toBe(true);
    expect(asked).not.toContain('evil.example');
  });

  it('drops a valid record for a URN it did not ask for, and it never makes the read complete', async () => {
    const C = `${RUN}c`;
    const got = await get(upsert(C, {}) + live, [A]);
    expect(got.records.has(C)).toBe(false);
    expect(got.complete).toBe(false);
  });

  it('is incomplete when the issuer keys cannot be had', async () => {
    const down: KeySet = {
      keyFor: async () => {
        throw new Error('jwks down');
      },
    };
    const got = await get(upsert(A, {}) + upsert(B, {}) + live, [A, B], {
      keys: down,
      seqs: new SeqGuard(),
    });
    expect(got.complete).toBe(false);
    expect(got.records.size).toBe(0);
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

describe('SeqGuard', () => {
  it('compares seqs as integers, so 9 is below 10 whatever their width', () => {
    const g = new SeqGuard();
    expect(g.accept('u', '10', 'r2')).toBe(true);
    expect(g.accept('u', '9', 'r1')).toBe(false);
    expect(g.accept('u', '010', 'r2')).toBe(true);
    expect(g.accept('u', '11', 'r3')).toBe(true);
  });

  it('refuses a seq that is not a decimal integer', () => {
    expect(new SeqGuard().accept('u', '-1', 'r')).toBe(false);
  });

  it('accepts an equal seq only for the same rev', () => {
    const g = new SeqGuard();
    expect(g.accept('u', '5', 'r1')).toBe(true);
    expect(g.accept('u', '5', 'r1')).toBe(true);
    expect(g.accept('u', '5', 'r2')).toBe(false);
  });

  it('forgets the oldest URN past its bound, and only that one', () => {
    const g = new SeqGuard(2);
    g.accept('a', '5', 'r');
    g.accept('b', '5', 'r');
    g.accept('c', '5', 'r');
    expect(g.accept('a', '1', 'r')).toBe(true);
    expect(g.accept('c', '1', 'r')).toBe(false);
  });
});

describe('recipeRunsReader().getRecords with the JWKS fetcher', () => {
  const A = `${RUN}a`;
  const B = `${RUN}b`;
  const live = 'event: live\ndata: {}\n\n';
  const jwk = (kid: string) => ({ kty: 'OKP', crv: 'Ed25519', kid, x: publicX, use: 'sig' });
  let jwks: () => Response;
  let stream = '';
  beforeEach(() => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('/.well-known/jwks.json') ? jwks() : sse(stream)
    );
  });
  const upsertKid = (urn: string, kid: string) => {
    const e = { urn, schemas: [], rev: 1, body: {} };
    return frame({ ...e, meta: { signing: signing(e, '0001', { kid }) } });
  };
  const setUp = () => {
    let now = 1_000_000;
    const keys = new JwksFetcher(() => now);
    const o = { keys, seqs: new SeqGuard() };
    const reader = read.recipeRunsReader(o)!;
    const getRecords = async (text: string) => {
      stream = text;
      return reader.getRecords(read.RECIPE_RUNS_SCHEMAS.run, [A, B]);
    };
    // Every key-set fetch the fetcher starts, the background refresh included.
    const fetches = vi.spyOn(
      keys as unknown as { fetchKeys(iss: string): Promise<unknown> },
      'fetchKeys'
    );
    /** Waits until every fetch started so far has written (or failed to write) the cache. */
    const settle = () => Promise.allSettled(fetches.mock.results.map((r) => r.value));
    return { reader, getRecords, settle, advance: (ms: number) => (now += ms) };
  };
  const up =
    (...kids: string[]) =>
    () =>
      Response.json({ keys: kids.map(jwk) });
  const down = () => new Response('', { status: 503 });

  it('holds a new kid pending while the cached set cannot be refreshed, then refuses it once a fresh set lacks it', async () => {
    const { getRecords, advance } = setUp();
    jwks = up('k1');
    expect((await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live)).complete).toBe(true);

    // Inside the refetch window: the cached set may predate a rotated-in key.
    jwks = down;
    const inWindow = await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live);
    expect(inWindow.complete).toBe(true);
    expect([...inWindow.pending]).toEqual([A]);
    expect(inWindow.records.has(B)).toBe(true);

    // Window passed, but the refetch fails: the cache cannot say k2 is unknown either.
    advance(6 * 60_000);
    const refetchFailed = await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live);
    expect(refetchFailed.complete).toBe(true);
    expect([...refetchFailed.pending]).toEqual([A]);
    expect(refetchFailed.records.has(A)).toBe(false);

    // A set fetched since k2 was first asked for lacks it: a real refusal, the read complete.
    advance(6 * 60_000);
    jwks = up('k1');
    const refused = await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live);
    expect(refused.complete).toBe(true);
    expect(refused.pending.size).toBe(0);
    expect(refused.records.has(A)).toBe(false);
    expect(refused.records.has(B)).toBe(true);
  });

  const jwksCalls = () =>
    fetchMock.mock.calls.filter(([u]) => String(u).includes('/.well-known/jwks.json')).length;

  it('refetches for unknown kids at most once per window, however many it sees', async () => {
    const { getRecords, advance } = setUp();
    jwks = up('k1');
    await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    expect(jwksCalls()).toBe(1);
    await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k3') + live);
    await getRecords(upsertKid(A, 'k4') + upsertKid(B, 'k5') + live);
    expect(jwksCalls()).toBe(1);
    advance(6 * 60_000);
    await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k3') + live);
    expect(jwksCalls()).toBe(2);
  });

  it('fails closed with nothing cached and backs off before asking again', async () => {
    const { getRecords, advance } = setUp();
    jwks = down;
    const first = await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    expect(first.complete).toBe(false);
    expect(first.records.size).toBe(0);
    const calls = jwksCalls();
    jwks = up('k1');
    expect((await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live)).complete).toBe(false);
    expect(jwksCalls()).toBe(calls);
    advance(61_000);
    expect((await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live)).complete).toBe(true);
  });

  it('on a cold start, a fetch already in flight before a kid was asked for cannot refuse it', async () => {
    const { getRecords, advance } = setUp();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    jwks = () => {
      calls += 1;
      return Response.json({ keys: [jwk('k1')] });
    };
    // The first read's fetch is held open, so the second read's k2 joins a fetch started before it.
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).includes('/.well-known/jwks.json')) return sse(stream);
      if (calls === 0) await gate;
      return jwks();
    });
    stream = upsertKid(A, 'k1') + upsertKid(B, 'k1') + live;
    const first = getRecords(stream);
    await vi.waitFor(() => expect(jwksCalls()).toBe(1));
    stream = upsertKid(A, 'k2') + upsertKid(B, 'k1') + live;
    const second = getRecords(stream);
    release();
    expect((await first).complete).toBe(true);
    const joined = await second;
    expect([...joined.pending]).toEqual([A]);
    expect(joined.records.has(A)).toBe(false);

    // A fetch started after k2 was asked for, and lacking it, refuses it: the read completes.
    advance(6 * 60_000);
    const after = await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live);
    expect(after.complete).toBe(true);
    expect(after.pending.size).toBe(0);
    expect(after.records.has(A)).toBe(false);
  });

  it('refreshes a set older than an hour, so a removed kid stops verifying', async () => {
    const { getRecords, advance, settle } = setUp();
    jwks = up('k1', 'k9');
    expect((await getRecords(upsertKid(A, 'k9') + upsertKid(B, 'k1') + live)).records.has(A)).toBe(
      true
    );
    advance(61 * 60_000);
    jwks = up('k1');
    // This read still verifies against the old set and starts the refresh behind it.
    await getRecords(upsertKid(A, 'k9') + upsertKid(B, 'k1') + live);
    await vi.waitFor(() => expect(jwksCalls()).toBe(2));
    await settle();
    const after = await getRecords(upsertKid(A, 'k9') + upsertKid(B, 'k1') + live);
    expect(after.records.has(A)).toBe(false);
    expect(after.records.has(B)).toBe(true);
  });

  it('keeps the old set when the hourly refresh fails', async () => {
    const { getRecords, advance, settle } = setUp();
    jwks = up('k1');
    await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    advance(61 * 60_000);
    jwks = down;
    await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    await vi.waitFor(() => expect(jwksCalls()).toBe(2));
    await settle();
    const after = await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    expect(after.complete).toBe(true);
    expect(after.records.size).toBe(2);
    expect(jwksCalls()).toBe(2);
  });

  it('accepts a kid a stale set confirmed unknown once the hourly refresh has it', async () => {
    const { getRecords, advance, settle } = setUp();
    jwks = up('k1');
    await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    advance(6 * 60_000);
    await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live); // refetch lacks k2
    advance(6 * 60_000);
    expect((await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live)).records.has(A)).toBe(
      false
    );
    advance(61 * 60_000);
    jwks = up('k1', 'k2');
    const calls = jwksCalls();
    // Only the k2 record: no hit on another kid starts the refresh for it.
    await getRecords(upsertKid(A, 'k2') + live);
    await vi.waitFor(() => expect(jwksCalls()).toBe(calls + 1));
    await settle();
    expect((await getRecords(upsertKid(A, 'k2') + live)).records.has(A)).toBe(true);
  });

  it('accepts a rotated-in kid once the refetch has it', async () => {
    const { getRecords, advance } = setUp();
    jwks = up('k1');
    await getRecords(upsertKid(A, 'k1') + upsertKid(B, 'k1') + live);
    advance(6 * 60_000);
    jwks = up('k1', 'k2');
    const got = await getRecords(upsertKid(A, 'k2') + upsertKid(B, 'k1') + live);
    expect(got.complete).toBe(true);
    expect(got.records.has(A)).toBe(true);
  });

  it('a forger kid X then a rotated-in kid Y inside one window: no read stalls, Y is accepted once the window ends, and the verdict is posted', async () => {
    const loop = await import('~/server/services/blocks/recipe-runner-loop.service');
    const PIPE = 'urn:data.civitai.com:recipe-runs/pipes/spam';
    const signed = (urn: string, body: Record<string, unknown>, kid: string) => {
      const e = { urn, schemas: [], rev: 1, body };
      return frame({ ...e, meta: { signing: signing(e, '0001', { kid }) } });
    };
    const pipeBody = {
      reportType: 'Spam',
      recipe: { urn: 'urn:air:recipe:spam', digest: 'sha256:abcdef12' },
      mode: 'shadow',
      enabled: true,
    };
    let pipeKid = 'kx';
    fetchMock.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/.well-known/jwks.json')) return jwks();
      if (u.includes(encodeURIComponent(read.RECIPE_RUNS_SCHEMAS.pipe)))
        return sse(signed(PIPE, pipeBody, pipeKid) + live);
      return sse(signed(A, { pipe: PIPE, status: 'settled' }, 'k1') + live);
    });
    const { reader, advance } = setUp();
    const calls: { fn: string }[] = [];
    const mirror = () =>
      loop.mirrorFinalAttempt(
        'att',
        'settled',
        { id: 'wf-1', steps: [{ output: { outcome: 'hidden', priority: 'high' } }] } as never,
        {
          on: async () => true,
          readAttempt: async () => ({ urn: A, charged: 5 }),
          call: async (c) => {
            calls.push(c);
            return { kind: 'written' } as never;
          },
          stillShadow: (runUrn) => loop.stillShadow(runUrn, reader, { spam: 'auth_1' }),
        }
      );
    const readPipe = () => reader.getRecords(read.RECIPE_RUNS_SCHEMAS.pipe, [PIPE]);

    // X: a relay writer's record under a kid the fresh set lacks. Pending, the read complete.
    jwks = up('k1');
    await mirror();
    expect(calls).toEqual([]);
    const x = await readPipe();
    expect(x.complete).toBe(true);
    expect([...x.pending]).toEqual([PIPE]);

    // Y, inside the same window: the real pipe, re-signed under a rotated-in kid. X holds the
    // issuer's one unconfirmed slot, so Y waits without a fetch, and the verdict is not lost.
    advance(60_000);
    pipeKid = 'ky';
    jwks = up('k1', 'ky');
    const fetchesBefore = jwksCalls();
    await mirror();
    expect(calls).toEqual([]);
    expect([...(await readPipe()).pending]).toEqual([PIPE]);
    expect(jwksCalls()).toBe(fetchesBefore);

    // The window ends: the refetch has Y, the pipe reads as shadow, and the verdict is posted.
    advance(5 * 60_000);
    await mirror();
    expect(calls.map((c) => c.fn)).toEqual(['run-update', 'verdict-post']);
  });
});
