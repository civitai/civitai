import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@civitai/auth';

const store = vi.hoisted(() => new Map<string, unknown>());
/** The EX each plain `set` last gave a key. */
const expiries = vi.hoisted(() => new Map<string, number | undefined>());
const redisDown = vi.hoisted(() => ({ value: false }));
const flag = vi.hoisted(() => ({ variant: null as string | null }));
const invokeScan = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const scan = vi.hoisted(() => vi.fn());

// One map behind both fakes; the two key tables give every key a prefix naming its store.
vi.mock('@civitai/redis', () => ({
  REDIS_KEYS: {
    TRAINING: {
      STUDIO_DATASET_RATING: 'rating',
      STUDIO_DATASET_RATING_DAILY: 'daily',
      STUDIO_DATASET_RATING_SENT: 'sent',
    },
  },
  REDIS_SYS_KEYS: {
    TRAINING: { STUDIO_DATASET_RATING: 'sysrating' },
  },
}));
vi.mock('./redis', () => {
  const add = (k: string, n: number) => {
    const v = ((store.get(k) as number) ?? 0) + n;
    store.set(k, v);
    return v;
  };
  // The cache cluster: ratings, the sent markers and the daily allowances.
  const cache = {
    packed: {
      mGet: async (keys: string[]) => keys.map((k) => store.get(k) ?? null),
      set: async (k: string, v: unknown) => void store.set(k, v),
    },
    set: async (k: string, v: unknown, opts?: { NX?: boolean; EX?: number }) => {
      if (opts?.NX && store.has(k)) return null;
      store.set(k, v);
      expiries.set(k, opts?.EX);
      return 'OK';
    },
    del: async (k: string) => Number(store.delete(k)),
    get: async (k: string) => {
      if (redisDown.value) throw new Error('redis down');
      return store.has(k) ? String(store.get(k)) : null;
    },
    mGet: async (keys: string[]) => keys.map((k) => (store.get(k) as string | undefined) ?? null),
    multi: () => {
      const queued: (() => unknown)[] = [];
      const chain = {
        set: (k: string, v: unknown, opts?: { NX?: boolean; EX?: number }) => {
          queued.push(() => {
            if (opts?.NX && store.has(k)) return null;
            store.set(k, v === '0' ? 0 : v);
            expiries.set(k, opts?.EX);
            return 'OK';
          });
          return chain;
        },
        incrBy: (k: string, n: number) => {
          queued.push(() => add(k, n));
          return chain;
        },
        exec: async () => {
          if (redisDown.value) throw new Error('redis down');
          return queued.map((run) => run());
        },
      };
      return chain;
    },
    incrBy: async (k: string, n: number) => add(k, n),
  };
  // System Redis: only ratings written before they moved (the read fallback). It has no plain
  // set/mGet/del, so a sent marker written or read there throws, which claims and sends nothing.
  const sys = {
    packed: { mGet: async (keys: string[]) => keys.map((k) => store.get(k) ?? null) },
  };
  return { getCacheRedis: () => cache, getSysRedis: () => sys };
});
const flagVariant = vi.hoisted(() => vi.fn(async () => flag.variant));
vi.mock('./flipt', () => ({ flagVariant }));
const axiomLog = vi.hoisted(() => vi.fn(async (_data: { message?: string }) => undefined));
vi.mock('./axiom', () => ({ logToAxiom: axiomLog, safeError: (e: unknown) => e }));
vi.mock('./orchestrator', () => ({ orchestratorClient: () => ({}) }));
// Hand-listed: the package's dist can't be loaded through importOriginal (see train-core.test.ts).
vi.mock('@civitai/orchestration-client', () => ({
  invokeImageScanningStepTemplate: (...args: unknown[]) => invokeScan(...args),
  refreshBlob: (...args: unknown[]) => refresh(...args),
}));
vi.mock('./main-app', () => ({ mainAppSessionOrigin: () => 'https://civitai.test' }));
// The main app's rating endpoint: `scan` answers each request's one item with its mature verdict, or
// a whole Response (a refusal).
const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
  const { items } = JSON.parse(String(init.body)) as { items: { key: string; mediaUrl: string }[] };
  const answer: unknown = await scan(items[0]);
  return answer instanceof Response
    ? answer
    : Response.json({ results: [{ key: items[0]!.key, mature: answer }] });
});
vi.stubGlobal('fetch', fetchMock);

const {
  claimDaily,
  claimDailyReturnable,
  DATASET_RATING_DAILY_CALLS,
  datasetRatingFor,
  rateImage,
  DATASET_RATING_SYS_FALLBACK_UNTIL,
  logSubmitMatureCount,
  ratingPaused,
  runRatingJob,
  warmDatasetRating,
} = await import('./dataset-rating');

