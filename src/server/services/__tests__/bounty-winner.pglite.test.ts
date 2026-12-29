import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pickExpiredBountyWinner } from '~/server/services/bounty-winner';

const BOUNTY_ID = 1;
const CREATOR_ID = 100;
const EARLY_ENTRY = 10;
const LATE_ENTRY = 20;

const SCHEMA = `
  CREATE TYPE "Currency" AS ENUM ('USD', 'BUZZ');
  CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
  CREATE TABLE "BountyEntryStat" ("bountyEntryId" int PRIMARY KEY, "reactionCountAllTime" int);
  CREATE TABLE "BountyBenefactor" (
    "bountyId" int NOT NULL, "userId" int NOT NULL, "unitAmount" int NOT NULL,
    currency "Currency" NOT NULL DEFAULT 'BUZZ', "awardedToId" int,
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
  await harness.pg.exec(`
    TRUNCATE "BountyEntry", "BountyEntryStat", "BountyBenefactor";
    INSERT INTO "BountyBenefactor" ("bountyId", "userId", "unitAmount")
      VALUES (${BOUNTY_ID}, ${CREATOR_ID}, 3000);
    INSERT INTO "BountyEntry" (id, "bountyId", "userId")
      VALUES (${EARLY_ENTRY}, ${BOUNTY_ID}, 1), (${LATE_ENTRY}, ${BOUNTY_ID}, 2);
  `);
});

const setReactions = (entryId: number, count: number) =>
  harness.pg.exec(`INSERT INTO "BountyEntryStat" VALUES (${entryId}, ${count})`);

const winnerId = async () =>
  (
    await harness.prisma.$transaction((tx) =>
      pickExpiredBountyWinner(tx, {
        bountyId: BOUNTY_ID,
        creatorId: CREATOR_ID,
        currency: 'BUZZ',
        blockedEntryIds: [],
      })
    )
  )?.id;

describe('pickExpiredBountyWinner', () => {
  it('ranks an entry without a stat row below one with reactions', async () => {
    await setReactions(LATE_ENTRY, 7);
    expect(await winnerId()).toBe(LATE_ENTRY);
  });

  it('gives a tie without stat rows to the earliest entry', async () => {
    expect(await winnerId()).toBe(EARLY_ENTRY);
  });

  it.each([
    ['earlier', EARLY_ENTRY],
    ['later', LATE_ENTRY],
  ])('ties a missing stat row with 0 reactions on the %s entry', async (_, entryWithRow) => {
    await setReactions(entryWithRow, 0);
    expect(await winnerId()).toBe(EARLY_ENTRY);
  });

  it('puts an entry a supporter already awarded first, whatever the reactions', async () => {
    await setReactions(EARLY_ENTRY, 7);
    await harness.pg.exec(`
      INSERT INTO "BountyBenefactor" VALUES (${BOUNTY_ID}, 200, 500, 'BUZZ', ${LATE_ENTRY})
    `);
    expect(await winnerId()).toBe(LATE_ENTRY);
  });
});
