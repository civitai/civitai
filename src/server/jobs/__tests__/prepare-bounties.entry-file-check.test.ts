import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FileCheck from '~/server/services/bounty-entry-file-check.service';

const { executedStatements, mockSettle, mockCheckOn } = vi.hoisted(() => ({
  executedStatements: [] as string[],
  mockSettle: vi.fn(async () => true),
  mockCheckOn: vi.fn(async () => true),
}));

vi.mock('~/server/jobs/job', () => ({
  createJob: (name: string, cron: string, fn: (ctx: unknown) => unknown) => ({
    name,
    cron,
    run: () => fn({}),
  }),
  getJobDate: async () => [new Date(0), vi.fn()],
}));
vi.mock('~/utils/logging', () => ({ createLogger: () => vi.fn() }));
vi.mock('~/server/utils/errorHandling', () => ({ handleLogError: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    bounty = vi.fn(() => Promise.resolve());
    bountyEntry = vi.fn(() => Promise.resolve());
  },
}));
vi.mock('~/server/services/bounty.service', () => ({
  settleBountyPayout: mockSettle,
  retryUnsettledBountyPayouts: vi.fn(),
  deleteSettledKeptBounties: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({ bountiesSearchIndex: { queueUpdate: vi.fn() } }));
vi.mock('~/server/email/templates', () => {
  const template = { send: vi.fn(() => Promise.resolve()) };
  return {
    bountyAutomaticallyAwardedEmail: template,
    bountyExpiredEmail: template,
    bountyExpiredReminderEmail: template,
    bountyRefundedEmail: template,
  };
});
vi.mock('~/server/services/bounty-entry-file-check.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FileCheck>()),
  isBountyEntryFileCheckOn: mockCheckOn,
}));

import { bountyJobs } from '~/server/jobs/prepare-bounties';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The expiry auto-award never picks an entry whose files are another user's model, nor one whose
 * entrant has a block either way with the host.
 */

const BOUNTY_ID = 4321;
const BLOCKED_ENTRY = 98;
const CLEAN_ENTRY = 99;
const CHECKED = { hashCheckedAt: '2026-10-20T00:00:00Z' };

loggingMock.logToAxiom.mockImplementation(() => ({ catch: vi.fn() }));
dbMock.dbWrite.$executeRawUnsafe.mockImplementation(async (sql: string) => {
  executedStatements.push(sql);
  return 1;
});

const runPrepareBounties = () =>
  (bountyJobs as unknown as { name: string; run: () => Promise<void> }[])
    .find((j) => j.name === 'prepare-bounties')!
    .run();

function expiredLoraBounty(entryFiles: { entryId: number; metadata: object }[]) {
  dbMock.dbWrite.bounty.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { id: BOUNTY_ID, userId: 1, name: 'b', user: { id: 1, email: 'owner@example.com' } },
    ])
    .mockResolvedValue([]);
  dbMock.dbWrite.bounty.findUnique.mockResolvedValue({ type: 'LoraCreation' });
  dbMock.dbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = strings.join('');
    if (sql.includes('FOR UPDATE')) return [{ complete: false, refunded: false }];
    if (sql.includes('SELECT currency FROM "BountyBenefactor"')) return [{ currency: 'BUZZ' }];
    if (sql.includes('bf."awardedAt" IS NULL LIMIT 1')) return [{ one: 1 }];
    if (sql.includes('JOIN "File" f')) return entryFiles;
    if (sql.includes('FROM "BountyEntry" be')) return [{ id: CLEAN_ENTRY, userId: 7 }];
    return [];
  });
}

/** The entry ids the winner query was told to leave out. */
const excludedFromWinner = () => {
  const call = dbMock.dbWrite.$queryRaw.mock.calls.find(([strings]) => {
    const sql = (strings as TemplateStringsArray).join('');
    return sql.includes('FROM "BountyEntry" be') && !sql.includes('JOIN "File" f');
  });
  return call?.slice(1).find(Array.isArray);
};

beforeEach(() => {
  executedStatements.length = 0;
  vi.clearAllMocks();
  mockCheckOn.mockResolvedValue(true);
});

