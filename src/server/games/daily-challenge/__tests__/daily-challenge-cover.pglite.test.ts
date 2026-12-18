import { PGlite } from '@electric-sql/pglite';
import { NsfwLevel } from '@civitai/orchestration-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  adoptQueuedDailies,
  afterInfraFailure,
  COVER_MODELS,
  generatingOutcome,
  initialCoverGen,
  moveCoverGen,
  readCandidates,
  scanningOutcome,
  swapCover,
} from '~/server/games/daily-challenge/challenge-cover-gen';
import type { CoverGen } from '~/server/schema/challenge.schema';
import { parseChallengeMetadata } from '~/server/schema/challenge.schema';

/** The generated-cover job's guarded writes and decisions, on an in-process Postgres. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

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
      id int PRIMARY KEY, source text NOT NULL DEFAULT 'System',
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
});

const coverGen = (gen: Partial<CoverGen> = {}): CoverGen => ({
  status: 'scanning',
  fallbackImageId: 100,
  expectedCoverId: 100,
  ...gen,
});

type DailyRow = { status?: string; visibleAt?: string; cover?: number; gen?: Partial<CoverGen> };

/** A Scheduled daily public in 2 days, cover 100 (the showcase copy), collection 50. */
async function daily(row: DailyRow = {}) {
  await db.query(`INSERT INTO "Image" (id) VALUES (100) ON CONFLICT DO NOTHING`);
  await db.query(`INSERT INTO "Collection" VALUES (50, $1)`, [row.cover ?? 100]);
  await db.query(
    `INSERT INTO "Challenge" (id, status, "visibleAt", "coverImageId", "collectionId", metadata)
     VALUES (1, $1, ${row.visibleAt ?? `now() + interval '2 days'`}, $2, 50, $3)`,
    [
      row.status ?? 'Scheduled',
      row.cover ?? 100,
      JSON.stringify({ pendingReview: { '9': 1 }, coverGen: coverGen(row.gen) }),
    ]
  );
}

async function state() {
  const { rows } = await db.query<{ cover: number; collectionImage: number; metadata: unknown }>(
    `SELECT c."coverImageId" AS cover, col."imageId" AS "collectionImage", c.metadata
     FROM "Challenge" c JOIN "Collection" col ON col.id = c."collectionId" WHERE c.id = 1`
  );
  const [row] = rows;
  return { ...row, gen: parseChallengeMetadata(row.metadata).coverGen };
}

const candidate = (id: number, cols: Record<string, unknown> = {}) =>
  db.query(
    `INSERT INTO "Image" (id, ${['userId', ...Object.keys(cols)].map((c) => `"${c}"`).join(', ')})
     VALUES (${id}, 7${Object.values(cols)
      .map((_, i) => `, $${i + 1}`)
      .join('')})`,
    Object.values(cols)
  );

describe('swapCover', () => {
  it('swaps the cover and the collection image, and records done', async () => {
    await daily();
    await candidate(200);

    expect(await swapCover(1, 100, 200)).toBe(true);

    const after = await state();
    expect(after).toMatchObject({ cover: 200, collectionImage: 200 });
    expect(after.gen).toMatchObject({ status: 'done', expectedCoverId: 200, fallbackImageId: 100 });
    expect(after.metadata).toMatchObject({ pendingReview: { '9': 1 } });
  });

  it.each<[string, DailyRow]>([
    ['a moderator changed the cover', { cover: 150 }],
    ['the challenge is Active', { status: 'Active' }],
    ['the challenge is already public', { visibleAt: `now() - interval '1 minute'` }],
    ['the row is no longer scanning', { gen: { status: 'fallback' } }],
  ])('refuses when %s', async (_, row) => {
    await daily(row);
    await candidate(200);

    expect(await swapCover(1, 100, 200)).toBe(false);
    expect((await state()).cover).toBe(row.cover ?? 100);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a person of interest', { poi: true }],
    ['rated PG-13', { nsfwLevel: 2 }],
    ['not scanned yet', { ingestion: 'Pending' }],
    ['blocked', { blockedFor: 'reason' }],
    ['held for review', { needsReview: 'minor' }],
  ])('refuses a winner that is %s', async (_, cols) => {
    await daily();
    await candidate(200, cols);

    expect(await swapCover(1, 100, 200)).toBe(false);
    expect(await state()).toMatchObject({ cover: 100, collectionImage: 100 });
  });
});

