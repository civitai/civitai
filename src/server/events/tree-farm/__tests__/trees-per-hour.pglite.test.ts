import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  countShippedTree,
  getTreesPerHour,
  hourField,
  refreshTreesPerHour,
  treesPerHourKey,
} from '~/server/events/tree-farm/trees-per-hour';
import {
  TREE_FARM_2026_ENDS_AT as ENDS_AT,
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "shippedAt" timestamp(3)
  );
`;
const HOUR_MS = 60 * 60_000;
const at = (hours: number, minutes = 0) =>
  new Date(START.getTime() + hours * HOUR_MS + minutes * 60_000);
const hourOf = (hours: number) => at(hours).toISOString().slice(0, 13);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
let hash: Map<string, string> | undefined;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.pg.exec(`TRUNCATE "EventTree"`);
  dbMock.dbRead.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  hash = undefined;
  const r = redisMock.redis;
  r.hGet.mockImplementation(async (_key: string, field: string) => hash?.get(field) ?? null);
  r.expire.mockImplementation(async () => true);
  r.hSet.mockImplementation(async (key: string, fields: Record<string, string>) => {
    expect(key).toBe(treesPerHourKey);
    hash ??= new Map();
    for (const [f, v] of Object.entries(fields)) hash.set(f, v);
    return 0;
  });
  r.hGetAll.mockImplementation(async () => Object.fromEntries(hash ?? []));
  r.hIncrBy.mockImplementation(async (_key: string, field: string, by: number) => {
    hash ??= new Map();
    const next = Number(hash.get(field) ?? 0) + by;
    hash.set(field, String(next));
    return next;
  });
});

async function ship(id: number, shippedAt: Date, status = 'shipped', event = EVENT) {
  await h.pg.query(
    `INSERT INTO "EventTree" (id, event, status, "shippedAt") VALUES ($1, $2, $3, $4)`,
    [id, event, status, shippedAt.toISOString().replace('Z', '')]
  );
}

describe('trees per hour', () => {
  it('rebuilds every hour since the start when the hash is missing', async () => {
    await ship(1, at(0, 10));
    await ship(2, at(0, 50));
    await ship(3, at(2, 5));
    await ship(4, at(2, 6), 'failed');
    await ship(5, at(2, 7), 'shipped', 'other-event');

    const result = await refreshTreesPerHour(at(3, 30));
    expect(result).toEqual({ rebuilt: true, hours: 4 });
    expect(await getTreesPerHour(at(3, 30))).toEqual([
      { hour: hourOf(0), shipped: 2 },
      { hour: hourOf(1), shipped: 0 },
      { hour: hourOf(2), shipped: 1 },
      { hour: hourOf(3), shipped: 0 },
    ]);
  });

  it('recounts the last 48 hours, undoing an increment for a tree that later failed', async () => {
    await ship(1, at(60, 5));
    await refreshTreesPerHour(at(60, 30));
    // Ship, then the gate pulls it: the increment stays in Redis until the recount.
    // An hour with no other ship, so only a written zero can undo it.
    await countShippedTree(at(61, 10));
    await ship(2, at(61, 10), 'failed');
    expect((await getTreesPerHour(at(61, 15))).at(-1)).toEqual({ hour: hourOf(61), shipped: 1 });

    const result = await refreshTreesPerHour(at(61, 20));
    expect((await getTreesPerHour(at(61, 20))).slice(-2)).toEqual([
      { hour: hourOf(60), shipped: 1 },
      { hour: hourOf(61), shipped: 0 },
    ]);
    expect(result).toEqual({ rebuilt: false, hours: 49 });
  });

  it('rebuilds from the start when a ship recreated a lost hash before the job ran', async () => {
    await ship(1, at(0, 10));
    await ship(2, at(60, 5));
    // The hash was evicted; the next ship's increment recreates it holding only its own hour.
    await countShippedTree(at(60, 5));

    const result = await refreshTreesPerHour(at(60, 30));
    expect((await getTreesPerHour(at(60, 30)))[0]).toEqual({ hour: hourOf(0), shipped: 1 });
    expect(result).toEqual({ rebuilt: true, hours: 61 });
  });

  it('charts no hour after the end, counting the end-of-event ships in the last hour', async () => {
    const lastHour = hourField(new Date(ENDS_AT.getTime() - 1));
    const justBefore = new Date(ENDS_AT.getTime() - 60_000);
    const endShip = new Date(ENDS_AT.getTime() + 60_000);
    await ship(1, justBefore);
    await ship(2, endShip);
    await countShippedTree(justBefore);
    await countShippedTree(endShip);
    const afterEnd = new Date(ENDS_AT.getTime() + 5 * HOUR_MS);
    expect((await getTreesPerHour(afterEnd)).at(-1)).toEqual({ hour: lastHour, shipped: 2 });

    // The recount agrees, and writes no hour past the end.
    await refreshTreesPerHour(afterEnd);
    expect((await getTreesPerHour(afterEnd)).at(-1)).toEqual({ hour: lastHour, shipped: 2 });
    expect([...(hash?.keys() ?? [])].sort().at(-1)).toBe(lastHour);
  });

  it('counts a ship into its UTC hour, and none before the start', async () => {
    await countShippedTree(new Date(START.getTime() - 1));
    expect(hash).toBeUndefined();
    await countShippedTree(at(1, 59));
    await countShippedTree(at(1, 59));
    expect((await getTreesPerHour(at(1, 59))).at(-1)).toEqual({ hour: hourOf(1), shipped: 2 });
  });
});
