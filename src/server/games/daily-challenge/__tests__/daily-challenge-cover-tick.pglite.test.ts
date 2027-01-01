import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  coverGenForNewDaily,
  runDailyChallengeCoverTick,
} from '~/server/games/daily-challenge/challenge-cover-gen';
import type { CoverTickDeps } from '~/server/games/daily-challenge/challenge-cover-gen';
import { REDIS_KEYS } from '~/server/redis/client';
import type { CoverGen } from '~/server/schema/challenge.schema';

/** The cover job's tick end to end on an in-process Postgres: brakes, spend and the fallback path. */

// paid: real submissions; quote: whatif dry runs; query: the day's cover workflows.
const orchestrator = vi.hoisted(() => ({
  paid: vi.fn(),
  quote: vi.fn(),
  query: vi.fn(),
  getWorkflow: vi.fn(),
}));
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  submitWorkflow: (args: { query?: { whatif?: boolean } }) =>
    args.query?.whatif ? orchestrator.quote(args) : orchestrator.paid(args),
  queryWorkflows: orchestrator.query,
  getWorkflow: orchestrator.getWorkflow,
}));
// Storage upload, the vision pick (an LLM call) and createImage's own side effects, passed in;
// createImage writes a Pending row to the in-process Postgres, as the scan would find it.
const staging = { stage: vi.fn() };
const images = { create: vi.fn() };
const vision = { pick: vi.fn() };
const deps: CoverTickDeps = {
  stageOutputImage: staging.stage,
  createImage: images.create,
  pickCover: vision.pick,
};
const flag = vi.hoisted(() => ({ on: vi.fn() }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: flag.on,
}));

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// Far out: the cover swap checks `visibleAt` against the database's real clock, not this one.
const NOW = new Date('2099-01-10T12:00:00Z');
const HOUR = 60 * 60 * 1000;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "publishedAt" timestamp, availability "Availability" NOT NULL
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 7, "postId" int,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "nsfwLevel" int NOT NULL DEFAULT 1,
      poi boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false,
      "blockedFor" text, "needsReview" text, "tosViolation" boolean NOT NULL DEFAULT false,
      "acceptableMinor" boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "ChallengeJudge" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "Collection" (id int PRIMARY KEY, "imageId" int);
    CREATE TABLE "Challenge" (
      id int PRIMARY KEY, source text NOT NULL DEFAULT 'System', title text NOT NULL DEFAULT 'T',
      theme text, invitation text, "createdById" int NOT NULL DEFAULT 7,
      status text NOT NULL DEFAULT 'Scheduled', "startsAt" timestamp, "visibleAt" timestamp,
      "coverImageId" int, "collectionId" int, "judgeId" int, metadata jsonb
    );
    INSERT INTO "ChallengeJudge" VALUES (3, 7);
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`TRUNCATE "Image", "Post", "Collection", "Challenge"`);
  const raw = pgliteRaw(db, { intParams: true });
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(raw.queryRaw as never);
  vi.mocked(dbMock.dbWrite.$executeRaw).mockImplementation(raw.executeRaw as never);
  installFakeCacheRedis();
  orchestrator.paid.mockReset();
  orchestrator.quote.mockReset().mockResolvedValue(quoted(264));
  orchestrator.query.mockReset().mockResolvedValue(listed([]));
  orchestrator.getWorkflow.mockReset();
  vi.mocked(loggingMock.logToAxiom).mockClear();
  flag.on.mockReset().mockResolvedValue(true);
  staging.stage.mockReset().mockResolvedValue({
    url: 'staged-key',
    mimeType: 'image/jpeg',
    hash: 'h',
    width: 1536,
    height: 1024,
    metadata: {},
  });
  let nextImageId = 500;
  images.create.mockReset().mockImplementation(async ({ userId }: { userId: number }) => {
    const id = nextImageId++;
    await db.query(`INSERT INTO "Image" (id, "userId", ingestion) VALUES ($1, $2, 'Pending')`, [
      id,
      userId,
    ]);
    return { id };
  });
  vision.pick.mockReset();
  vi.mocked(dbMock.dbWrite.image.findMany).mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) => args.where.id.in.map((id) => ({ id, url: `u${id}`, width: 1536, height: 1024 }))) as never);
});

