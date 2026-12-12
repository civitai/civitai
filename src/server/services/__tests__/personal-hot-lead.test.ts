import fs from 'node:fs';
import path from 'node:path';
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

import {
  computePersonalLead,
  getPersonalLeadModelIds,
  leadDecay,
  pickPersonalLead,
  refreshPersonalLeadCandidates,
  type PersonalLeadCandidate,
  type PersonalLeadFollow,
  type PersonalLeadStake,
} from '~/server/services/model.service';

const VIEWER = 1;
const PG = 1;
const R = 4;
const now = Date.now();
const day = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(now - days * day);

const candidate = (c: Partial<PersonalLeadCandidate> & { modelId: number; userId: number }) => ({
  hotScore: 0,
  versionPublishedAt: ago(1),
  versionNsfwLevel: PG,
  ...c,
});
const pick = (args: Partial<Parameters<typeof pickPersonalLead>[0]>) =>
  pickPersonalLead({
    viewerId: VIEWER,
    browsingLevel: PG,
    stake: [],
    follows: [],
    hiddenModelIds: new Set(),
    hiddenUserIds: new Set(),
    candidates: [],
    now,
    ...args,
  }).ids;
const followed = (...userIds: number[]): PersonalLeadFollow[] =>
  userIds.map((userId) => ({ userId, followedAt: ago(1) }));

describe('pickPersonalLead', () => {
  it('leads with a liked model whose new version came out after the like, even with no engagement yet', () => {
    expect(
      pick({
        stake: [{ modelId: 10, userId: 50, touchedAt: ago(5) }],
        candidates: [
          candidate({ modelId: 10, userId: 50, hotScore: null, versionPublishedAt: ago(1) }),
        ],
      })
    ).toEqual([10]);
  });

  it('skips a liked model whose newest version predates the like', () => {
    expect(
      pick({
        stake: [{ modelId: 10, userId: 50, touchedAt: ago(1) }],
        candidates: [candidate({ modelId: 10, userId: 50, versionPublishedAt: ago(3) })],
      })
    ).toEqual([]);
  });

  it('puts the stake arm before the creator arm, Hot order within each, and gives a creator one creator-arm slot', () => {
    expect(
      pick({
        stake: [
          { modelId: 10, userId: 50, touchedAt: ago(9) },
          { modelId: 11, userId: 50, touchedAt: ago(9) },
        ],
        follows: followed(60),
        candidates: [
          candidate({ modelId: 20, userId: 60, hotScore: 900 }),
          candidate({ modelId: 21, userId: 60, hotScore: 800 }),
          candidate({ modelId: 22, userId: 50, hotScore: 700 }), // a stake model's creator
          candidate({ modelId: 10, userId: 50, hotScore: 1 }),
          candidate({ modelId: 11, userId: 50, hotScore: 2 }),
        ],
      })
    ).toEqual([11, 10, 20, 22]);
  });

  it('drops muted, hidden, blocked, own and over-level models', () => {
    expect(
      pick({
        stake: [
          { modelId: 10, userId: 50, touchedAt: ago(9) },
          { modelId: 11, userId: 51, touchedAt: ago(9), muted: true },
        ],
        follows: followed(60, 61, VIEWER),
        hiddenModelIds: new Set([20]),
        hiddenUserIds: new Set([61]),
        candidates: [
          candidate({ modelId: 10, userId: 50, versionNsfwLevel: R }), // over the viewer's level
          candidate({ modelId: 11, userId: 51 }), // muted
          candidate({ modelId: 20, userId: 60 }), // hidden model
          candidate({ modelId: 21, userId: 61 }), // hidden or blocked creator
          candidate({ modelId: 22, userId: VIEWER }), // their own
          candidate({ modelId: 23, userId: 60 }),
        ],
      })
    ).toEqual([23]);
  });

  it('drops a muted model even when its creator is followed, and the viewer’s own liked model', () => {
    expect(
      pick({
        stake: [
          { modelId: 11, userId: 60, touchedAt: ago(9), muted: true },
          { modelId: 12, userId: VIEWER, touchedAt: ago(9) },
        ],
        follows: followed(60),
        candidates: [
          candidate({ modelId: 11, userId: 60 }),
          candidate({ modelId: 12, userId: VIEWER }),
        ],
      })
    ).toEqual([]);
  });

  it('caps the lead at k', () => {
    const stake = Array.from({ length: 9 }, (_, i) => ({
      modelId: i + 1,
      userId: 50,
      touchedAt: ago(9),
    }));
    const candidates = stake.map((s) => candidate({ modelId: s.modelId, userId: 50 }));
    expect(pick({ stake, candidates, k: 6 })).toHaveLength(6);
  });
});

