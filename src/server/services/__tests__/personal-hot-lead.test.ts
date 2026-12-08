import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listModelStake,
  listRecentFollows,
  listRecentlyVersionedModels,
} from '@civitai/db-queries/model';
import { redisMock } from '~/__tests__/mocks';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

// The guard's contract, without its env-driven deadline and breaker: a failed read is the fallback.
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

// The replica the candidate refresh reads: a PGlite the refresh tests create.
const replica = vi.hoisted(() => ({ pg: undefined as PGlite | undefined }));
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely: kysely } = await import('~/__tests__/pglite-kysely');
  return { loadKyselyDb: async () => ({ kyselyRead: kysely(() => replica.pg!) }) };
});

import { refreshPersonalLeadCandidates } from '~/server/services/model.service';

const now = Date.now();
const day = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(now - days * day);

const CANDIDATE_TABLES = `
  CREATE TABLE "ModelMetric" (
    "modelId" int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL,
    "lastVersionAt" timestamp(3), "hotScore" int
  );
  CREATE TABLE "ModelVersion" (
    id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL, availability text NOT NULL,
    "publishedAt" timestamp(3), "initialPublishedAt" timestamp(3), "nsfwLevel" int NOT NULL
  );
`;

/**
 * The global candidate list's writer. model.getAll's Node implementation (which computed the
 * personal Hot lead and refreshed this list as a side effect) is deleted; the Go feed service reads
 * the list and never writes it, so its writer is the `model-feed-cache-writers` job's call of this (the
 * cache-writer job PR, which ships first).
 * The key, the entry's shape and the TTL are the Go service's reader's contract
 * (apps/feed-go internal/modelfeed parsePersonalLeadCandidates): pinned as literals.
 */
describe('refreshPersonalLeadCandidates', () => {
  vi.setConfig({ hookTimeout: 60_000 });
  const packedSet = redisMock.redis.packed.set;
  const lock = redisMock.redis.setNxKeepTtlWithEx;
  beforeAll(async () => {
    replica.pg = new PGlite();
    await replica.pg.exec(CANDIDATE_TABLES);
    const t = (days: number) => ago(days).toISOString();
    await replica.pg.exec(`
      INSERT INTO "ModelMetric" VALUES
        (31, 70, 'Published', '${t(1)}', 900),
        (32, 71, 'Published', '${t(2)}', 950),
        (33, 72, 'Published', '${t(30)}', 990);
      INSERT INTO "ModelVersion" VALUES
        (3101, 31, 'Published', 'Public', '${t(1)}', '${t(1)}', 4),
        (3201, 32, 'Published', 'Public', '${t(2)}', '${t(2)}', 1),
        (3301, 33, 'Published', 'Public', '${t(30)}', '${t(30)}', 1);
    `);
  });
  afterAll(() => replica.pg?.close());
  beforeEach(() => {
    packedSet.mockReset().mockResolvedValue('OK');
    lock.mockReset();
  });

  it('writes every model with a new version, hottest first, as { data, cachedAt } for an hour', async () => {
    lock.mockResolvedValue(true as never);
    const before = Date.now();
    expect(await refreshPersonalLeadCandidates()).toBe('wrote');
    expect(lock).toHaveBeenCalledWith(
      'cache-lock:packed:caches:personal-hot-lead-candidates',
      '1',
      60
    );
    expect(packedSet).toHaveBeenCalledTimes(1);
    const [key, entry, options] = packedSet.mock.calls[0] as unknown as [
      string,
      { data: { modelId: number; userId: number; versionNsfwLevel: number }[]; cachedAt: number },
      { EX: number }
    ];
    expect(key).toBe('packed:caches:personal-hot-lead-candidates');
    expect(options).toEqual({ EX: 3600 });
    expect(entry.data.map((c) => [c.modelId, c.userId, c.versionNsfwLevel])).toEqual([
      [32, 71, 1],
      [31, 70, 4],
    ]);
    expect(entry.cachedAt).toBeGreaterThanOrEqual(before);
    expect(entry.cachedAt).toBeLessThanOrEqual(Date.now());
  });

  it('writes nothing when another process holds the refresh lock', async () => {
    lock.mockResolvedValue(false as never);
    expect(await refreshPersonalLeadCandidates()).toBe('lock_held');
    expect(packedSet).not.toHaveBeenCalled();
  });
});

