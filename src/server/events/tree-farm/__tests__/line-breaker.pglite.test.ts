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
  await h.pg.exec(`TRUNCATE "EventTree" RESTART IDENTITY`);
});

const failMany = async (count: number, reason: string) => {
  for (let i = 0; i < count; i++) {
    const { rows } = await h.pg.query<{ id: number }>(
      `INSERT INTO "EventTree" (event, status) VALUES ($1, 'generating') RETURNING id`,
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
    await failMany(5, collectFailReason({ ingestion: 'Pending', nsfwLevel: 0 }));
    expect(breakerSet()).toBe(true);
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

  it('alerts without pausing at fifteen scan-gate failures in an hour', async () => {
    await failMany(15, 'gate on the line');
    expect(alerted('gateFailures')).toBe(true);
    expect(breakerSet()).toBe(false);
  });
});
