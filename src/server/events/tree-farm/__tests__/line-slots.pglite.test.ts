import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { shipDueTrees } from '~/server/events/tree-farm/line.service';
import {
  __clearTuningMemosForTests,
  getLoadInMs,
  setTreeFarmTuning,
} from '~/server/events/tree-farm/tuning';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_LINE_SLOTS_MAX,
} from '~/shared/constants/treefarm2026.constants';

/**
 * The line size from the KeyValue row, against the real slot CHECK: raising it stages more trees once
 * the ceiling migration is applied, and before that the line keeps its 3 trees instead of failing.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations'
);
const CEILING_MIGRATION = readFileSync(
  path.join(MIGRATIONS, '20280109130000_event_tree_slot_ceiling/migration.sql'),
  'utf8'
);

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id serial PRIMARY KEY, event text NOT NULL, status text NOT NULL, band text, slot int,
    "imageId" int, "postId" int, "readyAt" timestamp(3), "stagedAt" timestamp(3), "fullAt" timestamp(3),
    "shippedAt" timestamp(3), kind text NOT NULL DEFAULT 'line', "sponsorId" int,
    CONSTRAINT "EventTree_slot_check" CHECK ("slot" IS NULL OR "slot" BETWEEN 0 AND 2),
    CONSTRAINT "EventTree_slot_status_check" CHECK (("slot" IS NOT NULL) = ("status" IN ('line', 'full')))
  );
  CREATE UNIQUE INDEX "EventTree_event_slot_live_key" ON "EventTree"("event", "slot")
    WHERE "status" IN ('line', 'full');
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text, "targetType" text, "targetId" int, status text
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const onLine = async () =>
  (
    await h.pg.query<{ slot: number }>(
      `SELECT slot FROM "EventTree" WHERE status IN ('line', 'full') ORDER BY slot`
    )
  ).rows.map((r) => r.slot);

beforeEach(async () => {
  const root = dbMock.dbWrite;
  for (const m of ['$queryRaw', '$executeRaw', '$executeRawUnsafe'] as const)
    root[m].mockImplementation(((...args: never[]) =>
      (h.prisma[m] as (...a: never[]) => unknown)(...args)) as never);
  root.keyValue.findUnique.mockImplementation(((args: never) =>
    h.prisma.keyValue.findUnique(args)) as never);

  await h.pg.exec(`TRUNCATE "EventTree", "KeyValue"`);
  // The line size is memoized per process: a size one case stores must not outlive its row.
  __clearTuningMemosForTests();
  // Back to the original 0..2 ceiling, which a case may have widened.
  await h.pg.exec(`
    ALTER TABLE "EventTree" DROP CONSTRAINT "EventTree_slot_check";
    ALTER TABLE "EventTree" ADD CONSTRAINT "EventTree_slot_check" CHECK ("slot" IS NULL OR "slot" BETWEEN 0 AND 2);
  `);
  await h.pg.query(
    `INSERT INTO "EventTree" (event, status, band, "readyAt")
     SELECT $1, 'ready', 'night', now() - make_interval(secs => g) FROM generate_series(1, 8) g`,
    [EVENT]
  );
});

describe('the line size', () => {
  it('stages three trees with no row, and as many as the row says once the ceiling is widened', async () => {
    await shipDueTrees();
    expect(await onLine()).toEqual([0, 1, 2]);

    await h.pg.exec(CEILING_MIGRATION);
    expect(await setTreeFarmTuning({ lineSlots: 5, moderatorId: 9 })).toMatchObject({
      lineSlots: 5,
    });
    await shipDueTrees();
    expect(await onLine()).toEqual([0, 1, 2, 3, 4]);

    // Lowering never pulls a tree off the line; the dropped slots are only not refilled.
    await setTreeFarmTuning({ lineSlots: 2, moderatorId: 9 });
    await h.pg.exec(`UPDATE "EventTree" SET status = 'shipped', slot = NULL WHERE slot IN (1, 4)`);
    await shipDueTrees();
    expect(await onLine()).toEqual([0, 1, 2, 3]);
  });

  it('stages the full TREE_LINE_SLOTS_MAX once the ceiling migration is applied', async () => {
    await h.pg.query(
      `INSERT INTO "EventTree" (event, status, band, "readyAt")
       SELECT $1, 'ready', 'night', now() - make_interval(secs => g) FROM generate_series(1, $2::int) g`,
      [EVENT, TREE_LINE_SLOTS_MAX]
    );
    await h.pg.exec(CEILING_MIGRATION);
    await setTreeFarmTuning({ lineSlots: TREE_LINE_SLOTS_MAX, moderatorId: 9 });
    await shipDueTrees();
    expect(await onLine()).toEqual([...Array(TREE_LINE_SLOTS_MAX).keys()]);
  });

  it('keeps staging three trees when the row is raised before the ceiling migration', async () => {
    await setTreeFarmTuning({ lineSlots: 5, moderatorId: 9 });
    await expect(shipDueTrees()).resolves.toMatchObject({ staged: 3 });
    expect(await onLine()).toEqual([0, 1, 2]);
    // The 4th slot fails the CHECK, and the harness drops Prisma's connection after any failure.
    await h.recover();
  });
});

describe('the load-in', () => {
  it('is 30 s with no row, the stored value once set, and 30 s again for a row that is not a whole number in range', async () => {
    expect(await getLoadInMs()).toBe(30_000);
    expect(await setTreeFarmTuning({ loadInSeconds: 45, moderatorId: 9 })).toMatchObject({
      loadInSeconds: 45,
    });
    expect(await getLoadInMs()).toBe(45_000);

    await h.pg.query(`UPDATE "KeyValue" SET value = $1 WHERE key = 'tree-farm:load-in-seconds'`, [
      JSON.stringify(0),
    ]);
    __clearTuningMemosForTests();
    expect(await getLoadInMs()).toBe(30_000);
  });

  // A tree past its load-in is claimed and recounted: with no ornaments it goes back to the line.
  // One still loading in is left full. Which one it is shows the wait shipping used.
  it('is the wait shipping uses', async () => {
    const fullFor40s = async () => {
      await h.pg.exec(`DELETE FROM "EventTree" WHERE slot IS NOT NULL`);
      const { rows } = await h.pg.query<{ id: number }>(
        `INSERT INTO "EventTree" (event, status, slot, "imageId", "fullAt")
         VALUES ($1, 'full', 0, 1, now() - interval '40 seconds') RETURNING id`,
        [EVENT]
      );
      return rows[0].id;
    };
    const status = async (id: number) =>
      (await h.pg.query<{ status: string }>(`SELECT status FROM "EventTree" WHERE id = $1`, [id]))
        .rows[0].status;

    await setTreeFarmTuning({ loadInSeconds: 45, moderatorId: 9 });
    const waiting = await fullFor40s();
    await shipDueTrees();
    expect(await status(waiting)).toBe('full');

    await setTreeFarmTuning({ loadInSeconds: 30, moderatorId: 9 });
    const due = await fullFor40s();
    await shipDueTrees();
    expect(await status(due)).toBe('line');
  });
});
