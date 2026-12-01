import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// The guard's contract, without its env-driven deadline and breaker: a failed write resolves false.
vi.mock('~/server/redis/cluster-cache-guard', () => ({
  clusterCacheGuard: {
    call: (_: string, op: () => Promise<unknown>) => op(),
    readOr: (_: string, op: () => Promise<unknown>, fallback: unknown) =>
      op().catch(() => fallback),
    writeBestEffort: (_: string, op: () => Promise<unknown>) =>
      op().then(
        () => true,
        () => false
      ),
  },
}));

// The replica the candidate list is read from: an in-memory PGlite.
const replica = vi.hoisted(() => ({ pg: undefined as PGlite | undefined }));
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  return { loadKyselyDb: async () => ({ kyselyRead: pgliteKysely(() => replica.pg!) }) };
});

import { jobsArrayEntries } from './run-jobs-array';
import { modelFeedCacheWritersJob } from '~/server/jobs/model-feed-cache-writers';
import { modelFeedCacheWriteCounter } from '~/server/prom/model-feed-cache-writers.metrics';
import {
  getPersonalLeadModelIds,
  refreshPersonalLeadCandidates,
} from '~/server/services/model.service';
import {
  getNewCreatorBoardId,
  getNewCreatorUserIds,
  MODEL_NEW_CREATOR_BOARDS,
  refreshModelNewCreatorBoard,
} from '~/server/services/new-creators.service';
import { DomainColor } from '~/shared/utils/prisma/enums';

/**
 * The `model-feed-cache-writers` job runs beside Node's on-demand writers of the same keys, and must
 * write exactly what they write. Each case drives the EXISTING writer (a Node read that misses) and
 * the job's writer against the same data, and pins both writes, and the refresh lock each took, to
 * the same literal expectations. The literals are the Go feed service's reader's contract.
 */

const packedSet = redisMock.redis.packed.set;
const packedGet = redisMock.redis.packed.get;
const lock = redisMock.redis.setNxKeepTtlWithEx;
const del = redisMock.redis.del;

const now = Date.now();
const ago = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

const CANDIDATES_KEY = 'packed:caches:personal-hot-lead-candidates';
const BOARD_KEY = 'packed:caches:new-creators:new_creators';
const RED_BOARD_KEY = 'packed:caches:new-creators:new_creators-red';

type SetCall = [string, { data: unknown; cachedAt: number }, { EX: number }, unknown?];
const setsFor = (key: string) =>
  (packedSet.mock.calls as unknown as SetCall[]).filter(([k]) => k === key);

beforeAll(async () => {
  replica.pg = new PGlite();
  await replica.pg.exec(`
    CREATE TABLE "ModelMetric" (
      "modelId" int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL,
      "lastVersionAt" timestamp(3), "hotScore" int
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL, availability text NOT NULL,
      "publishedAt" timestamp(3), "initialPublishedAt" timestamp(3), "nsfwLevel" int NOT NULL
    );
    INSERT INTO "ModelMetric" VALUES
      (31, 70, 'Published', '${ago(1)}', 900),
      (32, 71, 'Published', '${ago(2)}', 950),
      (33, 72, 'Published', '${ago(30)}', 990);
    INSERT INTO "ModelVersion" VALUES
      (3101, 31, 'Published', 'Public', '${ago(1)}', '${ago(1)}', 4),
      (3201, 32, 'Published', 'Public', '${ago(2)}', '${ago(2)}', 1),
      (3301, 33, 'Published', 'Public', '${ago(30)}', '${ago(30)}', 1);
  `);
}, 60_000);
afterAll(() => replica.pg?.close());

beforeEach(() => {
  packedSet.mockReset().mockResolvedValue('OK');
  packedGet.mockReset().mockResolvedValue(null);
  lock.mockReset().mockResolvedValue(true as never);
  del.mockReset().mockResolvedValue(1 as never);
  dbMock.dbRead.keyValue.findUnique.mockReset().mockResolvedValue({ value: '2026-11-29' } as never);
  dbMock.dbRead.$queryRaw.mockReset().mockResolvedValue([{ userId: 7 }, { userId: 3 }] as never);
});