const user = { id: 7 } as SessionUser;
const client = { client: {}, cookie: 'session=1', matureLevel: 1 } as Parameters<
  typeof rateImage
>[0];
const signedUrl = (id: string) => `https://orchestration.civitai.com/v2/consumer/blobs/${id}?sig=x`;
const refused = (status: number, retryAfter?: string) =>
  new Response(null, { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} });

beforeEach(() => {
  store.clear();
  expiries.clear();
  redisDown.value = false;
  flag.variant = null;
  invokeScan.mockReset();
  refresh.mockReset().mockImplementation(async ({ path }: { path: { blobId: string } }) => ({
    data: { url: signedUrl(path.blobId) },
  }));
  scan.mockReset();
  fetchMock.mockClear();
});

describe('the flag', () => {
  it.each([null, '', 'on', 's0', 's9', 'level-2'])(
    'variant %j leaves the v2 rating off',
    async (v) => {
      flag.variant = v;
      expect(await datasetRatingFor(user)).toBeUndefined();
    }
  );

  // Any level: the deployed one is flag state, not in the repo.
  it.each([1, 2, 3, 4])(
    'a level variant (%i) turns it on, reading only well-formed cache entries',
    async (level) => {
      flag.variant = `S${level}`;
      store.set(`rating:radio-alpha:m${level}:good`, { mature: false });
      store.set(`rating:radio-alpha:m${level}:junk`, { mature: 'x' });
      // A verdict made at another level is not this level's verdict.
      store.set(`rating:radio-alpha:m${(level % 4) + 1}:other`, { mature: true });
      const rating = (await datasetRatingFor(user))!;
      expect(rating.matureLevel).toBe(level);
      // The Flipt flag key is the contract with flag state.
      expect(flagVariant).toHaveBeenCalledWith('trainingStudioDatasetRatingV2', user);
      const read = await rating.read(['good', 'junk', 'other', 'missing']);
      expect([...read.keys()]).toEqual(['good']);
    }
  );
});

describe('ratings written before the move to the cache cluster', () => {
  it('pins the end of the system Redis fallback', () => {
    expect(DATASET_RATING_SYS_FALLBACK_UNTIL.toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });

  it('🔴 a rating only system Redis holds is still read; the cluster copy wins when both do', async () => {
    flag.variant = 'S2';
    store.set('sysrating:radio-alpha:m2:old', { mature: true });
    store.set('sysrating:radio-alpha:m2:both', { mature: true });
    store.set('rating:radio-alpha:m2:both', { mature: false });
    store.set('rating:radio-alpha:m2:new', { mature: false });
    // Another level's verdict is not read through the fallback either.
    store.set('sysrating:radio-alpha:m3:other', { mature: true });
    const read = await (await datasetRatingFor(user))!.read(['old', 'both', 'new', 'other']);
    expect(Object.fromEntries(read)).toEqual({
      old: { mature: true },
      both: { mature: false },
      new: { mature: false },
    });
  });

  it('🔴 a new rating is written to the cache cluster only', async () => {
    const rate = vi.fn(async () => ({ rating: { mature: false } }));
    await runRatingJob(client, ['a.png'], rate);
    expect(store.get('rating:radio-alpha:m1:a.png')).toEqual({ mature: false });
    expect(store.has('sysrating:radio-alpha:m1:a.png')).toBe(false);
  });

  it('🔴 a send is marked on the cache cluster', async () => {
    const rate = vi.fn(async () => ({ rating: null }));
    await runRatingJob(client, ['a.png'], rate);
    expect(rate).toHaveBeenCalledTimes(1);
    expect(store.get('sent:radio-alpha:m1:a.png')).toBe('1');
  });
});

describe('one rating call', () => {
  it("scans the URL the user's token minted on the main app's free path, never with the user's token", async () => {
    scan.mockResolvedValueOnce(true);
    const { signal } = new AbortController();
    expect(await rateImage(client, 'blob-1.png', signal)).toEqual({ rating: { mature: true } });
    expect(refresh.mock.calls[0]![0]).toMatchObject({
      client: client.client,
      path: { blobId: 'blob-1.png' },
      signal,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://civitai.test/api/training-studio/dataset-rating');
    expect(init.headers).toMatchObject({ cookie: 'session=1' });
    expect(JSON.parse(String(init.body))).toEqual({
      items: [{ key: 'blob-1.png', mediaUrl: signedUrl('blob-1.png') }],
      matureLevel: 1,
    });
    // A scan submitted with the user's own token is charged to them.
    expect(invokeScan).not.toHaveBeenCalled();
  });

  it('keeps only the mature bit, whatever else an answer carries', async () => {
    scan.mockResolvedValueOnce(
      Response.json({
        results: [{ key: 'blob-2.png', mature: true, restricted: true, label: 'extra' }],
      })
    );
    const { signal } = new AbortController();
    expect(await rateImage(client, 'blob-2.png', signal)).toStrictEqual({
      rating: { mature: true },
    });
  });

  it.each([
    ['no verdict (null)', null],
    ['a verdict that is not a boolean', 'true'],
    ['a level instead of a verdict', 3],
  ])('%s is no rating', async (_name, verdict) => {
    scan.mockResolvedValueOnce(verdict);
    expect((await rateImage(client, 'b.png', new AbortController().signal)).rating).toBeNull();
  });

  it.each(['x@other', 'urn:air:x', 'a/b', 'a b', ''])(
    'an id that is not a plain blob key (%j) is never sent',
    async (id) => {
      expect((await rateImage(client, id, new AbortController().signal)).rating).toBeNull();
      expect(refresh).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("a blob the user's token can't refresh is never sent to the main app", async () => {
    refresh.mockResolvedValueOnce({ data: undefined, error: { status: 404 } });
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
      notSent: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the main app's 429 is no rating, carrying Retry-After", async () => {
    scan.mockResolvedValueOnce(refused(429, '3'));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
      limited: true,
      retryAfterMs: 3000,
      notSent: true,
    });
  });

  it("the main app's 429 without Retry-After pauses past the job's deadline", async () => {
    scan.mockResolvedValueOnce(refused(429));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toMatchObject({
      limited: true,
      retryAfterMs: 60_000,
    });
  });

  it('an answer without the requested image is no rating, though it may have reached the rater', async () => {
    scan.mockResolvedValueOnce(Response.json({ results: [{ key: 'other.png', mature: false }] }));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
    });
  });

  it('an answer from a main app that predates the bit is refused, so the marker is released', async () => {
    scan.mockResolvedValueOnce(
      Response.json({ results: [{ key: 'b.png', output: { ratingV2: { status: 'ok' } } }] })
    );
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
      notSent: true,
    });
  });

  it("the main app's refusal is no rating, and nothing reached the rater", async () => {
    scan.mockResolvedValueOnce(refused(400));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
      notSent: true,
    });
  });

  it('a 5xx may have reached the rater', async () => {
    scan.mockResolvedValueOnce(refused(502));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
    });
  });

  it('a presign that throws is no rating, and nothing reached the rater', async () => {
    refresh.mockRejectedValueOnce(new Error('aborted'));
    expect(await rateImage(client, 'b.png', new AbortController().signal)).toEqual({
      rating: null,
      notSent: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a thrown call is no rating', async () => {
    scan.mockRejectedValueOnce(new Error('socket hang up'));
    expect((await rateImage(client, 'b.png', new AbortController().signal)).rating).toBeNull();
  });
});