// The fixture feed-go's pickPersonalLead test reads too: the same inputs give the same lead on both
// sides, and leadDecay gives feed-go's leadDecay bits. The ranking policy it pins (30-day half-life,
// 180-day follow cap, Notify undecayed) is set in apps/feed-go/DESIGN.md §15.2.3 and PR #11913.
describe('pickPersonalLead parity with feed-go', () => {
  type Vectors = {
    decay: { ageMs: number; w: number }[];
    cases: {
      name: string;
      viewerId: number;
      browsingLevel: number;
      now: number;
      k: number;
      stake: {
        modelId: number;
        userId: number;
        touchedMs: number;
        muted?: boolean;
        notify?: boolean;
      }[];
      follows: { userId: number; followedMs: number }[];
      hiddenModelIds: number[];
      hiddenUserIds: number[];
      candidates: {
        modelId: number;
        userId: number;
        hotScore: number | null;
        versionPublishedMs: number | null;
        versionNsfwLevel: number;
      }[];
      want: number[];
    }[];
  };
  const vectors: Vectors = JSON.parse(
    fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../apps/feed-go/internal/modelfeed/testdata/personal_lead_vectors.json'
      ),
      'utf8'
    )
  );

  it('reads a fixture that still holds its cases', () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(12);
    expect(vectors.decay.length).toBeGreaterThanOrEqual(11);
  });

  it.each(vectors.decay)('leadDecay($ageMs) is $w', ({ ageMs, w }) => {
    expect(leadDecay(ageMs)).toBe(w);
  });

  it.each(vectors.cases)('$name', (c) => {
    const stake: PersonalLeadStake[] = c.stake.map(({ touchedMs, ...s }) => ({
      ...s,
      touchedAt: new Date(touchedMs),
    }));
    expect(
      pickPersonalLead({
        viewerId: c.viewerId,
        browsingLevel: c.browsingLevel,
        now: c.now,
        k: c.k,
        stake,
        follows: c.follows.map((f) => ({ userId: f.userId, followedAt: new Date(f.followedMs) })),
        hiddenModelIds: new Set(c.hiddenModelIds),
        hiddenUserIds: new Set(c.hiddenUserIds),
        candidates: c.candidates.map(({ versionPublishedMs, ...x }) => ({
          ...x,
          versionPublishedAt: versionPublishedMs === null ? null : new Date(versionPublishedMs),
        })),
      }).ids
    ).toEqual(c.want);
  });
});

describe('getPersonalLeadModelIds', () => {
  const args = { userId: VIEWER, browsingLevel: PG, firstPage: true };
  const lead = { ids: [10], stakeArm: 1, creatorArm: 0, followsTimedOut: false };
  const packedGet = redisMock.redis.packed.get;
  const packedSet = redisMock.redis.packed.set;
  beforeEach(() => {
    packedGet.mockReset();
    packedSet.mockReset().mockResolvedValue('OK');
  });

  it('serves no lead and computes nothing when the Redis read fails', async () => {
    packedGet.mockRejectedValue(new Error('cluster down'));
    const compute = vi.fn().mockResolvedValue(lead);
    expect(await getPersonalLeadModelIds(args, compute)).toEqual([]);
    expect(compute).not.toHaveBeenCalled();
    expect(packedSet).not.toHaveBeenCalled();
  });

  it('serves the cached lead on any page', async () => {
    packedGet.mockResolvedValue([10, 11]);
    const compute = vi.fn();
    expect(await getPersonalLeadModelIds({ ...args, firstPage: false }, compute)).toEqual([10, 11]);
    expect(compute).not.toHaveBeenCalled();
  });

  it('computes only on page 1: a miss on a later page excludes nothing', async () => {
    packedGet.mockResolvedValue(null);
    const compute = vi.fn().mockResolvedValue(lead);
    expect(await getPersonalLeadModelIds({ ...args, firstPage: false }, compute)).toEqual([]);
    expect(compute).not.toHaveBeenCalled();
  });

  it('caches and returns a lead computed within the budget', async () => {
    packedGet.mockResolvedValue(null);
    expect(await getPersonalLeadModelIds(args, vi.fn().mockResolvedValue(lead))).toEqual([10]);
    expect(packedSet).toHaveBeenCalledWith(
      `packed:caches:personal-hot-lead:${VIEWER}:${PG}`,
      [10],
      {
        EX: 3600,
      }
    );
  });

  it('past the budget, serves no lead and caches an empty one, so page 2 hides nothing', async () => {
    packedGet.mockResolvedValue(null);
    const slow = vi.fn(
      () => new Promise<typeof lead>((resolve) => setTimeout(() => resolve(lead), 1000))
    );
    expect(await getPersonalLeadModelIds(args, slow)).toEqual([]);
    expect(packedSet).toHaveBeenCalledWith(expect.any(String), [], { EX: 60 });
  });

  it('serves no lead and caches nothing when the compute fails', async () => {
    packedGet.mockResolvedValue(null);
    expect(await getPersonalLeadModelIds(args, vi.fn().mockRejectedValue(new Error('db')))).toEqual(
      []
    );
    expect(packedSet).not.toHaveBeenCalled();
  });

  it('writes nothing when the candidate list is not ready', async () => {
    packedGet.mockResolvedValue(null);
    expect(
      await getPersonalLeadModelIds(args, vi.fn().mockResolvedValue('no-candidates' as const))
    ).toEqual([]);
    expect(packedSet).not.toHaveBeenCalled();
  });
});