/** A Scheduled system daily public in 2 days, with cover 100 and `coverGen` as given. */
async function daily(id: number, gen: Partial<CoverGen>) {
  await db.query(`INSERT INTO "Image" (id) VALUES (100) ON CONFLICT DO NOTHING`);
  await db.query(`INSERT INTO "Collection" VALUES ($1, 100)`, [id]);
  await db.query(
    `INSERT INTO "Challenge" (id, "startsAt", "visibleAt", "coverImageId", "collectionId", "judgeId", metadata)
     VALUES ($1, $2, $2, 100, $1, 3, $3)`,
    [
      id,
      new Date(NOW.getTime() + 48 * HOUR).toISOString(),
      JSON.stringify({
        coverGen: {
          status: 'pending',
          fallbackImageId: 100,
          expectedCoverId: 100,
          prompt: 'a lighthouse at dusk',
          movedAt: NOW.toISOString(),
          ...gen,
        },
      }),
    ]
  );
}

async function coverGenOf(id: number) {
  const { rows } = await db.query<{ gen: CoverGen; cover: number }>(
    `SELECT metadata->'coverGen' AS gen, "coverImageId" AS cover FROM "Challenge" WHERE id = $1`,
    [id]
  );
  return rows[0];
}

const submitted = (id: string) => ({ data: { id }, error: undefined });
const quoted = (total: number) => ({ data: { cost: { total } }, error: undefined });
const listed = (totals: number[], next?: string) => ({
  data: { items: totals.map((total) => ({ cost: { total } })), next },
  error: undefined,
});
const tickLines = () =>
  vi
    .mocked(loggingMock.logToAxiom)
    .mock.calls.map(([entry]) => entry as { name?: string; message?: string; payload?: unknown })
    .filter((entry) => entry.name === 'daily-challenge-cover' && entry.message === 'tick')
    .map((entry) => entry.payload);
const alerts = (type: string) =>
  vi
    .mocked(loggingMock.logToAxiom)
    .mock.calls.filter(
      ([entry]) =>
        (entry as { name?: string }).name === 'daily-challenge-cover.alert' &&
        (entry as { payload?: { alertType?: string } }).payload?.alertType === type
    );