describe('the rating job', () => {
  it('stores each OK rating and leaves the rest unrated', async () => {
    const rate = vi.fn(async (_c: unknown, key: string) =>
      key === 'bad.png' ? { rating: null } : { rating: { mature: false } }
    );
    const summary = await runRatingJob(client, ['a.png', 'bad.png', 'c.png'], rate);
    expect(summary).toMatchObject({
      images: 3,
      calls: 3,
      rated: 2,
      fallbacks: 1,
      deadlineHit: false,
    });
    expect(store.get('rating:radio-alpha:m1:a.png')).toEqual({ mature: false });
    expect(store.has('rating:radio-alpha:m1:bad.png')).toBe(false);
  });

  it('sends only images to the rater, counting the rest as skipped', async () => {
    const rate = vi.fn(async (_c: unknown, _key: string) => ({ rating: { mature: false } }));
    const summary = await runRatingJob(
      client,
      ['voice.wav', 'clip.mp4', 'Photo.JPG', 'noextension', 'pic.webp'],
      rate
    );
    expect(rate.mock.calls.map(([, key]) => key)).toEqual(['Photo.JPG', 'pic.webp']);
    expect(summary).toMatchObject({ images: 5, skipped: 3, calls: 2, rated: 2, fallbacks: 0 });
  });

  it('a blob sent once is not sent again by a later job while its marker stands, whatever came back', async () => {
    const rate = vi.fn(async () => ({ rating: null }));
    await runRatingJob(client, ['a.png', 'b.png'], rate);
    const again = await runRatingJob(client, ['a.png', 'b.png'], rate);
    expect(rate).toHaveBeenCalledTimes(2);
    expect(again).toMatchObject({ calls: 0, alreadySent: 2, rated: 0 });
  });

  it('a blob nothing reached the rater with may be sent again', async () => {
    const rate = vi.fn(async () => ({ rating: null, notSent: true as const }));
    await runRatingJob(client, ['a.png'], rate);
    const again = await runRatingJob(client, ['a.png'], rate);
    expect(rate).toHaveBeenCalledTimes(2);
    expect(again).toMatchObject({ calls: 1, alreadySent: 0 });
  });

  it('🔴 a send with no verdict is retried after 10 minutes, doubling per try, never past 7 days', async () => {
    const rate = vi.fn(async () => ({ rating: null }));
    const marker = 'sent:radio-alpha:m1:a.png';
    const ttls: (number | undefined)[] = [];
    for (let i = 0; i < 12; i++) {
      await runRatingJob(client, ['a.png'], rate);
      ttls.push(expiries.get(marker));
      store.delete(marker); // the marker expires
    }
    expect(rate).toHaveBeenCalledTimes(12);
    expect(ttls.slice(0, 4)).toEqual([600, 1200, 2400, 4800]);
    expect(ttls.at(-1)).toBe(7 * 24 * 60 * 60);
  });

  it('a send that reached nothing leaves no retry count behind', async () => {
    const rate = vi.fn(async () => ({ rating: null, notSent: true as const }));
    await runRatingJob(client, ['a.png'], rate);
    expect(store.has('sent:radio-alpha:m1:a.png:tries')).toBe(false);
  });

  it('stops at the deadline, leaving unreached images unrated', async () => {
    // Each call hangs until the job's deadline aborts it.
    const rate = vi.fn(
      (_c: unknown, _k: string, signal: AbortSignal) =>
        new Promise<{ rating: null }>((resolve) => {
          // Already past the deadline: answer at once, so a loop that ignores it fails on the count.
          if (signal.aborted) return resolve({ rating: null });
          signal.addEventListener('abort', () => resolve({ rating: null }));
        })
    );
    const keys = Array.from({ length: 50 }, (_, i) => `k${i}.png`);
    const summary = await runRatingJob(client, keys, rate, 30);
    expect(summary.deadlineHit).toBe(true);
    expect(summary.calls).toBeLessThan(5);
    expect(summary.rated).toBe(0);
    expect([...store.keys()].filter((k) => k.startsWith('rating:'))).toEqual([]);
  });

  it('pauses on a 429 instead of hammering the rater', async () => {
    const rate = vi.fn(async () => ({ rating: null, limited: true, retryAfterMs: 10_000 }));
    const keys = Array.from({ length: 50 }, (_, i) => `k${i}.png`);
    const summary = await runRatingJob(client, keys, rate, 50);
    // Both workers' first calls, then the pause outlasts the deadline.
    expect(rate.mock.calls.length).toBeLessThanOrEqual(2);
    expect(summary).toMatchObject({ rateLimited: rate.mock.calls.length, deadlineHit: true });
  });
});

