import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { collectFailReason, failTree } from '~/server/events/tree-farm/line.service';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id serial PRIMARY KEY, event text NOT NULL, status text NOT NULL, slot int,
    "failReason" text, "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
/** The Redis sorted sets, by key: member -> score (ms). */
const windows = new Map<string, Map<string, number>>();
const BREAKER_KEY = `${EVENT}:line:breaker-failures`;
const breakerWindow = () => windows.get(BREAKER_KEY) ?? new Map<string, number>();
const HOUR_MS = 60 * 60 * 1000;
const seed = (id: string, score: number) =>
  windows.set(BREAKER_KEY, breakerWindow().set(id, score));
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  for (const m of ['$queryRaw', '$executeRaw'] as const)
    dbMock.dbWrite[m].mockImplementation(((...args: never[]) =>
      (h.prisma[m] as (...a: never[]) => unknown)(...args)) as never);
  redisMock.redis.set.mockReset();
  loggingMock.logToAxiom.mockReset();
  windows.clear();
  const window = (key: string) =>
    windows.get(key) ?? windows.set(key, new Map<string, number>()).get(key)!;
  redisMock.redis.zAdd.mockImplementation(
    (async (k: string, e: { score: number; value: string }) =>
      void window(k).set(e.value, e.score)) as never
  );
  redisMock.redis.zRemRangeByScore.mockImplementation((async (
    k: string,
    _min: string,
    max: number
  ) => {
    for (const [v, score] of window(k)) if (score <= max) window(k).delete(v);
  }) as never);
  redisMock.redis.zCard.mockImplementation((async (k: string) => window(k).size) as never);
  await h.pg.exec(`TRUNCATE "EventTree" RESTART IDENTITY`);
});

// Collect fails a stale scan or stuck workflow only once the tree is over an hour old.
const TWO_HOURS_AGO = `now() - interval '2 hours'`;

const failMany = async (count: number, reason: string, createdAt = 'now()') => {
  for (let i = 0; i < count; i++) {
    const { rows } = await h.pg.query<{ id: number }>(
      `INSERT INTO "EventTree" (event, status, "createdAt") VALUES ($1, 'generating', ${createdAt}) RETURNING id`,
      [EVENT]
    );
    await failTree(rows[0].id, reason);
  }
};

const breakerSet = () =>
  redisMock.redis.set.mock.calls.some(([key]) => String(key) === `${EVENT}:line:breaker`);
const alerted = (type: string) =>
  loggingMock.logToAxiom.mock.calls.some(
    ([entry]) => (entry as { payload?: { alertType?: string } }).payload?.alertType === type
  );

describe('the generation breaker', () => {
  it('opens on five orchestrator failures in an hour', async () => {
    await failMany(5, 'workflow failed');
    expect(breakerSet()).toBe(true);
    expect(alerted('breaker')).toBe(true);
  });

  // Deliberate: a scan rating a tree above PG is not an outage, and counting it pauses generation
  // and drains the buffer. The gateFailures alert is the signal for gate failures instead.
  it('does not count scan-gate failures', async () => {
    await failMany(14, 'gate: Scanned/2');
    await failMany(4, 'collect: timeout');
    expect(breakerSet()).toBe(false);
    expect(alerted('breaker')).toBe(false);
    expect(alerted('gateFailures')).toBe(false);
  });

  it('counts trees the scanner never reached, so a scanner outage still pauses generation', async () => {
    await failMany(5, collectFailReason({ ingestion: 'Pending', nsfwLevel: 0 }), TWO_HOURS_AGO);
    expect(breakerSet()).toBe(true);
  });

  it('counts workflows dropped as stuck after an hour', async () => {
    await failMany(5, 'workflow stuck: processing', TWO_HOURS_AGO);
    expect(breakerSet()).toBe(true);
  });

  it('counts the failures in the Redis window, not the failed rows', async () => {
    for (const id of ['901', '902', '903', '904']) seed(id, Date.now() - 60_000);
    await failMany(1, 'workflow failed');
    expect(breakerSet()).toBe(true);
  });

  it('alerts when the Redis window cannot be read, and does not pause', async () => {
    redisMock.redis.zAdd.mockRejectedValue(new Error('redis down') as never);
    await failMany(5, 'workflow failed');
    expect(alerted('breakerWindowError')).toBe(true);
    expect(breakerSet()).toBe(false);
  });

  it('drops failures from over an hour ago', async () => {
    for (const id of ['901', '902', '903', '904']) seed(id, Date.now() - 2 * HOUR_MS);
    await failMany(1, 'workflow failed');
    expect(breakerSet()).toBe(false);
  });

  // Red only when both guards go: the early return on an already-failed tree, and the tree id as member.
  it('counts a tree once, however often it is failed', async () => {
    await failMany(1, 'workflow failed');
    for (let i = 0; i < 4; i++) await failTree(1, 'workflow failed');
    expect(breakerWindow().size).toBe(1);
    expect(breakerSet()).toBe(false);
  });

  it('counts scans that errored, so a failing scanner still pauses generation', async () => {
    await failMany(5, collectFailReason({ ingestion: 'Error', nsfwLevel: 0 }));
    expect(breakerSet()).toBe(true);
  });

  it('counts images missing from storage, an infrastructure fault', async () => {
    await failMany(5, collectFailReason({ ingestion: 'NotFound', nsfwLevel: 0 }));
    expect(breakerSet()).toBe(true);
  });

  it('does not count a blocked image', async () => {
    await failMany(5, collectFailReason({ ingestion: 'Blocked', nsfwLevel: 0 }));
    expect(breakerSet()).toBe(false);
  });

  it('does not count a scanned image collect fails for its rating', async () => {
    await failMany(5, collectFailReason({ ingestion: 'Scanned', nsfwLevel: 2 }));
    expect(breakerSet()).toBe(false);
  });

  // 'gate on the line' fails a tree already shown, so one usually over an hour old.
  it('alerts on gate failures of trees made over an hour ago', async () => {
    await failMany(15, 'gate on the line', TWO_HOURS_AGO);
    expect(alerted('gateFailures')).toBe(true);
  });

  it('alerts without pausing at fifteen scan-gate failures in an hour', async () => {
    await failMany(15, 'gate on the line');
    expect(alerted('gateFailures')).toBe(true);
    expect(breakerSet()).toBe(false);
  });
});