describe('computePersonalLead', () => {
  it('feeds likes, engagements, follows and hidden lists into the pick', async () => {
    let followsSince: Date | undefined;
    const result = await computePersonalLead(VIEWER, PG, {
      getCandidates: async () => [
        candidate({ modelId: 10, userId: 50 }), // liked
        candidate({ modelId: 11, userId: 51 }), // favourited
        candidate({ modelId: 12, userId: 52 }), // muted
        candidate({ modelId: 20, userId: 60 }), // followed creator
        candidate({ modelId: 21, userId: 61 }), // creator who blocked the viewer
        candidate({ modelId: 22, userId: 62 }), // hidden model
      ],
      listStake: async () => ({
        likes: [{ modelId: 10, userId: 50, touchedAt: ago(9) }],
        engagements: [
          { modelId: 11, userId: 51, type: 'Favorite' as const, touchedAt: ago(9) },
          { modelId: 12, userId: 52, type: 'Mute' as const, touchedAt: ago(9) },
        ],
      }),
      listFollows: async (_userId, since) => {
        followsSince = since;
        return followed(60, 61, 62);
      },
      getHidden: async () => ({
        hiddenModels: [{ id: 22 }],
        hiddenUsers: [],
        blockedUsers: [],
        blockedByUsers: [{ id: 61 }],
      }),
    });
    expect(result !== 'no-candidates' && result.ids.sort()).toEqual([10, 11, 20]);
    // The read itself drops follows older than 180 days, not only the pick.
    expect(Math.abs(followsSince!.getTime() - ago(180).getTime())).toBeLessThan(60_000);
  });

  it('keeps an old Notify engagement undecayed, ahead of a fresher like', async () => {
    const result = await computePersonalLead(VIEWER, PG, {
      getCandidates: async () => [
        candidate({ modelId: 11, userId: 51, hotScore: 150 }), // liked 60 days ago: 150 x 0.25
        candidate({ modelId: 10, userId: 50, hotScore: 100 }), // Notify 300 days ago: 100 x 1
      ],
      listStake: async () => ({
        likes: [{ modelId: 11, userId: 51, touchedAt: ago(60) }],
        engagements: [{ modelId: 10, userId: 50, type: 'Notify' as const, touchedAt: ago(300) }],
      }),
      listFollows: async () => [],
      getHidden: async () => ({
        hiddenModels: [],
        hiddenUsers: [],
        blockedUsers: [],
        blockedByUsers: [],
      }),
    });
    expect(result !== 'no-candidates' && result.ids).toEqual([10, 11]);
  });

  it('drops a follow read past its budget and still picks from the stake', async () => {
    vi.useFakeTimers();
    try {
      const pending = computePersonalLead(VIEWER, PG, {
        getCandidates: async () => [
          candidate({ modelId: 10, userId: 50 }), // liked
          candidate({ modelId: 20, userId: 60 }), // followed creator
        ],
        listStake: async () => ({
          likes: [{ modelId: 10, userId: 50, touchedAt: ago(9) }],
          engagements: [],
        }),
        listFollows: () => new Promise<PersonalLeadFollow[]>(() => undefined),
        getHidden: async () => ({
          hiddenModels: [],
          hiddenUsers: [],
          blockedUsers: [],
          blockedByUsers: [],
        }),
      });
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result !== 'no-candidates' && [result.ids, result.followsTimedOut]).toEqual([
        [10],
        true,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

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
 * The global candidate list's writer. The Go feed service reads the list and never writes it; its
 * writers are the `model-feed-cache-writers` job's call of this, and the background refresh a stale
 * Node read starts (getPersonalLeadCandidates, reached from the models landing For-You shelf since
 * model.getAll's Node implementation was deleted).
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