describe('the personal hot-lead candidate list: the job writes what the on-demand refresh writes', () => {
  it('same key, entry, TTL and lock', async () => {
    // The existing writer: a viewer's page-1 lead read that finds no list starts its background
    // refresh (and gives no lead).
    expect(await getPersonalLeadModelIds({ userId: 5, browsingLevel: 1, firstPage: true })).toEqual(
      []
    );
    await vi.waitFor(() => expect(setsFor(CANDIDATES_KEY)).toHaveLength(1));
    const [onDemand] = setsFor(CANDIDATES_KEY);
    const onDemandLock = lock.mock.calls.at(-1);

    packedSet.mockClear();
    lock.mockClear();
    expect(await refreshPersonalLeadCandidates()).toBe('wrote');
    const [job] = setsFor(CANDIDATES_KEY);

    for (const write of [onDemand, job]) {
      expect(write[0]).toBe(CANDIDATES_KEY);
      expect(write[2]).toEqual({ EX: 3600 });
      expect(Object.keys(write[1]).sort()).toEqual(['cachedAt', 'data']);
      expect(
        (write[1].data as { modelId: number; userId: number; versionNsfwLevel: number }[]).map(
          (c) => [c.modelId, c.userId, c.versionNsfwLevel]
        )
      ).toEqual([
        [32, 71, 1],
        [31, 70, 4],
      ]);
    }
    expect(job[1].data).toEqual(onDemand[1].data);
    expect(onDemandLock).toEqual([`cache-lock:${CANDIDATES_KEY}`, '1', 60]);
    expect(lock.mock.calls).toEqual([[`cache-lock:${CANDIDATES_KEY}`, '1', 60]]);
  });

  it('a held lock writes nothing (lock_held); a refused write is write_failed', async () => {
    lock.mockResolvedValue(false as never);
    expect(await refreshPersonalLeadCandidates()).toBe('lock_held');
    expect(setsFor(CANDIDATES_KEY)).toHaveLength(0);

    lock.mockResolvedValue(true as never);
    packedSet.mockRejectedValue(new Error('cluster down'));
    expect(await refreshPersonalLeadCandidates()).toBe('write_failed');
  });
  it('a lock command that throws is lock_failed, not lock_held, and writes nothing', async () => {
    lock.mockRejectedValue(new Error('cluster down'));
    expect(await refreshPersonalLeadCandidates()).toBe('lock_failed');
    expect(lock.mock.calls).toEqual([[`cache-lock:${CANDIDATES_KEY}`, '1', 60]]);
    expect(packedSet).not.toHaveBeenCalled();
  });
});

describe('the models new-creators boards: the job writes what getNewCreatorUserIds writes', () => {
  it('names the boards getNewCreatorBoardId gives for models', () => {
    expect(MODEL_NEW_CREATOR_BOARDS).toEqual([
      getNewCreatorBoardId('models', DomainColor.green),
      getNewCreatorBoardId('models', DomainColor.red),
    ]);
  });

  it.each([
    ['new_creators', DomainColor.green, BOARD_KEY],
    ['new_creators-red', DomainColor.red, RED_BOARD_KEY],
  ] as const)('%s: same key, entry, TTL and lock', async (boardId, domain, key) => {
    // The existing writer: a read that misses refills the entry.
    expect(await getNewCreatorUserIds({ entity: 'models', domain })).toEqual([7, 3]);
    const onDemand = setsFor(key);
    const onDemandLocks = lock.mock.calls.slice();
    const onDemandDels = del.mock.calls.slice();

    packedSet.mockClear();
    lock.mockClear();
    del.mockClear();
    expect(await refreshModelNewCreatorBoard(boardId)).toBe('wrote');
    const job = setsFor(key);

    for (const writes of [onDemand, job]) {
      expect(writes).toHaveLength(1);
      expect(writes[0]).toEqual([
        key,
        { data: [7, 3], cachedAt: expect.any(Number) },
        { EX: 7200 },
        { compress: false, cacheName: undefined },
      ]);
    }
    expect(onDemandLocks).toEqual([[`cache-lock:${key}`, '1', 10]]);
    expect(lock.mock.calls).toEqual([[`cache-lock:${key}`, '1', 10]]);
    expect(onDemandDels).toEqual([[`cache-lock:${key}`]]);
    expect(del.mock.calls).toEqual([[`cache-lock:${key}`]]);
  });

  it('a held lock writes nothing (lock_held); a refused write is write_failed', async () => {
    lock.mockResolvedValue(false as never);
    expect(await refreshModelNewCreatorBoard('new_creators')).toBe('lock_held');
    expect(packedSet).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();

    lock.mockResolvedValue(true as never);
    packedSet.mockRejectedValue(new Error('cluster down'));
    expect(await refreshModelNewCreatorBoard('new_creators')).toBe('write_failed');
  });
  it('a lock command that throws is lock_failed, not lock_held, and reads and writes nothing', async () => {
    lock.mockRejectedValue(new Error('cluster down'));
    expect(await refreshModelNewCreatorBoard('new_creators')).toBe('lock_failed');
    expect(lock.mock.calls).toEqual([[`cache-lock:${BOARD_KEY}`, '1', 10]]);
    expect(packedSet).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
  });
});

