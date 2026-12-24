import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * The placement sweep against real rows: which placements it claims, and that a group whose
 * Outbox insert fails keeps its placements uncounted. Ids are invented.
 */
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const isFlipt = vi.fn();
vi.mock('~/server/flipt/client', () => ({
  isFlipt,
  FLIPT_FEATURE_FLAGS: { PLACEMENT_METRIC_SWEEP: 'placement-metric-sweep' },
}));

const { sweepUncountedPlacements } = await import('~/server/services/placement-metrics.service');

/** An image whose Outbox insert the database refuses. */
const FAILING_IMAGE = 99;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "OutboxEntity" AS ENUM ('Image');
    CREATE TABLE "Outbox" (
      id BIGSERIAL PRIMARY KEY,
      event TEXT NOT NULL,
      "entityType" "OutboxEntity" NOT NULL,
      "entityId" BIGINT NOT NULL,
      "createdAt" TIMESTAMP(3) DEFAULT now(),
      details JSONB,
      attempts INT
    );
    CREATE FUNCTION refuse_outbox() RETURNS trigger AS $$
    BEGIN
      IF NEW."entityId" = ${FAILING_IMAGE} THEN RAISE EXCEPTION 'outbox insert refused'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER refuse_outbox BEFORE INSERT ON "Outbox" FOR EACH ROW EXECUTE FUNCTION refuse_outbox();
    CREATE TABLE "Placement" (
      id INT PRIMARY KEY,
      "targetType" TEXT NOT NULL,
      "targetId" INT NOT NULL,
      "placerId" INT NOT NULL,
      amount INT NOT NULL,
      status TEXT NOT NULL,
      "resolvedAt" TIMESTAMP(3),
      "takenDownAt" TIMESTAMP(3),
      "metricCountedAt" TIMESTAMP(3),
      "metricClaimedAt" TIMESTAMP(3),
      "metricAttempts" INT NOT NULL DEFAULT 0
    );
  `);
}, 60_000);
afterAll(() => h?.stop());

beforeEach(async () => {
  await h.pg.exec('TRUNCATE "Placement"; TRUNCATE "Outbox";');
  isFlipt.mockResolvedValue(true);
  loggingMock.logToAxiom.mockClear();

  const w = dbMock.dbWrite;
  w.$transaction.mockImplementation(((fn: never) => h.prisma.$transaction(fn)) as never);
  // The claim goes straight to PGlite: an UPDATE … RETURNING through the socket can leave Prisma's
  // next query on a closed connection (see model-description-backfill.pglite.test.ts).
  w.$queryRaw.mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = Prisma.sql(strings, ...values);
    return (await h.pg.query(q.text, q.values as unknown[])).rows;
  }) as never);
  w.placement.updateMany.mockImplementation(((args: never) =>
    h.prisma.placement.updateMany(args)) as never);
});

type Seed = {
  id: number;
  targetId?: number;
  placerId?: number;
  amount?: number;
  status?: string;
  targetType?: string;
  resolved?: boolean;
  takenDown?: boolean;
  counted?: boolean;
  /** Minutes since the row was claimed; null for never claimed. */
  claimedMinutesAgo?: number | null;
  attempts?: number;
};

async function seed(rows: Seed[]) {
  for (const r of rows) {
    await h.pg.query(
      `INSERT INTO "Placement" (id, "targetType", "targetId", "placerId", amount, status,
         "resolvedAt", "takenDownAt", "metricCountedAt", "metricClaimedAt", "metricAttempts")
       VALUES ($1::int, $2, $3, $4, $5, $6,
         CASE WHEN $7::boolean THEN now() - make_interval(secs => $12::int) END,
         CASE WHEN $8::boolean THEN now() END,
         CASE WHEN $9::boolean THEN now() END,
         CASE WHEN $10::int IS NOT NULL THEN now() - make_interval(mins => $10::int) END,
         $11)`,
      [
        r.id,
        r.targetType ?? 'image',
        r.targetId ?? 10,
        r.placerId ?? 20,
        r.amount ?? 100,
        r.status ?? 'approved',
        r.resolved ?? true,
        r.takenDown ?? false,
        r.counted ?? false,
        r.claimedMinutesAgo ?? null,
        r.attempts ?? 0,
        // Older ids resolved earlier, so the claim's oldest-first order follows the ids.
        1000 - r.id,
      ]
    );
  }
}

const countedIds = async () =>
  (
    await h.pg.query<{ id: number }>(
      `SELECT id FROM "Placement" WHERE "metricCountedAt" IS NOT NULL ORDER BY id`
    )
  ).rows.map((r) => r.id);

const outbox = async () =>
  (
    await h.pg.query<{ entityId: string; details: { placerId: number; amount: number } }>(
      `SELECT "entityId", details FROM "Outbox" ORDER BY id`
    )
  ).rows.map((r) => ({ imageId: Number(r.entityId), ...r.details }));

describe('which placements the sweep counts', () => {
  it('counts accepted placements only, once, and skips rows another run holds or has given up on', async () => {
    await seed([
      { id: 1, status: 'approved' },
      { id: 2, status: 'removed', takenDown: true }, // settled, then taken down: the money moved
      { id: 3, status: 'removed', takenDown: false }, // forfeited straight from pending
      { id: 4, status: 'pending', resolved: false },
      { id: 5, status: 'declined' },
      { id: 6, counted: true }, // already on the counter
      { id: 7, claimedMinutesAgo: 1 }, // another run's live claim
      { id: 8, claimedMinutesAgo: 60 }, // a claim whose run died
      { id: 9, attempts: 10 }, // past the attempts ceiling
      { id: 10, targetType: 'post' },
      { id: 11, resolved: false }, // approved with no resolution time
    ]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(await countedIds()).toEqual([1, 2, 6, 8]);
    expect(result).toMatchObject({ considered: 3, counted: 3, amount: 300 });
    expect(await outbox()).toEqual([
      expect.objectContaining({ imageId: 10, placerId: 20, amount: 300 }),
    ]);
  });
});

describe('a group whose Outbox insert fails', () => {
  it('keeps its placements uncounted, so the next run counts them', async () => {
    await seed([
      { id: 1, targetId: 10, amount: 100 },
      // Resolved last, so its group is counted last and nothing runs after the failure.
      { id: 2, targetId: FAILING_IMAGE, amount: 250 },
    ]);

    const result = await sweepUncountedPlacements({ limit: 100 });
    // The socket drops Prisma's connection after a failed statement (pglite-prisma.ts).
    await h.recover();

    expect(result).toMatchObject({ counted: 1, amount: 100 });
    expect(await countedIds()).toEqual([1]);
    expect(await outbox()).toEqual([expect.objectContaining({ imageId: 10, amount: 100 })]);
    expect(loggingMock.logToAxiom).toHaveBeenCalledTimes(1);
  });
});
