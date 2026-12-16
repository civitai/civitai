import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CACHEABLE_PROCEDURES,
  NEVER_BATCH_PROCEDURES,
  setTrpcBatchingEnabled,
  shouldBatch,
  shouldBatchGoTransport,
  trpcVanilla,
} from '~/utils/trpc';
import {
  __resetTrpcBatchWindow,
  setTrpcUnifiedBatchWindowEnabled,
} from '~/utils/trpc-batch-window';
import {
  GO_TRANSPORT_PROCEDURES,
  isGoTransportBatchEnabled,
  setFeedGoTransportBatchEnabled,
  setFeedGoTransportCommentSectionEnabled,
  setFeedGoTransportGenerationDataEnabled,
  setFeedGoTransportHomeBlockEnabled,
  setFeedGoTransportInfiniteEnabled,
  setFeedGoTransportStickerPlacementsEnabled,
  setFeedGoTransportUserCreatorEnabled,
  setFeedGoTransportVotableTagsEnabled,
} from '~/utils/trpc-go-transport';

/**
 * WIRE-LEVEL coverage for `feedGoTransportBatch`: with it on, a signed-in browser in the batch cohort
 * sends its Go-transport calls (each procedure's own flag on) batched with EACH OTHER only, as
 * `/api/trpc-go/<p1>,<p2>?batch=1&input={"0":…,"1":…}`, never in a request with a `/api/trpc` call;
 * under the same batch rules as `/api/trpc`. Off, every Go-transport call is its own request, as
 * before. Drives the real `trpcVanilla` link chain over a stubbed `fetch` and asserts on the URLs it
 * actually requested, as trpc-go-transport.test.ts does.
 */

type Sent = { path: string; query: URLSearchParams; method: string; url: string };
let sent: Sent[] = [];

const STICKERS = 'placement.getStickerPlacementsAndCounts';
const STICKERS_INPUT = { imageIds: [7, 8, 9] };
const VOTABLE_TAGS = 'tag.getVotableTags';
const VOTABLE_TAGS_INPUT = { id: 42, type: 'image' };
const COMMENT_SECTION = 'commentv3.getSection';
const COMMENT_SECTION_INPUT = { entityType: 'image', entityId: 12, sort: 'Oldest' };
const ORDINARY = 'model.getById';
const ORDINARY_INPUT = { id: 1 };
const HOME_BLOCK = 'homeBlock.getHomeBlock';
const USER_CREATOR = 'user.getCreator';
const IMAGES = 'image.getInfinite';
const GENERATION_DATA = 'image.getGenerationData';

const goFlags = (on: boolean) => {
  setFeedGoTransportStickerPlacementsEnabled(on);
  setFeedGoTransportVotableTagsEnabled(on);
  setFeedGoTransportCommentSectionEnabled(on);
  setFeedGoTransportHomeBlockEnabled(on);
  setFeedGoTransportUserCreatorEnabled(on);
  setFeedGoTransportInfiniteEnabled(on);
  setFeedGoTransportGenerationDataEnabled(on);
};

const reset = () => {
  sent = [];
  setTrpcBatchingEnabled(false);
  setFeedGoTransportBatchEnabled(false);
  setTrpcUnifiedBatchWindowEnabled(false);
  __resetTrpcBatchWindow();
  goFlags(false);
  delete (globalThis as { window?: unknown }).window;
};

beforeEach(() => {
  reset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url), 'http://site.test');
      sent.push({
        path: u.pathname,
        query: u.searchParams,
        method: (init?.method ?? 'GET').toUpperCase(),
        url: String(url),
      });
      const one = { result: { data: { json: null } } };
      const body = u.searchParams.get('batch')
        ? u.pathname
            .split('/')
            .pop()!
            .split(',')
            .map(() => one)
        : one;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
  reset();
  vi.unstubAllGlobals();
});

/** Sends `path`'s query without awaiting it (several started in one tick share a batch window). */
function query(path: string, input?: unknown, context?: Record<string, unknown>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let node: any = trpcVanilla;
  for (const segment of path.split('.')) node = node[segment];
  return (node.query(input, context ? { context } : undefined) as Promise<unknown>).then(
    () => undefined,
    () => undefined
  );
}

const signIn = () => {
  (globalThis as { window?: unknown }).window = { isAuthed: true };
};

/** The batch cohort, signed in, with the Go-transport batch flag as given. */
const cohort = (goBatch: boolean) => {
  signIn();
  setTrpcBatchingEnabled(true);
  setFeedGoTransportBatchEnabled(goBatch);
};

