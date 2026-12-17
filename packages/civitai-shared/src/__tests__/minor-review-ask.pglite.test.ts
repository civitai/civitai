import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MINOR_PLAIN_ACCEPT_CLEARS_AT,
  ownerAskedMinorReviewSql,
  ownerSelfFlagUnruledSql,
  unansweredMinorReviewRequestSql,
} from '../minor-review-activity';
import { NsfwLevel } from '../browsing-levels';

const IMAGE = 1;
const OWNER = 99;
const MOD = 5;
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL, minor boolean NOT NULL);
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL);`);
});
afterAll(() => db.close());
beforeEach(() => db.exec(`DELETE FROM "Image"; DELETE FROM "ModActivity";`));

/** Rows on IMAGE, oldest first, one minute apart. */
const logged = (rows: [userId: number, activity: string, details: object][]) =>
  db.exec(
    rows
      .map(
        ([userId, activity, details], i) => `INSERT INTO "ModActivity"
          ("userId", "entityType", activity, "entityId", details, "createdAt")
          VALUES (${userId}, 'image', '${activity}', ${IMAGE}, '${JSON.stringify(details)}',
            now() - interval '${60 - i} minutes')`
      )
      .join(';')
  );

const asks = async () =>
  (
    await db.query<{ request: boolean; asked: boolean }>(
      `SELECT ${unansweredMinorReviewRequestSql(String(IMAGE))} AS request,
        ${ownerAskedMinorReviewSql(String(IMAGE))} AS asked`
    )
  ).rows[0];

// The answer path (the owner's notice) reads the requests-only variant and the queue's badge reads the
// one that also counts the owner's own flag. On a history with no owner flag they must agree.
describe('the two owner-ask variants', () => {
  it.each([
    ['nothing logged', [], false],
    ['an open request', [[OWNER, 'requestMinorReview', { by: 'owner' }]], true],
    [
      'a request a kept accept answered',
      [
        [OWNER, 'requestMinorReview', { by: 'owner' }],
        [MOD, 'minorQueueAccept', { minor: true }],
      ],
      false,
    ],
    [
      'a request after the last ruling',
      [
        [MOD, 'clearMinor', { minor: false }],
        [OWNER, 'requestMinorReview', { by: 'owner' }],
      ],
      true,
    ],
    [
      "a request the main app's unblock answered",
      [
        [OWNER, 'requestMinorReview', { by: 'owner' }],
        [MOD, 'review', { queue: 'minor' }],
      ],
      false,
    ],
  ] as const)('agree on %s', async (_name, rows, open) => {
    await logged(rows as never);
    expect(await asks()).toEqual({ request: open, asked: open });
  });

  it("differ only by the owner's own flag, which counts as asking but is no request", async () => {
    await logged([[OWNER, 'minor:true', { by: 'owner' }]]);
    expect(await asks()).toEqual({ request: false, asked: true });
  });

  it("do not read a moderator's own minor:true as the owner asking", async () => {
    await logged([[MOD, 'minor:true', {}]]);
    expect(await asks()).toEqual({ request: false, asked: false });
  });
});

describe('the R threshold', () => {
  it('is R', () => expect(MINOR_PLAIN_ACCEPT_CLEARS_AT).toBe(NsfwLevel.R));

  // The owner's-flag hold refuses a plain accept exactly where a plain accept would clear the flag.
  it.each([
    [NsfwLevel.PG13, false],
    [NsfwLevel.R, true],
  ])('holds an owner-flagged image at %i: %s', async (nsfwLevel, held) => {
    await db.exec(`INSERT INTO "Image" VALUES (${IMAGE}, ${nsfwLevel}, true)`);
    await logged([[OWNER, 'minor:true', { by: 'owner' }]]);
    const { rows } = await db.query<{ held: boolean }>(
      `SELECT ${ownerSelfFlagUnruledSql('i')} AS held FROM "Image" i WHERE id = ${IMAGE}`
    );
    expect(rows[0].held).toBe(held);
  });
});