describe('readCandidates', () => {
  it('passes only a scanned, PG, unflagged, non-POI image', async () => {
    await candidate(200);
    await candidate(201, { poi: true });
    await candidate(202, { nsfwLevel: 2 });
    await candidate(203, { ingestion: 'Pending' });

    const rows = await readCandidates([200, 201, 202, 203]);

    expect(Object.fromEntries(rows.map((r) => [r.id, [r.ingestion, r.passes]]))).toEqual({
      200: ['Scanned', true],
      201: ['Scanned', false],
      202: ['Scanned', false],
      203: ['Pending', false],
    });
  });
});

describe('moveCoverGen', () => {
  it('moves once: a second tick with the same stale status is a no-op', async () => {
    await daily({ gen: { status: 'pending' } });

    expect(
      await moveCoverGen(1, { status: 'pending' }, { status: 'submitting', prompt: 'p' })
    ).toBe(true);
    expect(
      await moveCoverGen(1, { status: 'pending' }, { status: 'submitting', prompt: 'q' })
    ).toBe(false);

    const { gen, metadata } = await state();
    expect(gen).toMatchObject({ status: 'submitting', prompt: 'p', fallbackImageId: 100 });
    expect(metadata).toMatchObject({ pendingReview: { '9': 1 } });
  });

  it('refuses a claim on a row restarted since it was read', async () => {
    await daily({ gen: { status: 'pending', movedAt: '2026-12-18T10:00:00.000Z' } });

    expect(
      await moveCoverGen(
        1,
        { status: 'pending', movedAt: '2026-12-18T09:00:00.000Z' },
        { status: 'submitting', prompt: 'old theme' }
      )
    ).toBe(false);
    expect((await state()).gen?.status).toBe('pending');
  });

  it("refuses a move for another workflow's result", async () => {
    await daily({ gen: { status: 'generating', workflowId: 'wf-new' } });

    expect(
      await moveCoverGen(1, { status: 'generating', workflowId: 'wf-old' }, { status: 'staging' })
    ).toBe(false);
    expect((await state()).gen?.status).toBe('generating');
  });
});

describe('adoptQueuedDailies', () => {
  const now = new Date('2026-12-20T00:00:00Z');
  it("adopts only queued system dailies still on creation's showcase copy", async () => {
    for (const sql of [
      `INSERT INTO "Image" (id, "userId") VALUES (1001, 7), (1002, 7), (1003, 9), (1005, 7), (1006, 7), (1007, 7), (1008, 7)`,
      `INSERT INTO "Image" (id, "userId", "postId") VALUES (1004, 7, 44)`,
      `INSERT INTO "Challenge" (id, source, status, "startsAt", "visibleAt", "judgeId", "coverImageId", metadata) VALUES
        (1, 'System', 'Scheduled', '2027-01-20', '2027-01-17', 3, 1001, '{"themeElements": ["a"]}'),
        (2, 'System', 'Scheduled', '2026-12-30', '2026-12-27', 3, 1002, '{}'),
        (3, 'System', 'Scheduled', '2027-01-20', '2027-01-17', 3, 1003, '{}'),
        (4, 'System', 'Scheduled', '2027-01-20', '2027-01-17', 3, 1004, '{}'),
        (5, 'System', 'Scheduled', '2027-01-02', '2026-12-20 01:00', 3, 1005, '{}'),
        (6, 'Mod', 'Scheduled', '2027-01-20', '2027-01-17', 3, 1006, '{}'),
        (7, 'System', 'Active', '2027-01-20', '2027-01-17', 3, 1007, '{}'),
        (8, 'System', 'Scheduled', '2027-01-20', '2027-01-17', 3, 1008,
          '{"coverGen": {"status": "fallback", "fallbackImageId": 1008, "expectedCoverId": 1008}}')`,
    ])
      await db.exec(sql);

    expect(await adoptQueuedDailies(now)).toBe(1);

    const { rows } = await db.query<{ id: number; metadata: Record<string, unknown> }>(
      `SELECT id, metadata FROM "Challenge" ORDER BY id`
    );
    const gens = Object.fromEntries(rows.map((r) => [r.id, r.metadata.coverGen ?? null]));
    expect(gens[1]).toMatchObject({
      status: 'pending',
      fallbackImageId: 1001,
      expectedCoverId: 1001,
    });
    expect(rows[0].metadata).toMatchObject({ themeElements: ['a'] });
    // 2 December, 3 another account's cover, 4 a posted cover, 5 public within the lead time,
    // 6 not a system daily, 7 not Scheduled, 8 already has one.
    expect(gens).toMatchObject({ 2: null, 3: null, 4: null, 5: null, 6: null, 7: null });
    expect(gens[8]).toMatchObject({ status: 'fallback' });
  });
});