/** Each request as `<path>` plus ` batch` when it is a batch, sorted. */
const requests = () =>
  sent.map((s) => `${s.method} ${s.path}${s.query.get('batch') === '1' ? ' batch' : ''}`).sort();

it('feedGoTransportBatch is off by default', () => {
  expect(isGoTransportBatchEnabled()).toBe(false);
});

describe('feedGoTransportBatch ON, signed in, in the batch cohort', () => {
  it('two Go-transport calls in one window go as ONE request to /api/trpc-go/a,b?batch=1', async () => {
    cohort(true);
    goFlags(true);
    await Promise.all([query(STICKERS, STICKERS_INPUT), query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT)]);
    expect(sent).toHaveLength(1);
    const [req] = sent;
    expect(req.method).toBe('GET');
    expect(req.path).toBe(`/api/trpc-go/${STICKERS},${VOTABLE_TAGS}`);
    expect(req.query.get('batch')).toBe('1');
    // Each call's input as the client writes it (superjson), keyed by its position; a signed-in
    // browser's inputs carry `authed` (authedCacheBypassLink).
    expect(JSON.parse(req.query.get('input')!)).toEqual({
      0: { json: { ...STICKERS_INPUT, authed: true } },
      1: { json: { ...VOTABLE_TAGS_INPUT, authed: true } },
    });
    expect([...req.query.keys()].sort()).toEqual(['batch', 'input']);
  });

  it('a Go-transport call and a /api/trpc call never share a request', async () => {
    cohort(true);
    goFlags(true);
    await Promise.all([
      query(STICKERS, STICKERS_INPUT),
      query(ORDINARY, ORDINARY_INPUT),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
    ]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS},${VOTABLE_TAGS} batch`,
      `GET /api/trpc/${ORDINARY} batch`,
    ]);
  });

  it('a call whose own Go flag is off batches on /api/trpc, never with the Go calls', async () => {
    cohort(true);
    setFeedGoTransportStickerPlacementsEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    await Promise.all([
      query(STICKERS, STICKERS_INPUT),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT), // its flag off
      query(COMMENT_SECTION, COMMENT_SECTION_INPUT),
      query(ORDINARY, ORDINARY_INPUT),
    ]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS},${COMMENT_SECTION} batch`,
      `GET /api/trpc/${VOTABLE_TAGS},${ORDINARY} batch`,
    ]);
  });

  it('edge-cacheable and NEVER_BATCH Go-transport procedures stay unbatched, on the Go path', async () => {
    cohort(true);
    goFlags(true);
    expect(CACHEABLE_PROCEDURES.has(HOME_BLOCK) && CACHEABLE_PROCEDURES.has(USER_CREATOR)).toBe(
      true
    );
    expect(NEVER_BATCH_PROCEDURES.has(IMAGES) && NEVER_BATCH_PROCEDURES.has(GENERATION_DATA)).toBe(
      true
    );
    await Promise.all([
      query(STICKERS, STICKERS_INPUT),
      query(HOME_BLOCK, { id: 101 }),
      query(USER_CREATOR, { id: 101 }),
      query(IMAGES, { limit: 50, browsingLevel: 1 }),
      query(GENERATION_DATA, { id: 601 }),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
    ]);
    expect(requests()).toEqual(
      [
        `GET /api/trpc-go/${STICKERS},${VOTABLE_TAGS} batch`,
        `GET /api/trpc-go/${HOME_BLOCK}`,
        `GET /api/trpc-go/${USER_CREATOR}`,
        `GET /api/trpc-go/${IMAGES}`,
        `GET /api/trpc-go/${GENERATION_DATA}`,
      ].sort()
    );
  });

  it('a caller that passes skipBatch stays unbatched on the Go path', async () => {
    cohort(true);
    goFlags(true);
    await Promise.all([
      query(STICKERS, STICKERS_INPUT, { skipBatch: true }),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
    ]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS}`,
      `GET /api/trpc-go/${VOTABLE_TAGS} batch`,
    ]);
  });

  it('splits a wide fan-out at maxURLLength, every part on the Go path and under the cap', async () => {
    cohort(true);
    goFlags(true);
    // Each input fits a batch alone (encoded well under the per-op budget), three of them do not fit
    // one URL.
    const big = (n: number) => ({ imageIds: Array.from({ length: 150 }, (_, i) => n * 1000 + i) });
    await Promise.all([
      query(STICKERS, big(1)),
      query(STICKERS, big(2)),
      query(STICKERS, big(3)),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
    ]);
    expect(sent.length).toBeGreaterThan(1);
    const calls: string[] = [];
    for (const s of sent) {
      expect(s.path.startsWith('/api/trpc-go/')).toBe(true);
      expect(s.query.get('batch')).toBe('1');
      expect(s.url.length).toBeLessThanOrEqual(2083);
      calls.push(...s.path.replace('/api/trpc-go/', '').split(','));
    }
    expect(calls.sort()).toEqual([STICKERS, STICKERS, STICKERS, VOTABLE_TAGS].sort());
  });

  it('an input too big to batch goes alone on the Go path; one too big for a GET goes to /api/trpc as POST', async () => {
    cohort(true);
    goFlags(true);
    // ~2000 encoded: over the batch budget, under the GET limit.
    const tooBigToBatch = { imageIds: Array.from({ length: 330 }, (_, i) => 100000 + i) };
    const tooBigForGet = { imageIds: Array.from({ length: 500 }, (_, i) => 100000 + i) };
    await Promise.all([
      query(STICKERS, tooBigToBatch),
      query(STICKERS, tooBigForGet),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
    ]);
    expect(requests()).toEqual(
      [
        `GET /api/trpc-go/${STICKERS}`,
        `POST /api/trpc/${STICKERS}`,
        `GET /api/trpc-go/${VOTABLE_TAGS} batch`,
      ].sort()
    );
  });

  it('with the unified batch window, calls a few ms apart still share one Go batch', async () => {
    vi.useFakeTimers();
    cohort(true);
    goFlags(true);
    setTrpcUnifiedBatchWindowEnabled(true);
    const a = query(STICKERS, STICKERS_INPUT);
    await vi.advanceTimersByTimeAsync(5);
    const b = query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);
    const c = query(ORDINARY, ORDINARY_INPUT);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([a, b, c]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS},${VOTABLE_TAGS} batch`,
      `GET /api/trpc/${ORDINARY} batch`,
    ]);
  });
});

