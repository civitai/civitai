import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FileCheck from '~/server/services/bounty-entry-file-check.service';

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
  settleBountyPayout: vi.fn(async () => true),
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
  isBountyEntryFileCheckOn: vi.fn(async () => false),
}));

import { bountyJobs } from '~/server/jobs/prepare-bounties';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/** The expiry auto-award's winner query on real SQL. */

const BOUNTY_ID = 1;
const CREATOR_ID = 100;
const EARLY_ENTRY = 10;
const LATE_ENTRY = 20;

const SCHEMA = `
  CREATE TYPE "Currency" AS ENUM ('USD', 'BUZZ');
  CREATE TABLE "Bounty" (
    id int PRIMARY KEY, "userId" int, complete boolean NOT NULL DEFAULT false,
    refunded boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
    availability text NOT NULL DEFAULT 'Public', meta jsonb,
    "payoutRecordedAt" timestamp(3), "payoutSettledAt" timestamp(3), "payoutWinnerUserId" int
  );
  CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
  CREATE TABLE "BountyEntryStat" ("bountyEntryId" int PRIMARY KEY, "reactionCountAllTime" int);
  CREATE TABLE "BountyBenefactor" (
    "bountyId" int NOT NULL, "userId" int NOT NULL, "unitAmount" int NOT NULL,
    currency "Currency" NOT NULL DEFAULT 'BUZZ', "awardedToId" int, "awardedAt" timestamp(3),
    PRIMARY KEY ("bountyId", "userId")
  );
  CREATE TABLE "UserEngagement" ("userId" int NOT NULL, "targetUserId" int NOT NULL, type text NOT NULL);
`;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await harness?.stop();
});

beforeEach(async () => {
  vi.clearAllMocks();
  dbMock.dbWrite.bounty.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: BOUNTY_ID, userId: CREATOR_ID, name: 'b', user: null }]);
  dbMock.dbWrite.$transaction.mockImplementation((fn: never) => harness.prisma.$transaction(fn));
  await harness.pg.exec(`
    TRUNCATE "Bounty", "BountyEntry", "BountyEntryStat", "BountyBenefactor";
    INSERT INTO "Bounty" (id, "userId") VALUES (${BOUNTY_ID}, ${CREATOR_ID});
    INSERT INTO "BountyBenefactor" ("bountyId", "userId", "unitAmount")
      VALUES (${BOUNTY_ID}, ${CREATOR_ID}, 3000);
    INSERT INTO "BountyEntry" (id, "bountyId", "userId")
      VALUES (${EARLY_ENTRY}, ${BOUNTY_ID}, 1), (${LATE_ENTRY}, ${BOUNTY_ID}, 2);
  `);
});

const setReactions = (entryId: number, count: number) =>
  harness.pg.exec(`INSERT INTO "BountyEntryStat" VALUES (${entryId}, ${count})`);

/** Runs the job and returns the entry the creator's Buzz went to. */
async function awardedEntry() {
  await (bountyJobs as unknown as { name: string; run: () => Promise<void> }[])
    .find((j) => j.name === 'prepare-bounties')!
    .run();
  const { rows } = await harness.pg.query<{ awardedToId: number | null }>(
    `SELECT "awardedToId" FROM "BountyBenefactor" WHERE "userId" = ${CREATOR_ID}`
  );
  return rows[0].awardedToId;
}

describe('prepare-bounties auto-award, winner ranking', () => {
  it('ranks an entry without a stat row below one with reactions', async () => {
    await setReactions(LATE_ENTRY, 7);
    expect(await awardedEntry()).toBe(LATE_ENTRY);
  });

  it('gives a tie without stat rows to the earliest entry', async () => {
    expect(await awardedEntry()).toBe(EARLY_ENTRY);
  });

  it('ranks a missing stat row the same as 0 reactions', async () => {
    await setReactions(LATE_ENTRY, 0);
    expect(await awardedEntry()).toBe(EARLY_ENTRY);
  });

  it('puts an entry a supporter already awarded first, whatever the reactions', async () => {
    await setReactions(EARLY_ENTRY, 7);
    await harness.pg.exec(`
      INSERT INTO "BountyBenefactor" VALUES (${BOUNTY_ID}, 200, 500, 'BUZZ', ${LATE_ENTRY}, now())
    `);
    expect(await awardedEntry()).toBe(LATE_ENTRY);
  });
});
