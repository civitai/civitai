import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  claimDraftSlug,
  deleteExpiredDraft,
  draftExpiryCutoff,
} from '~/server/services/blocks/draft-listing-reservation';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * The supersede's DELETE re-checks, in its own WHERE, everything the read before it decided on
 * (#12500 Y3). The read may come from a lagging replica: it can say a draft is expired and its
 * owner has no request when the owner has just submitted. Run against real SQL (PGlite), with only
 * the columns the statement reads.
 */
const db = { pg: null as unknown as PGlite };
const DAY = 24 * 60 * 60 * 1000;
const OWNER = 101;
const OTHER = 202;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

beforeAll(async () => {
  db.pg = new PGlite();
  await db.pg.exec(`
    CREATE TABLE "app_listings" (
      "id" text PRIMARY KEY, "slug" text UNIQUE NOT NULL, "kind" text NOT NULL,
      "status" text NOT NULL, "app_block_id" text, "revision_of_id" text,
      "user_id" int NOT NULL, "updated_at" timestamptz NOT NULL
    );
    CREATE TABLE "app_listing_screenshots" (
      "id" text PRIMARY KEY, "app_listing_id" text NOT NULL, "updated_at" timestamptz NOT NULL
    );
    CREATE TABLE "app_block_publish_requests" (
      "id" text PRIMARY KEY, "slug" text NOT NULL, "submitted_by_user_id" int NOT NULL,
      "status" text NOT NULL, "submitted_at" timestamptz NOT NULL, "reviewed_at" timestamptz
    );
  `);
});
afterAll(() => db.pg?.close());

beforeEach(async () => {
  await db.pg.exec(
    `DELETE FROM "app_listings"; DELETE FROM "app_block_publish_requests"; DELETE FROM "app_listing_screenshots";`
  );
  await db.pg.query(
    `INSERT INTO "app_listings" VALUES ('apl_old', 'todo-list', 'onsite', 'draft', NULL, NULL, $1, $2)`,
    [OWNER, daysAgo(40)]
  );
});

const write = () => ({ $executeRaw: pgliteRaw(db.pg, { intParams: true }).executeRaw } as never);
const remaining = async () =>
  (await db.pg.query<{ id: string }>(`SELECT "id" FROM "app_listings"`)).rows.map((r) => r.id);
const request = (status: string, submittedAt: Date, reviewedAt: Date | null = null) =>
  db.pg.query(`INSERT INTO "app_block_publish_requests" VALUES ($1, 'todo-list', $2, $3, $4, $5)`, [
    `pubreq_${status}_${submittedAt.getTime()}`,
    OWNER,
    status,
    submittedAt,
    reviewedAt,
  ]);
const del = () =>
  deleteExpiredDraft(write(), { id: 'apl_old', userId: OWNER, cutoff: draftExpiryCutoff() });

describe('the supersede delete', () => {
  it('positive control: an expired draft with no activity is deleted', async () => {
    expect(await del()).toBe(1);
    expect(await remaining()).toEqual([]);
  });

  it.each([
    ['a pending request', 'pending', daysAgo(60), null],
    ['an approved request', 'approved', daysAgo(60), daysAgo(59)],
    ['a request decided recently', 'rejected', daysAgo(60), daysAgo(1)],
    ['a request submitted recently', 'withdrawn', daysAgo(2), null],
  ] as const)('deletes nothing when the owner has %s', async (_, status, submitted, reviewed) => {
    await request(status, submitted, reviewed);
    expect(await del()).toBe(0);
    expect(await remaining()).toEqual(['apl_old']);
  });

  it('deletes nothing when a screenshot of the draft was added or changed recently', async () => {
    await db.pg.query(`INSERT INTO "app_listing_screenshots" VALUES ('apls_1', 'apl_old', $1)`, [
      daysAgo(1),
    ]);
    expect(await del()).toBe(0);
    expect(await remaining()).toEqual(['apl_old']);
    // An old screenshot is no activity.
    await db.pg.query(`UPDATE "app_listing_screenshots" SET "updated_at" = $1`, [daysAgo(30)]);
    expect(await del()).toBe(1);
  });

  it('a request of ANOTHER user for the same name does not keep the draft', async () => {
    await db.pg.query(
      `INSERT INTO "app_block_publish_requests" VALUES ('pubreq_x', 'todo-list', $1, 'rejected', $2, $2)`,
      [OTHER, daysAgo(1)]
    );
    expect(await del()).toBe(1);
  });

  it('a stale read says request-less, the owner has a pending request: nothing is deleted', async () => {
    await request('pending', daysAgo(0));
    // The replica has not seen the request yet.
    const staleRead = {
      appListing: {
        findFirst: async () => ({
          id: 'apl_old',
          kind: 'onsite',
          status: 'draft',
          appBlockId: null,
          revisionOfId: null,
          userId: OWNER,
          updatedAt: daysAgo(40),
        }),
      },
      appBlockPublishRequest: { findFirst: async () => null },
      appListingScreenshot: { findMany: async () => [] },
    } as never;
    expect(
      await claimDraftSlug(
        { read: staleRead, write: write() },
        { slug: 'todo-list', userId: OTHER }
      )
    ).toBe('taken');
    expect(await remaining()).toEqual(['apl_old']);
  });
});