describe('feedGoTransportBatch OFF (the default)', () => {
  it('each Go-transport call is its own unbatched request, as before', async () => {
    cohort(false);
    goFlags(true);
    await Promise.all([
      query(STICKERS, STICKERS_INPUT),
      query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT),
      query(ORDINARY, ORDINARY_INPUT),
    ]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS}`,
      `GET /api/trpc-go/${VOTABLE_TAGS}`,
      `GET /api/trpc/${ORDINARY} batch`,
    ]);
  });
});

describe('feedGoTransportBatch ON outside the batch rules', () => {
  it('the trpcBatching flag off: every Go-transport call unbatched', async () => {
    signIn();
    setFeedGoTransportBatchEnabled(true);
    goFlags(true);
    await Promise.all([query(STICKERS, STICKERS_INPUT), query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT)]);
    expect(requests()).toEqual([
      `GET /api/trpc-go/${STICKERS}`,
      `GET /api/trpc-go/${VOTABLE_TAGS}`,
    ]);
  });

  it('signed out: nothing moves to the Go path or batches', async () => {
    setTrpcBatchingEnabled(true);
    setFeedGoTransportBatchEnabled(true);
    goFlags(true);
    await Promise.all([query(STICKERS, STICKERS_INPUT), query(VOTABLE_TAGS, VOTABLE_TAGS_INPUT)]);
    expect(requests()).toEqual([`GET /api/trpc/${STICKERS}`, `GET /api/trpc/${VOTABLE_TAGS}`]);
  });
});

// The two batch predicates never both take an operation, whatever the flags: a Go-transport call can
// only batch on the Go path and every other call only on /api/trpc.
it('shouldBatch and shouldBatchGoTransport are disjoint for every procedure and flag state', () => {
  const procedures = [...GO_TRANSPORT_PROCEDURES, ORDINARY, 'user.getSettings'];
  let goBatched = 0;
  let nodeBatched = 0;
  for (const authed of [false, true])
    for (const batching of [false, true])
      for (const goBatch of [false, true])
        for (const go of [false, true]) {
          reset();
          if (authed) signIn();
          setTrpcBatchingEnabled(batching);
          setFeedGoTransportBatchEnabled(goBatch);
          goFlags(go);
          for (const path of procedures) {
            const op = { type: 'query', path, input: { a: 1 }, context: {} };
            const g = shouldBatchGoTransport(op);
            const n = shouldBatch(op);
            expect(
              g && n,
              `${path} authed=${authed} batching=${batching} goBatch=${goBatch} go=${go}`
            ).toBe(false);
            if (g) goBatched++;
            if (n) nodeBatched++;
          }
        }
  // Positive controls: both predicates do take operations in this sweep.
  expect(goBatched).toBeGreaterThan(0);
  expect(nodeBatched).toBeGreaterThan(0);
});