describe('runDailyChallengeCoverTick', () => {
  it('does nothing with the flag off: no adoption, no workflow', async () => {
    flag.on.mockResolvedValue(false);
    await daily(1, {});

    expect(await runDailyChallengeCoverTick(NOW)).toEqual({ skipped: true });
    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
    expect(tickLines()).toEqual([{ flagOn: false }]);
  });

  it('logs one tick line with its counts, so an idle tick is visible', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(tickLines()).toEqual([{ flagOn: true, adopted: 0, rows: 1, submitted: 1, staged: 0 }]);
  });

  it('submits a pending row once, even when two ticks overlap', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await daily(1, {});

    await Promise.all([runDailyChallengeCoverTick(NOW), runDailyChallengeCoverTick(NOW)]);

    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(await coverGenOf(1)).toMatchObject({
      gen: { status: 'generating', workflowId: 'wf-1', model: 'nano-banana-3' },
    });
  });

  const takenToday = (n: number) =>
    redisMock.redis.set(
      `${REDIS_KEYS.DAILY_CHALLENGE_COVER.SUBMISSIONS}:${NOW.toISOString().slice(0, 10)}`,
      String(n)
    );

  it('allows the twelfth submission of the day', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await takenToday(11);
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(alerts('ceiling')).toHaveLength(0);
  });

  it('submits nothing when the breaker cannot be read', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await daily(1, {});
    const read = vi.mocked(redisMock.redis.get).getMockImplementation() as (
      key: string
    ) => Promise<string | null>;
    vi.mocked(redisMock.redis.get).mockImplementation(((key: string) =>
      key === REDIS_KEYS.DAILY_CHALLENGE_COVER.BREAKER
        ? Promise.reject(new Error('redis down'))
        : read(key)) as never);

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
  });

  it('submits nothing and alerts when the daily count cannot be taken', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await daily(1, {});
    vi.mocked(redisMock.redis.multi).mockImplementation(() => {
      throw new Error('redis down');
    });

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
    expect(alerts('brakeUnreadable')).toHaveLength(1);
  });

  // Pins DAILY_BUZZ_BUDGET (1,000, set in #12806): 736 listed + the 264 quote lands exactly on it.
  it('submits up to the Buzz budget, the quote included', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    orchestrator.query.mockResolvedValue(listed([736]));
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(alerts('budget')).toHaveLength(0);
    // Only today's cover workflows count: other tags, or yesterday's spend, must not.
    expect(orchestrator.query).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({
          tags: ['daily-challenge-cover'],
          fromDate: '2099-01-10T00:00:00.000Z',
        }),
      })
    );
  });

  it('submits nothing and alerts when the quote would take the day past the budget', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    orchestrator.query.mockResolvedValue(listed([264, 473]));
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
    expect(alerts('budget')).toHaveLength(1);
  });

  it('counts its own submissions before the query lists them', async () => {
    orchestrator.paid
      .mockResolvedValueOnce(submitted('wf-1'))
      .mockResolvedValueOnce(submitted('wf-2'));
    orchestrator.quote.mockResolvedValue(quoted(600));
    await daily(1, {});
    await daily(2, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(alerts('budget')).toHaveLength(1);
  });

  it.each([
    [
      'the day cannot be listed',
      () => orchestrator.query.mockResolvedValue({ data: undefined, error: {} }),
    ],
    [
      'the day spans more than a page',
      () => orchestrator.query.mockResolvedValue(listed([1], 'more')),
    ],
    [
      'a listed workflow has no cost',
      () => orchestrator.query.mockResolvedValue({ data: { items: [{}] } }),
    ],
    [
      'a listed workflow has a null cost',
      () => orchestrator.query.mockResolvedValue({ data: { items: [{ cost: { total: null } }] } }),
    ],
    [
      'the quote has a null cost',
      () =>
        orchestrator.quote.mockResolvedValue({ data: { cost: { total: null } }, error: undefined }),
    ],
    [
      'the quote has no cost',
      () => orchestrator.quote.mockResolvedValue({ data: {}, error: undefined }),
    ],
    ['the quote throws', () => orchestrator.quote.mockRejectedValue(new Error('down'))],
  ])('submits nothing when %s', async (_, breakRead) => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    breakRead();
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
    expect(alerts('brakeUnreadable')).toHaveLength(1);
  });

  it('falls back without submitting once a moderator has replaced the cover', async () => {
    orchestrator.paid.mockResolvedValue(submitted('wf-1'));
    await daily(1, {});
    await db.query(`UPDATE "Challenge" SET "coverImageId" = 300 WHERE id = 1`);

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect(await coverGenOf(1)).toMatchObject({
      cover: 300,
      gen: { status: 'fallback', reason: 'cover changed' },
    });
  });

  it('stops at the daily ceiling, puts the row back to pending and alerts', async () => {
    await takenToday(12);
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
    expect(alerts('ceiling')).toHaveLength(1);
  });

  it('submits nothing while the breaker is open', async () => {
    await redisMock.redis.set(REDIS_KEYS.DAILY_CHALLENGE_COVER.BREAKER, '1');
    await daily(1, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).not.toHaveBeenCalled();
    expect((await coverGenOf(1)).gen.status).toBe('pending');
  });

  it('opens the breaker on the fifth failure in an hour, so the next row in the tick is not submitted', async () => {
    await redisMock.redis.set(REDIS_KEYS.DAILY_CHALLENGE_COVER.FAILURES, '4');
    orchestrator.paid.mockResolvedValue({ data: undefined, error: { detail: 'down' } });
    await daily(1, {});
    await daily(2, {});

    await runDailyChallengeCoverTick(NOW);

    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(await redisMock.redis.get(REDIS_KEYS.DAILY_CHALLENGE_COVER.BREAKER)).not.toBeNull();
    expect(alerts('breaker')).toHaveLength(1);
    expect((await coverGenOf(1)).gen).toMatchObject({
      status: 'pending',
      model: 'nano-banana-pro',
    });
    expect((await coverGenOf(2)).gen.status).toBe('pending');
  });

  it('retries a failed workflow once on the outage model, then falls back to the showcase cover', async () => {
    await daily(1, { status: 'generating', workflowId: 'wf-1', model: 'nano-banana-3' });
    orchestrator.getWorkflow.mockResolvedValue({ data: { status: 'failed', steps: [] } });
    orchestrator.paid.mockResolvedValue(submitted('wf-2'));

    await runDailyChallengeCoverTick(NOW);
    expect((await coverGenOf(1)).gen).toMatchObject({
      status: 'pending',
      model: 'nano-banana-pro',
    });

    await runDailyChallengeCoverTick(new Date(NOW.getTime() + 60_000));
    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    const [{ body }] = orchestrator.paid.mock.calls[0];
    expect(body.steps[0].input.model).toBe('nano-banana-pro');
    expect((await coverGenOf(1)).gen).toMatchObject({ status: 'generating', workflowId: 'wf-2' });

    await runDailyChallengeCoverTick(new Date(NOW.getTime() + 120_000));
    expect(orchestrator.paid).toHaveBeenCalledTimes(1);
    expect(await coverGenOf(1)).toMatchObject({ cover: 100, gen: { status: 'fallback' } });
  });

  const finished = (count: number) => ({
    data: {
      status: 'succeeded',
      steps: [
        {
          $type: 'imageGen',
          output: {
            images: Array.from({ length: count }, (_, i) => ({
              id: `b${i}`,
              type: 'image',
              url: `https://blob/${i}`,
              available: true,
              nsfwLevel: 'pg',
            })),
          },
        },
      ],
    },
  });

  it('takes a finished workflow through staging, the scan and the pick to the swapped cover', async () => {
    await daily(1, { status: 'generating', workflowId: 'wf-1', model: 'nano-banana-3' });
    orchestrator.getWorkflow.mockResolvedValue(finished(2));

    await runDailyChallengeCoverTick(NOW, deps);
    expect((await coverGenOf(1)).gen).toMatchObject({
      status: 'scanning',
      candidateIds: [500, 501],
    });
    expect(images.create.mock.calls.map(([input]) => input.userId)).toEqual([7, 7]);

    await db.query(`UPDATE "Image" SET ingestion = 'Scanned' WHERE id IN (500, 501)`);
    vision.pick.mockResolvedValue(501);
    await runDailyChallengeCoverTick(new Date(NOW.getTime() + HOUR), deps);

    expect(await coverGenOf(1)).toMatchObject({ cover: 501, gen: { status: 'done' } });
    const { rows } = await db.query<{ imageId: number }>(
      `SELECT "imageId" FROM "Collection" WHERE id = 1`
    );
    expect(rows[0].imageId).toBe(501);
  });

  const outputLines = () =>
    vi
      .mocked(loggingMock.logToAxiom)
      .mock.calls.map(([entry]) => entry as { message?: string; payload?: unknown })
      .filter((entry) => entry.message === 'outputs')
      .map((entry) => entry.payload);
  const withOutputs = (changes: Record<string, unknown>[]) => {
    const workflow = finished(changes.length);
    const { output } = workflow.data.steps[0];
    output.images = output.images.map((image, i) => ({ ...image, ...changes[i] }));
    return workflow;
  };

  it('logs why outputs were not staged, by reason', async () => {
    await daily(1, { status: 'generating', workflowId: 'wf-1' });
    orchestrator.getWorkflow.mockResolvedValue(
      withOutputs([
        {},
        { nsfwLevel: 'r' },
        { available: false, blockedReason: 'reason-a' },
        { available: false },
      ])
    );

    await runDailyChallengeCoverTick(NOW, deps);

    expect((await coverGenOf(1)).gen).toMatchObject({ status: 'scanning', candidateIds: [500] });
    expect(outputLines()).toEqual([
      {
        challengeId: 1,
        workflowId: 'wf-1',
        returned: 4,
        blocked: ['reason-a'],
        unavailable: 1,
        abovePg: 1,
      },
    ]);
  });

  it('logs the same counts when nothing is left to stage', async () => {
    await daily(1, { status: 'generating', workflowId: 'wf-1' });
    orchestrator.getWorkflow.mockResolvedValue(withOutputs([{ nsfwLevel: 'r' }]));

    await runDailyChallengeCoverTick(NOW, deps);

    expect((await coverGenOf(1)).gen.status).toBe('fallback');
    expect(outputLines()).toMatchObject([{ returned: 1, abovePg: 1 }]);
  });

  it('falls back on the current cover when the swap refuses the pick', async () => {
    await db.query(`INSERT INTO "Image" (id) VALUES (200), (201)`);
    await db.query(`INSERT INTO "Image" (id, "nsfwLevel") VALUES (202, 4)`);
    await daily(1, { status: 'scanning', model: 'nano-banana-3', candidateIds: [200, 201] });
    vision.pick.mockResolvedValue(202);

    await runDailyChallengeCoverTick(NOW, deps);

    expect(await coverGenOf(1)).toMatchObject({ cover: 100, gen: { status: 'fallback' } });
  });

  it('falls back when no output could be staged, without resubmitting', async () => {
    await daily(1, { status: 'generating', workflowId: 'wf-1', model: 'nano-banana-3' });
    orchestrator.getWorkflow.mockResolvedValue(finished(2));
    staging.stage.mockRejectedValue(new Error('upload failed'));

    await runDailyChallengeCoverTick(NOW, deps);

    expect(await coverGenOf(1)).toMatchObject({
      cover: 100,
      gen: { status: 'fallback', reason: 'no output could be staged' },
    });
    expect(images.create).not.toHaveBeenCalled();
    expect(orchestrator.paid).not.toHaveBeenCalled();
  });

  it('waits once more on a scan that timed out, then falls back without paying again', async () => {
    await db.query(`INSERT INTO "Image" (id, ingestion) VALUES (200, 'Pending')`);
    await daily(1, {
      status: 'scanning',
      model: 'nano-banana-3',
      candidateIds: [200],
      movedAt: new Date(NOW.getTime() - 3 * HOUR).toISOString(),
    });

    await runDailyChallengeCoverTick(NOW);
    expect((await coverGenOf(1)).gen).toMatchObject({ status: 'scanning', scanRequeued: true });

    await runDailyChallengeCoverTick(new Date(NOW.getTime() + HOUR));
    expect((await coverGenOf(1)).gen.status).toBe('scanning');

    await runDailyChallengeCoverTick(new Date(NOW.getTime() + 3 * HOUR));
    expect(await coverGenOf(1)).toMatchObject({
      cover: 100,
      gen: { status: 'fallback', reason: 'scan unfinished' },
    });
    expect(orchestrator.paid).not.toHaveBeenCalled();
  });
});

describe('coverGenForNewDaily', () => {
  const later = () => new Date(Date.now() + 48 * HOUR);

  it('starts no coverGen while the flag is off', async () => {
    flag.on.mockResolvedValue(false);
    expect(await coverGenForNewDaily(100, later())).toBeUndefined();
  });

  it('starts a pending coverGen on the creation cover while the flag is on', async () => {
    expect(await coverGenForNewDaily(100, later())).toMatchObject({
      status: 'pending',
      fallbackImageId: 100,
      expectedCoverId: 100,
    });
  });
});
