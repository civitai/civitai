import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getShippedTreeNumbers, treeNumberSql } from '~/server/events/tree-farm/line.service';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * "Tree N" on the line, on a real Postgres. Justin asked that the tree replacing the first one shipped
 * reads Tree 4, not the slot's Tree 1 again; the event lead ruled the number stable once shown, so a
 * tree that fails after it was staged keeps its number and leaves a gap. Ids and times invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL,
    "stagedAt" timestamp(3), "shippedAt" timestamp(3), "imageId" int
  );
`;

const at = (hours: number) => new Date(START.getTime() + hours * 60 * 60 * 1000);
// Launch day: 10 shipped and 14 was pulled off the line in the preview; 11-13 staged in the preview
// and on the line at START;
// 11 ships after START; 15 replaces it and is pulled off the line, 16 replaces 15; 17 failed before
// it was ever staged; 20 is another event's.
const TREES = [
  { id: 10, status: 'shipped', stagedAt: at(-30), shippedAt: at(-29) },
  { id: 11, status: 'shipped', stagedAt: at(-20), shippedAt: at(1) },
  { id: 12, status: 'line', stagedAt: at(-19) },
  { id: 14, status: 'failed', stagedAt: at(-18.5) },
  { id: 13, status: 'line', stagedAt: at(-18) },
  { id: 15, status: 'failed', stagedAt: at(1) },
  { id: 16, status: 'line', stagedAt: at(1.5) },
  { id: 17, status: 'failed', stagedAt: null },
  { id: 20, status: 'line', stagedAt: at(-40), event: 'other' },
] as const;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  for (const t of TREES)
    await h.prisma.$executeRaw`
      INSERT INTO "EventTree" (id, event, status, "stagedAt", "shippedAt", "imageId")
      VALUES (${t.id}, ${'event' in t ? t.event : EVENT}, ${t.status}, ${t.stagedAt},
        ${'shippedAt' in t ? t.shippedAt : null}, ${t.id * 10})
    `;
});
afterAll(() => h?.stop());

const numbers = async (now: Date, ids = [12, 13, 16]) =>
  Object.fromEntries(
    (
      await h.prisma.$queryRaw<{ id: number; number: number }[]>`
        SELECT t.id, ${treeNumberSql(now)} AS number FROM "EventTree" t
        WHERE t.id = ANY(${ids}) ORDER BY t.id
      `
    ).map((r) => [r.id, r.number])
  );

describe('Tree N on the line', () => {
  it('launch day reads Trees 1 to 3 however many trees the preview shipped or pulled', async () => {
    // The event lead's call. Counting the preview pull (14) would read 2 to 4.
    expect(await numbers(at(2), [11, 12, 13])).toEqual({ 11: 1, 12: 2, 13: 3 });
  });

  it('after launch a pulled tree keeps its number: its replacement reads Tree 5, leaving a gap', async () => {
    // Do not go back to numbering by slot: that showed a replacement as Tree 1 again. The event lead chose stable numbers with gaps over renumbering (Tree 7 must not become Tree 6).
    // Counting only live and shipped trees would read 16 as Tree 4 here.
    expect(await numbers(at(2))).toEqual({ 12: 2, 13: 3, 16: 5 });
  });

  it('before launch the preview ships still count, so a preview replacement continues the count', async () => {
    expect(await numbers(at(-1))).toEqual({ 12: 3, 13: 5, 16: 7 });
  });
});

describe('Tree N under a shipped tree', () => {
  afterEach(() => {
    vi.useRealTimers();
    dbMock.dbRead.$queryRaw.mockReset();
  });

  it('labels the shipped trees the list asks about by image, with the line numbering', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(2));
    dbMock.dbRead.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    // 110 is tree 11 (shipped after START); 120 is still on the line; 999 is no tree.
    expect(await getShippedTreeNumbers([110, 120, 999])).toEqual({ 110: 1 });
  });
});