describe('starting a job', () => {
  /** A scan that holds each call until `release` is called for its key. */
  const heldScans = () => {
    const held = new Map<string, () => void>();
    scan.mockImplementation(
      (item: { key: string }) => new Promise((resolve) => held.set(item.key, () => resolve(false)))
    );
    return (key: string) => held.get(key)!();
  };
  const scannedKeys = () => scan.mock.calls.map((c) => (c[0] as { key: string }).key);

  it('an image uploaded while a job runs is rated by one more job when it ends', async () => {
    const release = heldScans();
    warmDatasetRating('t', 9, 1, ['a.png'], 'c');
    await vi.waitFor(() => expect(scannedKeys()).toEqual(['a.png']));
    warmDatasetRating('t', 9, 1, ['a.png', 'b.png'], 'c');
    await new Promise((r) => setTimeout(r, 20));
    // Not alongside the running job: one job per user at a time.
    expect(scannedKeys()).toEqual(['a.png']);
    release('a.png');
    await vi.waitFor(() => expect(scannedKeys()).toEqual(['a.png', 'b.png']));
    release('b.png');
    await vi.waitFor(() =>
      expect(store.get('rating:radio-alpha:m1:b.png')).toEqual({ mature: false })
    );
  });

  it('a flood of calls during a job yields one rerun, with the latest images, and no more', async () => {
    const jobsDone = () =>
      axiomLog.mock.calls.filter(([d]) => d.message === 'dataset rating job').length;
    axiomLog.mockClear();
    const release = heldScans();
    warmDatasetRating('t', 10, 1, ['a.png'], 'c');
    await vi.waitFor(() => expect(scannedKeys()).toEqual(['a.png']));
    for (const keys of [['b.png'], ['b.png', 'c.png'], ['d.png']])
      warmDatasetRating('t', 10, 1, keys, 'c');
    release('a.png');
    await vi.waitFor(() => expect(scannedKeys()).toEqual(['a.png', 'd.png']));
    // A call during the rerun is not kept: the next look asks again.
    warmDatasetRating('t', 10, 1, ['e.png'], 'c');
    release('d.png');
    await vi.waitFor(() => expect(jobsDone()).toBe(2));
    // The rerun's log is written before it ends: one macrotask lets its finally run.
    await new Promise((r) => setTimeout(r, 0));
    // Once the rerun is over, a new look starts a job again, and nothing ran e.png in between.
    warmDatasetRating('t', 10, 1, ['f.png'], 'c');
    await vi.waitFor(() => expect(scannedKeys()).toContain('f.png'));
    expect(scannedKeys()).toEqual(['a.png', 'd.png', 'f.png']);
    release('f.png');
    await vi.waitFor(() => expect(jobsDone()).toBe(3));
  });

  it('a later view after a call that reached the rater and failed sends nothing again', async () => {
    scan.mockResolvedValue(refused(502));
    warmDatasetRating('t', 16, 1, ['a.png'], 'c');
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    expect(store.has('sent:radio-alpha:m1:a.png')).toBe(true);
    // Another user's view of the same blob, so this user's running job can't be what stops it.
    warmDatasetRating('t', 19, 1, ['a.png'], 'c');
    await new Promise((r) => setTimeout(r, 20));
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('an image already sent takes no allowance slot from one that was not', async () => {
    // One send left today, and the first image of the dataset was sent before.
    await claimDaily('calls', 21, DATASET_RATING_DAILY_CALLS - 1);
    store.set('sent:radio-alpha:m1:a.png', '1');
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 21, 1, ['a.png', 'b.png'], 'c');
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    expect(scan.mock.calls[0]![0].key).toBe('b.png');
  });

  it('a view of an already-rated dataset, which has no unrated keys, makes 0 rate calls', async () => {
    warmDatasetRating('t', 17, 1, [], 'c');
    await new Promise((r) => setTimeout(r, 20));
    expect(refresh).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('with no session to call the main app with, rates nothing', async () => {
    warmDatasetRating('t', 18, 1, ['a.png'], null);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('carrying on a job that ran out of time', () => {
  // Each rating answers after 20ms and a job has 30ms, so a job rates about 2 images per worker.
  const SLOW_MS = 20;
  const DEADLINE_MS = 30;
  /** `onFirst` runs as the first rating call is made, while that first job still runs. */
  const slowScans = (onFirst?: () => void) =>
    scan.mockImplementation(() => {
      if (scan.mock.calls.length === 1) onFirst?.();
      return new Promise((r) => setTimeout(() => r(false), SLOW_MS));
    });
  const scannedKeys = () => scan.mock.calls.map((c) => (c[0] as { key: string }).key);
  const jobLogs = () =>
    axiomLog.mock.calls
      .map(([d]) => d as { message?: string; payload?: { continuation?: boolean } })
      .filter((d) => d.message === 'dataset rating job');
  const keys = (n: number) => Array.from({ length: n }, (_, i) => `k${i}.png`);
  const rated = (ks: string[]) => ks.filter((k) => store.has(`rating:radio-alpha:m1:${k}`));
  const settle = () => new Promise((r) => setTimeout(r, 150));

  beforeEach(() => axiomLog.mockClear());

  it('🔴 rates the images the first job did not reach, without waiting for the next look', async () => {
    slowScans();
    const dataset = keys(6);
    warmDatasetRating('t', 60, 1, dataset, 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(rated(dataset)).toEqual(dataset));
    await settle();
    expect(jobLogs().length).toBeGreaterThan(1);
    // No image is sent twice.
    expect(scannedKeys().sort()).toEqual([...dataset].sort());
  });

  it('🔴 a call during a continuation is rated after it, not dropped', async () => {
    slowScans();
    warmDatasetRating('t', 61, 1, keys(40), 'c', DEADLINE_MS);
    await vi.waitFor(() =>
      expect(jobLogs().some((d) => d.payload?.continuation === false)).toBe(true)
    );
    // The continuation is running now; newer images arrive.
    warmDatasetRating('t', 61, 1, ['new.png'], 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(rated(['new.png'])).toEqual(['new.png']));
    await settle();
    // Never alongside another job of the user's: one job runs at a time.
    expect(scannedKeys().filter((k) => k === 'new.png')).toHaveLength(1);
  });

  it('🔴 takes no continuation when the deadline only cut short calls already in flight', async () => {
    // k0 is rated at once; the other two are started and answer past the deadline.
    scan.mockImplementation((item: { key: string }) =>
      item.key === 'k0.png'
        ? Promise.resolve(false)
        : new Promise((r) => setTimeout(() => r(refused(502)), 60))
    );
    warmDatasetRating('t', 68, 1, keys(3), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
    await settle();
    expect(jobLogs()).toHaveLength(1);
    expect(store.has('daily:continuations:68')).toBe(false);
  });

  it('🔴 stops after 3 continuations in a one-hour window', async () => {
    slowScans();
    warmDatasetRating('t', 62, 1, keys(60), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(4));
    await settle();
    expect(jobLogs().map((d) => d.payload?.continuation)).toEqual([false, true, true, true]);
    expect(expiries.get('daily:continuations:62')).toBe(60 * 60);
  });

  it('a job that finishes inside its deadline takes no continuation', async () => {
    slowScans();
    warmDatasetRating('t', 69, 1, keys(2), 'c', 1000);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
    await settle();
    expect(jobLogs()).toHaveLength(1);
    expect(store.has('daily:continuations:69')).toBe(false);
  });

  it('a call kept during the first job runs next, and takes no continuation slot', async () => {
    slowScans(() => warmDatasetRating('t', 70, 1, ['new.png'], 'c', DEADLINE_MS));
    warmDatasetRating('t', 70, 1, keys(20), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(rated(['new.png'])).toEqual(['new.png']));
    await settle();
    expect(store.has('daily:continuations:70')).toBe(false);
  });

  it('🔴 the rerun of a kept call ends the chain, even when it runs out of time', async () => {
    const kept = Array.from({ length: 20 }, (_, i) => `new${i}.png`);
    slowScans(() => warmDatasetRating('t', 71, 1, kept, 'c', DEADLINE_MS));
    warmDatasetRating('t', 71, 1, keys(20), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(2));
    await settle();
    expect(jobLogs()).toHaveLength(2);
    expect(store.has('daily:continuations:71')).toBe(false);
  });

  it('🔴 takes no continuation while the pod waits out the all-users limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Before every other test's clock, so the pause it leaves behind has ended for them.
      vi.setSystemTime(new Date('1999-01-01T00:00:00Z'));
      scan.mockImplementation(async (item: { key: string }) =>
        ['k0.png', 'k1.png'].includes(item.key)
          ? false
          : Response.json({ global: true }, { status: 429, headers: { 'retry-after': '60' } })
      );
      warmDatasetRating('t', 71, 1, keys(6), 'c', DEADLINE_MS);
      await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
      await settle();
      expect(jobLogs()).toHaveLength(1);
      expect(store.has('daily:continuations:71')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('🔴 the hourly cap is held in Redis, so continuations another pod started count', async () => {
    store.set('daily:continuations:63', 3);
    slowScans();
    warmDatasetRating('t', 63, 1, keys(8), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
    await settle();
    expect(jobLogs()).toHaveLength(1);
  });

  it('takes no continuation when Redis is down', async () => {
    slowScans(() => (redisDown.value = true));
    warmDatasetRating('t', 64, 1, keys(8), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
    await settle();
    expect(jobLogs().filter((d) => d.payload?.continuation)).toEqual([]);
  });

  it('🔴 never sends an image that was rated after the first job started', async () => {
    // Rated elsewhere (another pod's job, or before the move) with no sent marker here.
    slowScans(() => store.set('rating:radio-alpha:m1:k7.png', { mature: true }));
    const dataset = keys(8);
    warmDatasetRating('t', 65, 1, dataset, 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(rated(dataset)).toEqual(dataset));
    await settle();
    expect(scannedKeys()).not.toContain('k7.png');
    expect(store.get('rating:radio-alpha:m1:k7.png')).toEqual({ mature: true });
  });

  it('🔴 never passes the daily cap', async () => {
    await claimDaily('calls', 66, DATASET_RATING_DAILY_CALLS - 5);
    slowScans();
    warmDatasetRating('t', 66, 1, keys(20), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(5));
    await settle();
    expect(scan).toHaveBeenCalledTimes(5);
    const day = new Date().toISOString().slice(0, 10);
    expect(store.get(`daily:calls:66:${day}`)).toBe(DATASET_RATING_DAILY_CALLS);
  });

  it('does not carry on a job that rated nothing', async () => {
    scan.mockImplementation(() => new Promise((r) => setTimeout(() => r(refused(502)), SLOW_MS)));
    warmDatasetRating('t', 67, 1, keys(8), 'c', DEADLINE_MS);
    await vi.waitFor(() => expect(jobLogs()).toHaveLength(1));
    await settle();
    expect(jobLogs()).toHaveLength(1);
    expect(store.has('daily:continuations:67')).toBe(false);
  });
});

describe('the daily allowance', () => {
  it('grants up to the cap across calls, then none', async () => {
    expect(await claimDaily('calls', 3, DATASET_RATING_DAILY_CALLS - 10)).toBe(
      DATASET_RATING_DAILY_CALLS - 10
    );
    expect(await claimDaily('calls', 3, 25)).toBe(10);
    expect(await claimDaily('calls', 3, 1)).toBe(0);
    // Another user's allowance is their own.
    expect(await claimDaily('calls', 4, 5)).toBe(5);
  });

  it('grants nothing when Redis is down', async () => {
    redisDown.value = true;
    expect(await claimDaily('lookups', 3, 1)).toBe(0);
  });

  it('a give-back that lands after the count was evicted leaves it at zero, never below', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const { granted, giveBack } = await claimDailyReturnable('lookups', 5, 4);
    expect(granted).toBe(4);
    store.delete(`daily:lookups:5:${day}`);
    await giveBack(3);
    expect(store.get(`daily:lookups:5:${day}`)).toBe(0);
  });

  it('claims allowance only for the images in a dataset', async () => {
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 14, 1, ['a.wav', 'b.mp4', 'c.png'], 'c');
    await vi.waitFor(() =>
      expect(store.get('rating:radio-alpha:m1:c.png')).toEqual({ mature: false })
    );
    expect(scan).toHaveBeenCalledTimes(1);
    const day = new Date().toISOString().slice(0, 10);
    expect(store.get(`daily:calls:14:${day}`)).toBe(1);
  });

  it('a job over the allowance rates only what was granted', async () => {
    await claimDaily('calls', 11, DATASET_RATING_DAILY_CALLS - 1);
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 11, 1, ['a.png', 'b.png', 'c.png'], 'c');
    await vi.waitFor(() =>
      expect(store.get('rating:radio-alpha:m1:a.png')).toEqual({ mature: false })
    );
    expect(scan).toHaveBeenCalledTimes(1);
  });
});

// Axiom drops a top-level key that isn't a field on this dataset, so these counters must ride in payload.
const PAYLOAD_ONLY = [
  'notSent',
  'rated',
  'fallbacks',
  'rateLimited',
  'deadlineHit',
  'overDailyCap',
  'unrated',
];
const loggedAs = (message: string) =>
  axiomLog.mock.calls.map(([d]) => d as Record<string, unknown>).find((d) => d.message === message);

describe('what reaches Axiom', () => {
  it('the job logs its counters in payload, counts only', async () => {
    axiomLog.mockClear();
    await claimDaily('calls', 12, DATASET_RATING_DAILY_CALLS - 1);
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 12, 1, ['a.png', 'b.png', 'c.png', 'notes.txt'], 'c');
    await vi.waitFor(() => expect(loggedAs('dataset rating job')).toBeDefined());
    const log = loggedAs('dataset rating job')!;
    for (const key of PAYLOAD_ONLY) expect(log).not.toHaveProperty(key);
    expect(log).toMatchObject({ images: 4, skipped: 1, calls: 1 });
    expect(log.payload).toEqual({
      alreadySent: 0,
      alreadyRated: 0,
      rerun: false,
      continuation: false,
      notSent: 0,
      rated: 1,
      fallbacks: 0,
      rateLimited: 0,
      deadlineHit: false,
      overDailyCap: 2,
    });
  });

  it('the submit logs its counts in payload, never the unrated ids', () => {
    axiomLog.mockClear();
    logSubmitMatureCount(7, {
      images: 5,
      mature: 2,
      failed: 1,
      rated: 2,
      unratedKeys: ['secretblob1', 'secretblob2'],
      verdicts: { x: true },
      levels: { x: 'R' },
      v2NotMatureUploadMature: 1,
      v2MatureUploadNotMature: 0,
    });
    const log = loggedAs('submit mature count')!;
    for (const key of PAYLOAD_ONLY) expect(log).not.toHaveProperty(key);
    expect(log).toMatchObject({ userId: 7, images: 5, failed: 1 });
    expect(log.payload).toEqual({
      mature: 2,
      rated: 2,
      unrated: 2,
      v2NotMatureUploadMature: 1,
      v2MatureUploadNotMature: 0,
    });
    expect(JSON.stringify(log)).not.toMatch(/secretblob|verdicts|levels/);
  });

  it("the submit logs whether Start now skipped the wait, and the job and submit share the dataset's id", async () => {
    axiomLog.mockClear();
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 13, 1, ['a.png'], 'c', undefined, 'ref-1');
    await vi.waitFor(() => expect(loggedAs('dataset rating job')).toBeDefined());
    expect((loggedAs('dataset rating job')!.payload as Record<string, unknown>).datasetRef).toBe(
      'ref-1'
    );
    logSubmitMatureCount(
      13,
      {
        images: 3,
        mature: 0,
        failed: 0,
        rated: 1,
        unratedKeys: ['b', 'c'],
        verdicts: {},
        levels: {},
        v2NotMatureUploadMature: 0,
        v2MatureUploadNotMature: 0,
      },
      { datasetRef: 'ref-1', rating: { state: 'rating', startNow: true, unrated: 2 } }
    );
    expect(loggedAs('submit mature count')!.payload).toMatchObject({
      datasetRef: 'ref-1',
      reviewRating: 'rating',
      startNow: true,
      reviewUnrated: 2,
    });
  });
});

it('gives back the allowance for images a job did not reach', async () => {
  // Each call fails after the deadline, so each worker makes one call and the rest go unreached.
  scan.mockImplementation(() => new Promise((r) => setTimeout(() => r(refused(502)), 50)));
  warmDatasetRating('t', 12, 1, ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'], 'c', 30);
  const day = new Date().toISOString().slice(0, 10);
  await vi.waitFor(() => expect(store.get(`daily:calls:12:${day}`)).toBe(2));
});

it('gives back the allowance for a call the main app refused, since nothing was rated', async () => {
  scan.mockImplementation(async () => refused(429, '60'));
  warmDatasetRating('t', 14, 1, ['a.png', 'b.png', 'c.png'], 'c', 30);
  const day = new Date().toISOString().slice(0, 10);
  await vi.waitFor(() => expect(scan).toHaveBeenCalled());
  await vi.waitFor(() => expect(store.get(`daily:calls:14:${day}`)).toBe(0));
});

it('🔴 after the all-users limit refuses, the pod sends nothing for any user until the pause ends', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    // Before every other test's clock, so the pause it leaves behind has ended for them.
    vi.setSystemTime(new Date('2000-01-01T00:00:00Z'));
    scan.mockImplementation(async () =>
      Response.json({ global: true }, { status: 429, headers: { 'retry-after': '18000' } })
    );
    warmDatasetRating('t', 30, 1, ['a.png'], 'c', 30);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(axiomLog.mock.calls.some(([d]) => (d as { userId?: number }).userId === 30)).toBe(true)
    );
    // Another user's look within the pause sends nothing.
    warmDatasetRating('t', 31, 1, ['b.png'], 'c', 30);
    await new Promise((r) => setTimeout(r, 20));
    expect(scan).toHaveBeenCalledTimes(1);
    // The pod pauses for at most 5 minutes, however long the window has left.
    vi.setSystemTime(new Date('2000-01-01T00:05:01Z'));
    scan.mockResolvedValue(false);
    warmDatasetRating('t', 31, 1, ['b.png'], 'c', 30);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
  } finally {
    vi.useRealTimers();
  }
});

describe('whether rating is paused', () => {
  it("is paused once the user's sends for today are spent, and only for that user", async () => {
    expect(await ratingPaused(40)).toBe(false);
    await claimDaily('calls', 40, DATASET_RATING_DAILY_CALLS - 1);
    expect(await ratingPaused(40)).toBe(false);
    await claimDaily('calls', 40, 1);
    expect(await ratingPaused(40)).toBe(true);
    expect(await ratingPaused(41)).toBe(false);
  });

  it("is not paused while the job that took the day's last sends is still sending them", async () => {
    await claimDaily('calls', 45, DATASET_RATING_DAILY_CALLS - 1);
    let release!: () => void;
    scan.mockImplementation(() => new Promise((r) => (release = () => r(false))));
    warmDatasetRating('t', 45, 1, ['a.png'], 'c');
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    expect(await ratingPaused(45)).toBe(false);
    release();
    await vi.waitFor(() =>
      expect(store.get('rating:radio-alpha:m1:a.png')).toEqual({ mature: false })
    );
    await vi.waitFor(async () => expect(await ratingPaused(45)).toBe(true));
  });

  it('reads as not paused when Redis is down', async () => {
    await claimDaily('calls', 42, DATASET_RATING_DAILY_CALLS);
    redisDown.value = true;
    expect(await ratingPaused(42)).toBe(false);
  });

  it('is paused for every user while the pod waits out the all-users limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Before every other test's clock, so the pause it leaves behind has ended for them.
      vi.setSystemTime(new Date('2001-01-01T00:00:00Z'));
      scan.mockImplementation(async () =>
        Response.json({ global: true }, { status: 429, headers: { 'retry-after': '60' } })
      );
      warmDatasetRating('t', 43, 1, ['a.png'], 'c', 30);
      await vi.waitFor(() =>
        expect(axiomLog.mock.calls.some(([d]) => (d as { userId?: number }).userId === 43)).toBe(
          true
        )
      );
      expect(await ratingPaused(44)).toBe(true);
      vi.setSystemTime(new Date('2001-01-01T00:01:01Z'));
      expect(await ratingPaused(44)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('gives the allowance back to the day it was claimed on, across UTC midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-12T23:59:59.900Z'));
    // The first call lands after midnight; every call is rate-limited past the deadline.
    scan.mockImplementation(async () => {
      await Promise.resolve(); // both workers have made their call by now
      vi.setSystemTime(new Date('2026-11-13T00:00:00.100Z'));
      return refused(429, '60');
    });
    warmDatasetRating('t', 13, 1, ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'], 'c', 30);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.get('daily:calls:13:2026-11-12')).toBe(0));
    expect(store.has('daily:calls:13:2026-11-13')).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