async function counts() {
  const { values } = await modelFeedCacheWriteCounter.get();
  return Object.fromEntries(values.map((v) => [`${v.labels.key}|${v.labels.outcome}`, v.value]));
}

describe('the job counts each key by outcome', () => {
  it('is scheduled every 3 minutes, from the run-jobs list the scheduler reads', () => {
    expect(modelFeedCacheWritersJob.cron).toBe('*/3 * * * *');
    expect(modelFeedCacheWritersJob.name).toBe('model-feed-cache-writers');
    expect(jobsArrayEntries()).toContain('modelFeedCacheWritersJob');
  });

  it('wrote on every key, then lock_held, write_failed and error each where it happened', async () => {
    const before = await counts();
    const delta = async () => {
      const after = await counts();
      return Object.fromEntries(
        Object.entries(after)
          .map(([k, v]) => [k, v - (before[k] ?? 0)])
          .filter(([, v]) => v !== 0)
      );
    };

    await modelFeedCacheWritersJob.run({}).result;
    expect(await delta()).toEqual({
      'personal-hot-lead-candidates|wrote': 1,
      'new-creators:new_creators|wrote': 1,
      'new-creators:new_creators-red|wrote': 1,
    });

    // The candidate lock held, the sfw board's write refused, the red board's read failing.
    lock.mockImplementation((async (k: string) => !k.endsWith('candidates')) as never);
    packedSet.mockImplementation((async (k: string) => {
      if (k === BOARD_KEY) throw new Error('cluster down');
      return 'OK';
    }) as never);
    dbMock.dbRead.$queryRaw
      .mockResolvedValueOnce([{ userId: 7 }] as never)
      .mockRejectedValueOnce(new Error('replica down') as never);
    await expect(modelFeedCacheWritersJob.run({}).result).rejects.toThrow('replica down');
    expect(await delta()).toEqual({
      'personal-hot-lead-candidates|wrote': 1,
      'personal-hot-lead-candidates|lock_held': 1,
      'new-creators:new_creators|wrote': 1,
      'new-creators:new_creators|write_failed': 1,
      'new-creators:new_creators-red|wrote': 1,
      'new-creators:new_creators-red|error': 1,
    });
  });

  it('a cache-cluster outage on the lock counts lock_failed on every key (seeded at 0), and the run succeeds', async () => {
    const before = await counts();
    for (const key of [
      'personal-hot-lead-candidates',
      'new-creators:new_creators',
      'new-creators:new_creators-red',
    ])
      expect(before[`${key}|lock_failed`]).toBeGreaterThanOrEqual(0);
    lock.mockRejectedValue(new Error('cluster down'));
    await modelFeedCacheWritersJob.run({}).result;
    const after = await counts();
    const delta = Object.fromEntries(
      Object.entries(after)
        .map(([k, v]) => [k, v - (before[k] ?? 0)])
        .filter(([, v]) => v !== 0)
    );
    expect(delta).toEqual({
      'personal-hot-lead-candidates|lock_failed': 1,
      'new-creators:new_creators|lock_failed': 1,
      'new-creators:new_creators-red|lock_failed': 1,
    });
    expect(packedSet).not.toHaveBeenCalled();
  });
});