describe('decisions', () => {
  const now = new Date('2027-01-05T12:00:00Z');
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
  const workflow = (status: string, levels: (NsfwLevel | undefined)[] = []) => ({
    status,
    steps: [
      {
        $type: 'imageGen',
        output: {
          images: levels.map((nsfwLevel, i) => ({
            id: `b${i}`,
            type: 'image',
            url: `https://blob/${i}`,
            available: true,
            nsfwLevel,
          })),
        },
      },
    ],
  });

  it('a finished workflow stages only outputs rated PG or unrated', () => {
    const outcome = generatingOutcome(
      coverGen({ status: 'generating', movedAt: minutesAgo(5) }),
      workflow('succeeded', [NsfwLevel.PG, NsfwLevel.PG13, undefined, NsfwLevel.R]) as never,
      now
    );

    expect(outcome.kind).toBe('stage');
    expect(outcome.kind === 'stage' && outcome.images.map((i) => i.url)).toEqual([
      'https://blob/0',
      'https://blob/2',
    ]);
  });

  it('no output rated PG is a content outcome, not an infrastructure one', () => {
    const gen = coverGen({ status: 'generating', movedAt: minutesAgo(5) });

    expect(generatingOutcome(gen, workflow('succeeded', [NsfwLevel.PG13]) as never, now).kind).toBe(
      'content'
    );
  });

  it.each([
    ['failed', 5],
    ['expired', 5],
    ['processing', 61],
  ])('a %s workflow (%i min) is an infrastructure failure', (status, minutes) => {
    const gen = coverGen({ status: 'generating', movedAt: minutesAgo(minutes) });

    expect(generatingOutcome(gen, workflow(status) as never, now).kind).toBe('infra');
  });

  it('a running workflow inside the hour waits', () => {
    const gen = coverGen({ status: 'generating', movedAt: minutesAgo(30) });

    expect(generatingOutcome(gen, workflow('processing') as never, now).kind).toBe('wait');
  });

  it('an infrastructure failure retries once on the outage model, then falls back', () => {
    expect(afterInfraFailure(coverGen({ model: COVER_MODELS.first }))).toEqual({
      status: 'pending',
      model: COVER_MODELS.outage,
    });
    expect(afterInfraFailure(coverGen({ model: COVER_MODELS.outage }))).toEqual({
      status: 'fallback',
    });
  });

  it('scanning waits for every candidate, then picks from those that pass', () => {
    const gen = coverGen({ movedAt: minutesAgo(10) });
    const rows = [
      { id: 1, ingestion: 'Scanned', passes: true },
      { id: 2, ingestion: 'Pending', passes: false },
    ];

    expect(scanningOutcome(gen, rows, now).kind).toBe('wait');
    expect(scanningOutcome({ ...gen, movedAt: minutesAgo(121) }, rows, now)).toEqual({
      kind: 'pick',
      ids: [1],
    });
  });

  it('scanning with nothing passing is content, unless the scan never finished', () => {
    const late = coverGen({ movedAt: minutesAgo(121) });

    expect(scanningOutcome(late, [{ id: 1, ingestion: 'Scanned', passes: false }], now).kind).toBe(
      'content'
    );
    expect(scanningOutcome(late, [{ id: 1, ingestion: 'Pending', passes: false }], now).kind).toBe(
      'infra'
    );
  });
});

describe('initialCoverGen', () => {
  const now = new Date('2027-01-05T00:00:00Z');
  const hours = (h: number) => new Date(now.getTime() + h * 3_600_000);

  it('starts pending on the showcase copy when the daily goes public after the lead time', () => {
    expect(initialCoverGen(100, hours(3), now)).toMatchObject({
      status: 'pending',
      fallbackImageId: 100,
      expectedCoverId: 100,
    });
  });

  it('starts nothing when the daily goes public within the lead time', () => {
    expect(initialCoverGen(100, hours(2), now)).toBeUndefined();
    expect(initialCoverGen(100, hours(1), now)).toBeUndefined();
  });
});

describe('challengeMetadataSchema', () => {
  it('keeps the other keys when coverGen is malformed', () => {
    const parsed = parseChallengeMetadata({
      pendingReview: { '9': 1 },
      themeElements: ['a'],
      coverGen: { status: 'nonsense' },
    });

    expect(parsed).toEqual({ pendingReview: { '9': 1 }, themeElements: ['a'] });
  });
});
