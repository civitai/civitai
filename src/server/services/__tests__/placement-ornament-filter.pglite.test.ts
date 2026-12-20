import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * `notOrnamentHangWhere` against the real Prisma JSON filter: a Tree Farm hang is out, and a plain
 * sticker is in whether its `data` has no `event` key or a different one. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { notOrnamentHangWhere } = await import('~/server/services/placement-count-predicates');
const { TREE_FARM_2026_EVENT: EVENT } = await import('~/shared/constants/treefarm2026.constants');

const SCHEMA = `
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, "placerId" int NOT NULL DEFAULT 1, data jsonb NOT NULL DEFAULT '{}'
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

it('drops ornament hangs and keeps every other sticker placement', async () => {
  const rows: [number, object][] = [
    [701, { cosmeticId: 5 }],
    [702, { cosmeticId: 6, event: EVENT, treeId: 9, waiver: 'event' }],
    [703, { cosmeticId: 7, event: 'some-other-event' }],
    [704, {}],
  ];
  for (const [id, data] of rows)
    await h.pg.query(`INSERT INTO "Placement" (id, data) VALUES ($1, $2)`, [
      id,
      JSON.stringify(data),
    ]);

  const kept = await h.prisma.placement.findMany({
    where: { ...notOrnamentHangWhere },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  expect(kept.map((r) => r.id)).toEqual([701, 703, 704]);
});