// The version rules run as SQL, against real tables.
describe('listRecentlyVersionedModels', () => {
  let pg: PGlite;
  vi.setConfig({ hookTimeout: 60_000 });
  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE "ModelMetric" (
        "modelId" int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL,
        "lastVersionAt" timestamp(3), "hotScore" int
      );
      CREATE TABLE "ModelVersion" (
        id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL, availability text NOT NULL,
        "publishedAt" timestamp(3), "initialPublishedAt" timestamp(3), "nsfwLevel" int NOT NULL
      );
    `);
  });
  afterAll(() => pg.close());

  it('keeps Published Public and EarlyAccess versions inside the window, newest per model, and drops re-dates', async () => {
    const t = (days: number) => ago(days).toISOString();
    await pg.exec(`
      INSERT INTO "ModelMetric" VALUES
        (1, 50, 'Published', '${t(1)}', 100),
        (2, 51, 'Published', '${t(1)}', 200),
        (3, 52, 'Published', '${t(1)}', 300),
        (4, 53, 'Published', '${t(1)}', 400),
        (5, 54, 'Unpublished', '${t(1)}', 500),
        (6, 55, 'Published', '${t(30)}', 600),
        (7, 56, 'Published', '${t(1)}', 700);
      INSERT INTO "ModelVersion" VALUES
        (101, 1, 'Published', 'Public', '${t(1)}', '${t(1)}', 1),
        (102, 1, 'Published', 'Public', '${t(3)}', '${t(3)}', 1),
        (201, 2, 'Published', 'EarlyAccess', '${t(2)}', '${t(2)}', 1),
        (301, 3, 'Published', 'Private', '${t(2)}', '${t(2)}', 1),
        (401, 4, 'Published', 'Public', '${t(2)}', '${t(200)}', 1),
        (501, 5, 'Published', 'Public', '${t(2)}', '${t(2)}', 1),
        (601, 6, 'Published', 'Public', '${t(30)}', '${t(30)}', 1),
        (103, 1, 'Draft', 'Public', '${t(0.5)}', '${t(0.5)}', 1),
        (701, 7, 'Published', 'Public', '${t(40)}', '${t(40)}', 1);
    `);
    const db = pgliteKysely(() => pg);
    const rows = await listRecentlyVersionedModels(db, { since: ago(14), limit: 10 });
    expect(rows.map((r) => r.modelId)).toEqual([2, 1]);
    // Model 1's pick is 101 (1 day), not the newer Draft 103 (0.5 days) nor the older 102 (3 days).
    const model1 = rows.find((r) => r.modelId === 1)!;
    expect(
      Math.abs(new Date(model1.versionPublishedAt!).getTime() - ago(1).getTime())
    ).toBeLessThan(60_000);

    const capped = await listRecentlyVersionedModels(db, { since: ago(14), limit: 1 });
    expect(capped.map((r) => r.modelId)).toEqual([2]);
  });
});

describe('listRecentFollows', () => {
  let pg: PGlite;
  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE "UserEngagement" (
        "userId" int NOT NULL, "targetUserId" int NOT NULL, type text NOT NULL,
        "createdAt" timestamp(3) NOT NULL
      );
      INSERT INTO "UserEngagement" VALUES
        (9, 50, 'Follow', now() - interval '1 day'),
        (9, 51, 'Follow', now() - interval '200 days'),
        (9, 54, 'Follow', now() - interval '3 days'),
        (9, 55, 'Follow', now() - interval '2 days'),
        (9, 52, 'Hide', now() - interval '1 day'),
        (8, 53, 'Follow', now() - interval '1 day');
    `);
  });
  afterAll(() => pg.close());

  it('reads the viewer’s follows after the cutoff, newest first, capped', async () => {
    const db = pgliteKysely(() => pg);
    const all = await listRecentFollows(db, { userId: 9, since: ago(180), limit: 10 });
    expect(all.map((r) => r.userId)).toEqual([50, 55, 54]);
    const capped = await listRecentFollows(db, { userId: 9, since: ago(180), limit: 2 });
    expect(capped.map((r) => r.userId)).toEqual([50, 55]);
  });
});


describe('listModelStake', () => {
  let pg: PGlite;
  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
      CREATE TABLE "ResourceReview" (
        "modelId" int NOT NULL, "userId" int NOT NULL, recommended boolean NOT NULL,
        exclude boolean NOT NULL, "tosViolation" boolean NOT NULL, "createdAt" timestamp(3) NOT NULL
      );
      CREATE TABLE "ModelEngagement" (
        "userId" int NOT NULL, "modelId" int NOT NULL, type text NOT NULL, "createdAt" timestamp(3) NOT NULL
      );
      INSERT INTO "Model" VALUES (1, 50), (2, 51), (3, 52), (4, 53), (5, 54), (6, 55);
      INSERT INTO "ResourceReview" VALUES
        (1, 9, true, false, false, now()),
        (2, 9, false, false, false, now()),
        (3, 9, true, true, false, now()),
        (4, 9, true, false, true, now());
      INSERT INTO "ModelEngagement" VALUES
        (9, 5, 'Mute', now() - interval '30 days'),
        (9, 3, 'Mute', now() - interval '20 days'),
        (9, 6, 'Favorite', now()),
        (9, 4, 'Favorite', now() - interval '2 days'),
        (9, 2, 'Notify', now() - interval '5 days'),
        (9, 1, 'Notify', now() - interval '1 day');
    `);
  });
  afterAll(() => pg.close());

  it('reads thumbs-up likes only, keeps the newest Notify under the cap, and keeps every Mute', async () => {
    const db = pgliteKysely(() => pg);
    const { likes } = await listModelStake(db, { userId: 9, limit: 10 });
    expect(likes.map((l) => [l.modelId, l.userId])).toEqual([[1, 50]]);
    const { engagements } = await listModelStake(db, { userId: 9, limit: 1 });
    const ofType = (type: string) =>
      engagements.filter((e) => e.type === type).map((e) => e.modelId);
    expect(ofType('Favorite')).toHaveLength(1); // capped, but unordered, so either one
    expect(ofType('Notify')).toEqual([1]); // the older Notify is stored first, so only ORDER BY keeps 1
    expect(ofType('Mute').sort()).toEqual([3, 5]);
  });
});
