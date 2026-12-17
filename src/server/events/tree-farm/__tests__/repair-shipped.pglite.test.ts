import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { shippedToRepair } from '~/server/events/tree-farm/line.service';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id serial PRIMARY KEY, event text NOT NULL, status text NOT NULL, "postId" int,
    "shippedAt" timestamp(3), "shipDoneAt" timestamp(3)
  );
  CREATE TABLE "Post" (id int PRIMARY KEY, metadata jsonb);
  CREATE TABLE "JobQueue" ("entityType" text NOT NULL, "entityId" int NOT NULL, type text NOT NULL);
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  dbMock.dbWrite.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  await h.pg.exec(`TRUNCATE "EventTree", "Post"`);
});

describe('the ship repair', () => {
  // A taken-down tree's publish throws every run and leaves shipDoneAt NULL, so if repair kept
  // picking them, the oldest ten would hold every slot for good. Do not "simplify" the filter away.
  it('skips trees whose post is taken down, so a newer unfinished tree is still repaired', async () => {
    await h.pg.query(
      `INSERT INTO "Post" (id, metadata)
       SELECT g, '{"takedown": {"manual": {"kind": "rules"}}}'::jsonb FROM generate_series(1, 11) g`
    );
    await h.pg.query(`INSERT INTO "Post" (id, metadata) VALUES (100, '{}'), (101, NULL)`);
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "postId", "shippedAt")
       SELECT g, $1, 'shipped', g, now() - interval '1 day' + make_interval(secs => g)
       FROM generate_series(1, 11) g`,
      [EVENT]
    );
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "postId", "shippedAt", "shipDoneAt") VALUES
         (100, $1, 'shipped', 100, now() - interval '1 hour', NULL),
         (101, $1, 'shipped', 101, now() - interval '30 minutes', NULL),
         (102, $1, 'shipped', 100, now() - interval '20 minutes', now()),
         (103, $1, 'shipped', 100, now(), NULL)`,
      [EVENT]
    );

    expect(await shippedToRepair()).toEqual([{ id: 100 }, { id: 101 }]);
  });
});
