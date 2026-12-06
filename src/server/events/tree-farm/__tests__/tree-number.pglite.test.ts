import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { treeNumberSql } from '~/server/events/tree-farm/line.service';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * "Tree N" on the line, on a real Postgres. Justin asked that the tree replacing the first one shipped
 * reads Tree 4, not the slot's Tree 1 again: a running count that skips failed trees (no gaps) and,
 * from START, the preview's ships. Ids and times invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL,
    "stagedAt" timestamp(3), "shippedAt" timestamp(3)
  );
`;

const at = (hours: number) => new Date(START.getTime() + hours * 60 * 60 * 1000);
// Launch day: 10 shipped in the preview; 11-13 staged in the preview and on the line at START;
// 14 failed off the line; 11 ships after START and 15 replaces it; 20 is another event's.
const TREES = [
  { id: 10, status: 'shipped', stagedAt: at(-30), shippedAt: at(-29) },
  { id: 11, status: 'shipped', stagedAt: at(-20), shippedAt: at(1) },
  { id: 12, status: 'line', stagedAt: at(-19) },
  { id: 14, status: 'failed', stagedAt: at(-18.5) },
  { id: 13, status: 'line', stagedAt: at(-18) },
  { id: 15, status: 'line', stagedAt: at(1) },
  { id: 20, status: 'line', stagedAt: at(-40), event: 'other' },
] as const;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  for (const t of TREES)
    await h.prisma.$executeRaw`
      INSERT INTO "EventTree" (id, event, status, "stagedAt", "shippedAt")
      VALUES (${t.id}, ${'event' in t ? t.event : EVENT}, ${t.status}, ${t.stagedAt},
        ${'shippedAt' in t ? t.shippedAt : null})
    `;
});
afterAll(() => h?.stop());

const numbers = async (now: Date) =>
  Object.fromEntries(
    (
      await h.prisma.$queryRaw<{ id: number; number: number }[]>`
        SELECT t.id, ${treeNumberSql(now)} AS number FROM "EventTree" t
        WHERE t.status = 'line' AND t.event = ${EVENT} ORDER BY t.id
      `
    ).map((r) => [r.id, r.number])
  );

describe('Tree N on the line', () => {
  it('after launch the first replacement reads Tree 4: preview ships and failed trees leave the count', async () => {
    // Do not go back to numbering by slot: that showed the replacement as Tree 1 again.
    expect(await numbers(at(2))).toEqual({ 12: 2, 13: 3, 15: 4 });
  });

  it('before launch the preview ships still count, so a preview replacement continues the count', async () => {
    expect(await numbers(at(-1))).toEqual({ 12: 3, 13: 4, 15: 5 });
  });
});
