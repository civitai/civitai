import { beforeEach, describe, expect, it, vi } from 'vitest';

const rating = vi.hoisted(() => ({ on: false }));
const countDatasetMature = vi.hoisted(() => vi.fn());
const warmDatasetRating = vi.hoisted(() => vi.fn());
const allowance = vi.hoisted(() => ({ lookups: 1 }));
const paused = vi.hoisted(() => ({ value: false }));
const order = vi.hoisted(() => [] as string[]);

// Empty: the client's dist imports a directory, which Node's ESM loader refuses; the route needs none of it.
vi.mock('@civitai/orchestration-client', () => ({}));
vi.mock('$lib/server/token', () => ({ requireToken: async () => 'token' }));
vi.mock('$lib/server/orchestrator', () => ({ orchestratorClient: () => ({}) }));
vi.mock('$lib/server/dataset-rating', () => ({
  datasetRatingFor: async () =>
    rating.on ? { matureLevel: 1, read: async () => new Map() } : undefined,
  warmDatasetRating: (...args: unknown[]) => {
    order.push('warm');
    return warmDatasetRating(...args);
  },
  claimDaily: async () => allowance.lookups,
  ratingPaused: async () => {
    order.push('paused');
    return paused.value;
  },
}));
vi.mock('$lib/train-core', () => ({
  countDatasetMature: (...args: unknown[]) => countDatasetMature(...args),
}));

const { POST } = await import('./+server');
const { datasetLogRef } = await import('$lib/server/dataset-ref');

const post = (body: unknown) =>
  POST({
    locals: { user: { id: 1 } },
    request: new Request('http://x/api/dataset-rating', {
      method: 'POST',
      headers: { cookie: 'session=abc' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof POST>[0]);

beforeEach(() => {
  rating.on = false;
  allowance.lookups = 1;
  paused.value = false;
  order.length = 0;
  countDatasetMature.mockReset();
  warmDatasetRating.mockReset();
});

describe('POST /api/dataset-rating', () => {
  it('off for this user: says so and rates nothing', async () => {
    expect(await (await post({ blobIds: ['a'] })).json()).toEqual({ enabled: false });
    expect(countDatasetMature).not.toHaveBeenCalled();
    expect(warmDatasetRating).not.toHaveBeenCalled();
  });

  it('on: answers the count and starts rating only the readable, unrated blobs', async () => {
    rating.on = true;
    countDatasetMature.mockResolvedValueOnce({
      images: 3,
      mature: 1,
      failed: 0,
      rated: 1,
      unratedKeys: ['b'],
      verdicts: { a: true },
    });
    expect(await (await post({ blobIds: ['a', 'b', 'c'] })).json()).toEqual({
      enabled: true,
      matureCount: 1,
      unrated: 2,
      paused: false,
      verdicts: { a: true },
    });
    expect(warmDatasetRating.mock.calls[0]!.slice(0, 5)).toEqual([
      'token',
      1,
      1,
      ['b'],
      'session=abc',
    ]);
    expect(countDatasetMature.mock.calls[0]![1]).toEqual(['a', 'b', 'c']);
  });

  it('a blob it could not read: Review keeps its own count, the rest still gets rated and shown', async () => {
    rating.on = true;
    countDatasetMature.mockResolvedValueOnce({
      images: 3,
      mature: 0,
      failed: 1,
      rated: 1,
      unratedKeys: ['a'],
      verdicts: { c: false },
    });
    expect(await (await post({ blobIds: ['a', 'b', 'c'] })).json()).toEqual({
      enabled: true,
      matureCount: null,
      unrated: 2,
      paused: false,
      verdicts: { c: false },
    });
    expect(warmDatasetRating.mock.calls[0]!.slice(0, 5)).toEqual([
      'token',
      1,
      1,
      ['a'],
      'session=abc',
    ]);
  });

  it("tags the job with the whole dataset's log id, the one its submit gets", async () => {
    rating.on = true;
    process.env.TRAINING_STUDIO_LOG_REF_SECRET = 'test-secret';
    try {
      countDatasetMature.mockResolvedValueOnce({
        images: 2,
        mature: 0,
        failed: 0,
        rated: 1,
        unratedKeys: ['b'],
        verdicts: { a: false },
      });
      await post({ blobIds: ['a', 'b'] });
      const ref = warmDatasetRating.mock.calls[0]![6];
      expect(ref).toMatch(/^[0-9a-f]{32}$/);
      // The submit counts the same files in its own order.
      expect(ref).toBe(datasetLogRef(['b', 'a']));
      expect(ref).not.toBe(datasetLogRef(['b']));
    } finally {
      delete process.env.TRAINING_STUDIO_LOG_REF_SECRET;
    }
  });

  it('says when the unrated images are not being rated for now, and never for a fully rated dataset', async () => {
    rating.on = true;
    paused.value = true;
    const counted = (rated: number) => ({
      images: 2,
      mature: 0,
      failed: 0,
      rated,
      unratedKeys: rated === 2 ? [] : ['b'],
      verdicts: {},
    });
    countDatasetMature.mockResolvedValueOnce(counted(1));
    expect(await (await post({ blobIds: ['a', 'b'] })).json()).toMatchObject({
      unrated: 1,
      paused: true,
    });
    // Read before the job claims its sends, which would read as the cap spent.
    expect(order).toEqual(['paused', 'warm']);
    countDatasetMature.mockResolvedValueOnce(counted(2));
    expect(await (await post({ blobIds: ['a', 'b'] })).json()).toMatchObject({
      unrated: 0,
      paused: false,
    });
  });

  it("past today's allowance: off, and nothing is looked up", async () => {
    rating.on = true;
    allowance.lookups = 0;
    expect(await (await post({ blobIds: ['a'] })).json()).toEqual({ enabled: false });
    expect(countDatasetMature).not.toHaveBeenCalled();
  });

  it('refuses a body that is not a list of blob ids', async () => {
    rating.on = true;
    await expect(post({ blobIds: [1] })).rejects.toMatchObject({ status: 400 });
    await expect(post({})).rejects.toMatchObject({ status: 400 });
  });
});