describe('prepare-bounties auto-award, entry file check', () => {
  it("leaves out an entry whose file is another user's model", async () => {
    expiredLoraBounty([
      { entryId: BLOCKED_ENTRY, metadata: { ...CHECKED, blockedReason: 'other-users-model' } },
      { entryId: CLEAN_ENTRY, metadata: CHECKED },
    ]);

    await runPrepareBounties();

    expect(excludedFromWinner()).toEqual([BLOCKED_ENTRY]);
    expect(mockSettle).toHaveBeenCalled();
  });

  it('waits, awarding nothing, while any entry file is unchecked', async () => {
    expiredLoraBounty([
      { entryId: CLEAN_ENTRY, metadata: CHECKED },
      { entryId: BLOCKED_ENTRY, metadata: {} },
    ]);

    await runPrepareBounties();

    expect(excludedFromWinner()).toBeUndefined();
    expect(executedStatements).toEqual([]);
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it('control: with the check off, no entry is left out and nothing waits', async () => {
    mockCheckOn.mockResolvedValue(false);
    expiredLoraBounty([{ entryId: BLOCKED_ENTRY, metadata: {} }]);

    await runPrepareBounties();

    expect(excludedFromWinner()).toEqual([]);
    expect(mockSettle).toHaveBeenCalled();
  });
});

describe('prepare-bounties auto-award, blocks with the host', () => {
  const HOST = 1;
  const TOP = 10; // most reactions: wins unless passed over
  const NEXT = 11;
  const db = { pg: null as unknown as PGlite };

  beforeAll(async () => {
    db.pg = new PGlite();
    // The winner query runs for real against this; the job's other reads stay canned.
    await db.pg.exec(`
      CREATE TYPE "Currency" AS ENUM ('BUZZ');
      CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int, "userId" int);
      CREATE TABLE "BountyEntryStat" ("bountyEntryId" int, "reactionCountAllTime" int);
      CREATE TABLE "BountyBenefactor" (
        "bountyId" int, "userId" int, "unitAmount" int, currency "Currency",
        "awardedToId" int, "awardedAt" timestamp
      );
      CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
      CREATE TABLE "UserEngagement" (
        "userId" int, "targetUserId" int, type "UserEngagementType",
        PRIMARY KEY ("userId", "targetUserId")
      );
      INSERT INTO "BountyBenefactor" VALUES (${BOUNTY_ID}, ${HOST}, 100, 'BUZZ', NULL, NULL);
      INSERT INTO "BountyEntry" VALUES (${TOP}, ${BOUNTY_ID}, 20), (${NEXT}, ${BOUNTY_ID}, 21);
      INSERT INTO "BountyEntryStat" VALUES (${TOP}, 50), (${NEXT}, 5);
    `);
  });
  afterAll(() => db.pg?.close());

  const expiredBounty = () => {
    mockCheckOn.mockResolvedValue(false);
    dbMock.dbWrite.bounty.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: BOUNTY_ID, userId: HOST, name: 'b', user: { id: HOST, email: 'owner@example.com' } },
      ])
      .mockResolvedValue([]);
    dbMock.dbWrite.bounty.findUnique.mockResolvedValue({ type: 'ModelCreation' });
    const winnerQuery = pgliteRaw(db.pg).queryRaw;
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = strings.join('');
      if (sql.includes('FOR UPDATE')) return [{ complete: false, refunded: false }];
      if (sql.includes('SELECT currency FROM "BountyBenefactor"')) return [{ currency: 'BUZZ' }];
      if (sql.includes('bf."awardedAt" IS NULL LIMIT 1')) return [{ one: 1 }];
      if (sql.includes('FROM "BountyEntry" be')) return winnerQuery(strings, ...values);
      return [];
    }) as never);
  };
  const block = (by: number, target: number) =>
    db.pg.query(`INSERT INTO "UserEngagement" VALUES ($1, $2, 'Block')`, [by, target]);
  const awardedEntry = () =>
    executedStatements.map((sql) => sql.match(/SET "awardedToId" = (\d+)/)?.[1]).find(Boolean);
  const refunded = () => executedStatements.some((sql) => sql.includes('"refunded" = true'));

  beforeEach(async () => {
    await db.pg.exec(`DELETE FROM "UserEngagement"`);
    expiredBounty();
  });

  it('control: with no block, the top entry wins', async () => {
    await runPrepareBounties();
    expect(awardedEntry()).toBe(String(TOP));
  });

  it.each([
    ['the host blocked the top entrant', [HOST, 20]],
    ['the top entrant blocked the host', [20, HOST]],
  ] as const)('passes over the top entry when %s', async (_, [by, target]) => {
    await block(by, target);
    await runPrepareBounties();
    expect(awardedEntry()).toBe(String(NEXT));
    expect(refunded()).toBe(false);
  });

  it('takes the no-entries path when every entrant has a block with the host', async () => {
    await block(HOST, 20);
    await block(21, HOST);
    await runPrepareBounties();
    expect(awardedEntry()).toBeUndefined();
    expect(refunded()).toBe(true);
  });

  it('ignores a block that does not involve the host', async () => {
    await block(21, 20);
    await runPrepareBounties();
    expect(awardedEntry()).toBe(String(TOP));
  });
});
