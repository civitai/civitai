import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listingOfAnswer, type ListingManifestText } from '@civitai/app-assistant';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  assistantListingAccess,
  readAssistantListing,
  type AssistantListingDb,
} from '~/server/services/app-assistant/assistant-listing.service';
import type { AccessDb } from '~/server/services/blocks/app-access.service';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * App Assistant's read of the user's own store listing (listing first, then submit; operator
 * decision 2026-12-14), run with its real Prisma queries and raw SQL against PGlite: the owner and
 * slug scoping of every WHERE, the draft it creates, and the guarded supersede of an expired one.
 * Only the two answers that need other services are passed in: whether the key is one of the
 * user's App Assistant sandboxes, and whether they may ship an approved app.
 *
 *  - With `ensure`, an app with no listing gets the pre-approval DRAFT a first submit mints (the
 *    same create, `createOnsiteDraftListing`), and nothing is put in the review queue.
 *  - Its status is its owner's newest request's: a submit moves it to `in_review`.
 *  - A store slug is global and App Assistant keys are per user: a draft holds its name only while
 *    it is live, bounded per user (`draft-listing-reservation.ts`).
 */

const APP = 'trending-ecosystems';
const USER = 7;
const A = 101;
const B = 202;
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

const MANIFEST: ListingManifestText = {
  name: 'Trending Ecosystems',
  tagline: 'Rising this week',
  description: 'Ecosystems trending on Civitai',
  category: 'tools',
  repository: 'https://github.com/example/trending-ecosystems',
  bugs: 'https://github.com/example/trending-ecosystems/issues',
};

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const db = () => h.prisma as unknown as AssistantListingDb;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Image" (
      "id" int PRIMARY KEY, "url" text NOT NULL, "ingestion" text NOT NULL DEFAULT 'Scanned',
      "nsfwLevel" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "app_listings" (
      "id" text PRIMARY KEY, "serial_id" serial, "kind" text NOT NULL, "slug" text UNIQUE NOT NULL,
      "name" text NOT NULL, "tagline" text, "description" text, "icon_id" int, "cover_id" int,
      "category" text, "status" text NOT NULL DEFAULT 'draft', "content_rating" text,
      "source_repo_url" text, "issue_tracker_url" text, "app_block_id" text,
      "revision_of_id" text, "user_id" int NOT NULL,
      "is_beta" boolean NOT NULL DEFAULT false, "beta_message" text,
      "featured" boolean NOT NULL DEFAULT false, "featured_order" int, "external_url" text,
      "connect_client_id" text, "connect_requested_scopes" int,
      "connect_scope_justifications" jsonb,
      "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE "app_listing_screenshots" (
      "id" text PRIMARY KEY, "app_listing_id" text NOT NULL REFERENCES "app_listings"("id") ON DELETE CASCADE,
      "image_id" int, "order" int NOT NULL DEFAULT 0, "caption" text,
      "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE "OauthClient" ("id" text PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "app_blocks" (
      "id" text PRIMARY KEY, "block_id" text NOT NULL, "app_id" text
    );
    CREATE TABLE "app_collaborators" (
      "app_listing_id" text NOT NULL, "user_id" int NOT NULL, "role" text NOT NULL DEFAULT 'editor',
      "status" text NOT NULL DEFAULT 'pending', "displayed" boolean NOT NULL DEFAULT true,
      "invited_by" int NOT NULL, "last_notified_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now(), "responded_at" timestamptz,
      PRIMARY KEY ("app_listing_id", "user_id")
    );
    CREATE TABLE "app_block_publish_requests" (
      "id" text PRIMARY KEY, "slug" text NOT NULL, "submitted_by_user_id" int NOT NULL,
      "status" text NOT NULL, "submitted_at" timestamptz NOT NULL DEFAULT now(),
      "reviewed_at" timestamptz
    );
    INSERT INTO "Image" ("id", "url") VALUES (11, 'icon-key'), (12, 'cover-key'), (13, 'shot-key');
  `);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  await h.pg.exec(`
    DELETE FROM "app_listing_screenshots"; DELETE FROM "app_listings";
    DELETE FROM "app_blocks"; DELETE FROM "app_block_publish_requests";
    DELETE FROM "app_collaborators"; DELETE FROM "OauthClient";
  `);
});

/** A listing row; a complete on-site draft of `userId` unless `over` says otherwise. */
async function listing({ screenshots, ...over }: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: 'apl_draft',
    kind: 'onsite',
    slug: APP,
    name: 'Trending Ecosystems',
    tagline: 'Rising this week',
    description: 'Ecosystems trending on Civitai',
    category: 'tools',
    status: 'draft',
    content_rating: 'g',
    icon_id: 11,
    cover_id: 12,
    source_repo_url: MANIFEST.repository,
    issue_tracker_url: MANIFEST.bugs,
    app_block_id: null,
    user_id: USER,
    updated_at: new Date(),
    ...over,
  };
  const keys = Object.keys(row);
  await h.pg.query(
    `INSERT INTO "app_listings" (${keys.map((k) => `"${k}"`).join(', ')})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    keys.map((k) => row[k])
  );
  // Two live screenshots, unless the test says the listing has none; last changed with the row.
  if (screenshots !== 0)
    await h.pg.query(
      `INSERT INTO "app_listing_screenshots" ("id", "app_listing_id", "image_id", "created_at", "updated_at")
       VALUES ($1, $2, 13, $4, $4), ($3, $2, 13, $4, $4)`,
      [`apls_${row.id}_1`, row.id, `apls_${row.id}_2`, row.updated_at]
    );
}
const request = (
  userId: number,
  status: string,
  { slug = APP, submittedAt = daysAgo(300), reviewedAt = null as Date | null } = {}
) =>
  h.pg.query(`INSERT INTO "app_block_publish_requests" VALUES ($1, $2, $3, $4, $5, $6)`, [
    `pubreq_${userId}_${status}_${Math.random()}`,
    slug,
    userId,
    status,
    submittedAt,
    reviewedAt,
  ]);
const rows = async () =>
  (
    await h.pg.query<{ id: string; slug: string; user_id: number; kind: string }>(
      `SELECT "id", "slug", "user_id", "kind" FROM "app_listings" ORDER BY "id"`
    )
  ).rows;

/** The two answers from other services: the user's own sandbox apps, and approved apps they ship. */
function access({ owns = true, ships = false } = {}) {
  return {
    ownsApp: vi.fn(async () => owns),
    mayShipApp: vi.fn(async () => ships),
  };
}

/**
 * `userId`'s App Assistant reading the `app` listing. Whether they may edit it is the REAL rule
 * (`assistantListingAccess`'s `mayEdit` → `resolveListingRole` on this database); whether the app
 * is one of their sandboxes, and whether they ship an approved app, are the `rules` answers.
 */
function read(
  userId: number,
  {
    app = APP,
    ensure = true,
    manifest = MANIFEST as ListingManifestText | null,
    impersonating = false,
    rules = access(),
  } = {}
) {
  return readAssistantListing({
    userId,
    app,
    ensure,
    manifest,
    impersonating,
    db: db(),
    access: {
      ...rules,
      mayEdit: assistantListingAccess({
        userId,
        app,
        impersonatedBy: null,
        db: db() as unknown as AccessDb,
        sandboxClient: async () => null,
      }).mayEdit,
    },
  });
}

describe('the draft listing is made before submit, outside the review queue', () => {
  it('ensure on an app with no listing makes the on-site pre-approval draft, links and all', async () => {
    const answer = await read(USER);
    expect(answer).toMatchObject({ app: APP, status: 'draft', approvedBefore: false });
    const [made] = (await h.pg.query<Record<string, unknown>>(`SELECT * FROM "app_listings"`)).rows;
    // The row the submit reuses and the approve adopts: kind, status, no AppBlock, owner.
    expect(made).toMatchObject({
      kind: 'onsite',
      status: 'draft',
      slug: APP,
      app_block_id: null,
      user_id: USER,
      name: 'Trending Ecosystems',
      description: 'Ecosystems trending on Civitai',
      tagline: 'Rising this week',
      category: 'tools',
      content_rating: 'g',
      // The same create as the submit's: the manifest's links are seeded too.
      source_repo_url: 'https://github.com/example/trending-ecosystems',
      issue_tracker_url: 'https://github.com/example/trending-ecosystems/issues',
    });
    // Nothing goes to the moderators: the review queue is a pending publish request.
    expect((await h.pg.query(`SELECT 1 FROM "app_block_publish_requests"`)).rows).toEqual([]);
  });

  it('makes nothing for an app that is not one of the user’s own, and says nothing about it', async () => {
    expect(await read(USER, { rules: access({ owns: false }) })).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('only reads, without ensure (a card read again on load makes no draft)', async () => {
    expect(await read(USER, { ensure: false })).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('another user’s live app under the key: the name is taken, and nothing is made', async () => {
    await h.pg.exec(`INSERT INTO "app_blocks" VALUES ('ab_1', '${APP}')`);
    expect(await read(USER)).toEqual({ refused: 'name_taken' });
    expect(await rows()).toEqual([]);
  });

  it('an approved app of theirs with no listing row is an update: `unlisted` (G1)', async () => {
    await h.pg.exec(`INSERT INTO "app_blocks" VALUES ('ab_1', '${APP}')`);
    expect(await read(USER, { rules: access({ ships: true }) })).toEqual({ unlisted: 'approved' });
    expect(await rows()).toEqual([]);
  });

  it('a moderator acting as the user gets told so, not "the name may be taken" (#12500)', async () => {
    expect(await read(USER, { impersonating: true })).toEqual({ refused: 'impersonating' });
    expect(await rows()).toEqual([]);
    // An existing listing still reads as it is, and nothing is written, not even the timestamp.
    const old = daysAgo(3);
    await listing({ updated_at: old });
    expect(await read(USER, { impersonating: true })).toMatchObject({ listingId: 'apl_draft' });
    expect(
      (
        await h.pg.query<{ updated_at: Date }>(`SELECT "updated_at" FROM "app_listings"`)
      ).rows[0]!.updated_at.getTime()
    ).toBe(old.getTime());
  });

  it('a read never writes the listing’s text, even when the manifest’s text differs (#12500 D2)', async () => {
    await listing({ description: 'old words', name: 'Old name', updated_at: daysAgo(3) });
    const answer = await read(USER);
    expect(answer).toMatchObject({ name: 'Trending Ecosystems', problems: [] });
    // Its text stays the row's: the approve writes it, from the version it approves.
    expect((await h.pg.query(`SELECT "description", "name" FROM "app_listings"`)).rows[0]).toEqual({
      description: 'old words',
      name: 'Old name',
    });
  });
});

describe('the listing status, for the card', () => {
  it.each([
    ['a draft never sent', {}, null, 'draft'],
    ['a draft whose first version waits for review', {}, 'pending', 'in_review'],
    ['a draft whose first version was rejected', {}, 'rejected', 'rejected'],
    ['an approved listing', { status: 'approved', app_block_id: 'ab_1' }, null, 'approved'],
    [
      'a listing re-queued for review',
      { status: 'pending', app_block_id: 'ab_1' },
      null,
      'in_review',
    ],
  ] as const)('%s', async (_, over, requestStatus, status) => {
    await listing(over);
    if (requestStatus) await request(USER, requestStatus, { submittedAt: daysAgo(1) });
    expect(listingOfAnswer(await read(USER, { ensure: false }))?.status).toBe(status);
  });

  it('a submit moves the draft to review', async () => {
    await listing();
    expect(listingOfAnswer(await read(USER))?.status).toBe('draft');
    await request(USER, 'pending', { submittedAt: new Date() });
    expect(listingOfAnswer(await read(USER))?.status).toBe('in_review');
  });

  it('a listing’s status is its OWNER’s request, never another user’s (Y2)', async () => {
    await listing();
    await request(A, 'pending', { submittedAt: new Date() });
    expect(listingOfAnswer(await read(USER))?.status).toBe('draft');
  });

  it('a first submission or an update (Q2)', async () => {
    await listing();
    expect(listingOfAnswer(await read(USER))?.approvedBefore).toBe(false);
    await h.pg.exec(`UPDATE "app_listings" SET "status" = 'approved', "app_block_id" = 'ab_live'`);
    expect(listingOfAnswer(await read(USER))?.approvedBefore).toBe(true);
  });
});

describe('each piece, as the next submission would publish it', () => {
  const codes = async (over: Record<string, unknown>, manifest: ListingManifestText) => {
    await h.pg.exec(`DELETE FROM "app_listing_screenshots"; DELETE FROM "app_listings";`);
    await listing(over);
    return listingOfAnswer(await read(USER, { ensure: false, manifest }))?.problems.map(
      (p) => p.code
    );
  };

  it('media come from the listing row', async () => {
    expect(await codes({ cover_id: null }, MANIFEST)).toEqual(['missing-cover']);
    expect(await codes({ icon_id: null }, MANIFEST)).toEqual(['missing-icon']);
    expect(await codes({ screenshots: 0 }, MANIFEST)).toEqual(['no-screenshots']);
  });

  it('text and links come from the manifest the submission carries, not the row', async () => {
    expect(await codes({}, { ...MANIFEST, description: '  ' })).toEqual(['empty-description']);
    expect(await codes({ description: null }, MANIFEST)).toEqual([]);
    expect(await codes({}, { ...MANIFEST, tagline: '' })).toEqual(['empty-tagline']);
    expect(await codes({}, { ...MANIFEST, bugs: undefined })).toEqual(['no-issue-tracker']);
  });

  it('an approved listing is judged on the next version’s manifest, and left as it is', async () => {
    const live = { status: 'approved', app_block_id: 'ab_1' };
    expect(await codes(live, { ...MANIFEST, description: '' })).toEqual(['empty-description']);
    expect(await codes({ ...live, description: null }, MANIFEST)).toEqual([]);
  });
});

describe('a draft listing holds its name only while it is live (R1)', () => {
  /** A's draft of `APP`, last changed `days` ago. */
  const draftOfA = (days: number) =>
    listing({ id: 'apl_a', user_id: A, updated_at: daysAgo(days) });

  it('B is told to rename while A’s draft is live, and gets the name once it has expired', async () => {
    await draftOfA(13);
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    expect((await rows()).map((r) => r.user_id)).toEqual([A]);
    await h.pg.exec(`
      UPDATE "app_listings" SET "updated_at" = now() - interval '15 days';
      UPDATE "app_listing_screenshots" SET "updated_at" = now() - interval '15 days';
    `);
    expect(await read(B)).toMatchObject({ status: 'draft', approvedBefore: false });
    expect((await rows()).map((r) => r.user_id)).toEqual([B]);
  });

  it.each(['pending', 'approved'])(
    'a draft whose owner has a %s request is never superseded',
    async (status) => {
      await draftOfA(400);
      await request(A, status);
      expect(await read(B)).toEqual({ refused: 'name_taken' });
      expect((await rows()).map((r) => r.user_id)).toEqual([A]);
    }
  );

  it('a withdrawn or rejected draft with no recent activity expires like a draft never sent', async () => {
    await draftOfA(30);
    await request(A, 'withdrawn');
    expect(await read(B)).toMatchObject({ status: 'draft' });
    expect((await rows()).map((r) => r.user_id)).toEqual([B]);
  });

  it('a draft rejected or submitted recently is live, however old its updatedAt (Y1)', async () => {
    await draftOfA(30);
    await request(A, 'rejected', { reviewedAt: daysAgo(1) });
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    await h.pg.exec(`DELETE FROM "app_block_publish_requests"`);
    await request(A, 'withdrawn', { submittedAt: daysAgo(1) });
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    expect((await rows()).map((r) => r.user_id)).toEqual([A]);
  });

  it('a screenshot added or changed recently keeps a draft alive (#12500)', async () => {
    await draftOfA(30);
    await h.pg.exec(
      `UPDATE "app_listing_screenshots" SET "updated_at" = now() - interval '1 day' WHERE "id" = 'apls_apl_a_1'`
    );
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    expect((await rows()).map((r) => r.user_id)).toEqual([A]);
  });

  it('the owner’s own App Assistant read keeps their draft alive (#12500)', async () => {
    await draftOfA(20);
    // A works on it: report_ready or show_listing reads it with ensure.
    expect(await read(A)).toMatchObject({ listingId: 'apl_a' });
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    expect((await rows()).map((r) => r.user_id)).toEqual([A]);
  });

  it('the owner’s read keeps a draft alive only while a live App Assistant app backs it', async () => {
    const updatedAt = async () =>
      (await h.pg.query<{ updated_at: Date }>(`SELECT "updated_at" FROM "app_listings"`)).rows[0]!
        .updated_at;
    const twentyDaysAgo = daysAgo(20);
    // The app was deleted (or the draft came from a CLI submit and withdraw): no sandbox backs it.
    await listing({ id: 'apl_a', user_id: A, updated_at: twentyDaysAgo });
    const noApp = access({ owns: false });
    await read(A, { rules: noApp });
    expect((await updatedAt()).getTime()).toBe(twentyDaysAgo.getTime());
    // So it expires: another user who needs the name gets it.
    expect(await read(B)).toMatchObject({ status: 'draft' });
    expect((await rows()).map((r) => r.user_id)).toEqual([B]);
  });

  it('with its live app, the owner’s read touches the draft', async () => {
    const twentyDaysAgo = daysAgo(20);
    await listing({ id: 'apl_a', user_id: A, updated_at: twentyDaysAgo });
    const owns = access({ owns: true });
    await read(A, { rules: owns });
    expect(owns.ownsApp).toHaveBeenCalled();
    expect(
      (
        await h.pg.query<{ updated_at: Date }>(`SELECT "updated_at" FROM "app_listings"`)
      ).rows[0]!.updated_at.getTime()
    ).toBeGreaterThan(Date.now() - 60_000);
  });

  it('the owner’s read touches only the timestamp, at most once a day, and never on a card reload', async () => {
    const updatedAt = async () =>
      (await h.pg.query<{ updated_at: Date }>(`SELECT "updated_at" FROM "app_listings"`)).rows[0]!
        .updated_at;
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await listing({ id: 'apl_a', user_id: A, updated_at: twoHoursAgo, description: 'kept' });
    await read(A);
    expect((await updatedAt()).getTime()).toBe(twoHoursAgo.getTime());
    // A card read again on load (no ensure) never writes.
    const threeDaysAgo = daysAgo(3);
    await h.pg.query(`UPDATE "app_listings" SET "updated_at" = $1`, [threeDaysAgo]);
    await read(A, { ensure: false });
    expect((await updatedAt()).getTime()).toBe(threeDaysAgo.getTime());
    await read(A);
    expect((await updatedAt()).getTime()).toBeGreaterThan(Date.now() - 60_000);
    // Only the timestamp: the row's text is the row's, whatever the manifest says.
    expect(
      (await h.pg.query<{ description: string }>(`SELECT "description" FROM "app_listings"`))
        .rows[0]
    ).toEqual({ description: 'kept' });
  });

  it('the caller’s own draft is never superseded, however old', async () => {
    await listing({ id: 'apl_b_old', user_id: B, updated_at: daysAgo(400) });
    expect(await read(B)).toMatchObject({ listingId: 'apl_b_old' });
    expect((await rows()).map((r) => r.id)).toEqual(['apl_b_old']);
  });

  it('another user’s pending first submission holds the name before any draft exists (Y2)', async () => {
    await request(A, 'pending');
    expect(await read(B)).toEqual({ refused: 'name_taken' });
    expect(await rows()).toEqual([]);
  });

  it('caps a user at five live request-less drafts; submitted or expired ones do not count', async () => {
    for (let i = 0; i < 5; i++)
      await listing({ id: `apl_b_${i}`, slug: `b-app-${i}`, user_id: B, screenshots: 0 });
    expect(await read(B)).toEqual({ refused: 'draft_limit' });
    await request(B, 'pending', { slug: 'b-app-0' });
    expect(await read(B)).toMatchObject({ status: 'draft' });
    await h.pg.exec(`DELETE FROM "app_listings" WHERE "slug" = '${APP}'`);
    await h.pg.exec(`DELETE FROM "app_block_publish_requests"`);
    await h.pg.exec(
      `UPDATE "app_listings" SET "updated_at" = now() - interval '20 days' WHERE "id" = 'apl_b_4'`
    );
    expect(await read(B)).toMatchObject({ status: 'draft' });
  });

  it('a draft kept busy only by its screenshots still counts toward the cap', async () => {
    for (let i = 0; i < 5; i++)
      await listing({ id: `apl_b_${i}`, slug: `b-app-${i}`, user_id: B, updated_at: daysAgo(30) });
    await h.pg.exec(`UPDATE "app_listing_screenshots" SET "updated_at" = now() - interval '1 day'`);
    expect(await read(B)).toEqual({ refused: 'draft_limit' });
  });

  it('the cap is per user: another user’s five drafts do not hold anyone else back', async () => {
    for (let i = 0; i < 5; i++)
      await listing({ id: `apl_a_${i}`, slug: `a-app-${i}`, user_id: A, screenshots: 0 });
    expect(await read(B)).toMatchObject({ status: 'draft' });
  });

  it('a capped caller deletes nobody’s expired draft (Y2)', async () => {
    await draftOfA(40);
    for (let i = 0; i < 5; i++)
      await listing({ id: `apl_b_${i}`, slug: `b-app-${i}`, user_id: B, screenshots: 0 });
    expect(await read(B)).toEqual({ refused: 'draft_limit' });
    expect((await rows()).filter((r) => r.slug === APP).map((r) => r.user_id)).toEqual([A]);
  });

  it('a reserved name, and the user’s own other listing, are not "another developer’s"', async () => {
    expect(await read(B, { app: 'app-reserved--name' })).toEqual({ refused: 'name_reserved' });
    await listing({ id: 'apl_b_offsite', user_id: B, kind: 'offsite', status: 'approved' });
    expect(await read(B)).toEqual({ refused: 'own_listing' });
    expect((await rows()).map((r) => r.id)).toEqual(['apl_b_offsite']);
  });
});

describe('the access rules, as production runs them', () => {
  const realAccess = (userId: number, sandboxes: { app: string }[] | null) =>
    assistantListingAccess({
      userId,
      app: APP,
      impersonatedBy: null,
      db: db() as unknown as AccessDb,
      // The sandbox service, at its network boundary: the user's own sandboxes, or not set up.
      sandboxClient: async () => (sandboxes ? { list: async () => sandboxes as never } : null),
    });

  it('ownsApp: the key must be one of the user’s own sandboxes', async () => {
    expect(await realAccess(USER, [{ app: 'another-app' }]).ownsApp()).toBe(false);
    expect(await realAccess(USER, [{ app: 'another-app' }, { app: APP }]).ownsApp()).toBe(true);
    expect(await realAccess(USER, null).ownsApp()).toBe(false);
  });

  it('mayEdit: the owner and an accepted editor seat may; a stranger and a pending seat may not', async () => {
    await listing({ id: 'apl_seats', user_id: A });
    await h.pg.exec(`
      INSERT INTO "app_collaborators" ("app_listing_id", "user_id", "status", "invited_by")
      VALUES ('apl_seats', ${B}, 'accepted', ${A}), ('apl_seats', ${USER}, 'pending', ${A});
    `);
    expect(await realAccess(A, null).mayEdit('apl_seats')).toBe(true);
    expect(await realAccess(B, null).mayEdit('apl_seats')).toBe(true);
    expect(await realAccess(USER, null).mayEdit('apl_seats')).toBe(false);
    expect(await realAccess(999, null).mayEdit('apl_seats')).toBe(false);
  });

  it('mayEdit: an approved on-site listing’s owner is its app’s owner, not the listing column', async () => {
    await h.pg.exec(`
      INSERT INTO "OauthClient" VALUES ('oc_1', ${B});
      INSERT INTO "app_blocks" VALUES ('ab_owned', '${APP}', 'oc_1');
    `);
    await listing({ id: 'apl_live', user_id: A, status: 'approved', app_block_id: 'ab_owned' });
    expect(await realAccess(B, null).mayEdit('apl_live')).toBe(true);
    expect(await realAccess(A, null).mayEdit('apl_live')).toBe(false);
  });

  it('an accepted editor reads the owner’s listing through the service', async () => {
    await listing({ id: 'apl_seats', user_id: A });
    await h.pg.exec(`
      INSERT INTO "app_collaborators" ("app_listing_id", "user_id", "status", "invited_by")
      VALUES ('apl_seats', ${B}, 'accepted', ${A});
    `);
    expect(await read(B, { ensure: false })).toMatchObject({ listingId: 'apl_seats' });
    expect(await read(USER, { ensure: false })).toBeNull();
  });
});

describe('one computation of listing problems (submit readiness and App Assistant agree)', () => {
  /** The submitted block.manifest.json, as `submitVersion` hands it to its readiness read. */
  const submitted = (over: Record<string, unknown> = {}) => ({
    blockId: APP,
    version: '0.1.0',
    contentRating: 'g',
    ...MANIFEST,
    ...over,
  });

  it.each([
    ['a complete listing', {}, {}],
    ['no cover and no screenshots', { cover_id: null, screenshots: 0 }, {}],
    ['no icon, and no issue tracker in the manifest', { icon_id: null }, { bugs: undefined }],
  ] as const)('%s: the same row and manifest give the same problems', async (_, row, manifest) => {
    await listing(row);
    const { submitListingReadiness } = await import(
      '~/server/services/blocks/publish-request.service'
    );
    const readiness = await submitListingReadiness({
      slug: APP,
      submittedByUserId: USER,
      existingAppBlockId: null,
      manifest: submitted(manifest),
      db: db() as never,
    });
    const assistant = listingOfAnswer(
      await read(USER, {
        ensure: false,
        manifest: { ...MANIFEST, contentRating: 'g', ...manifest } as ListingManifestText,
      })
    );
    expect(readiness).not.toBeNull();
    expect(assistant).not.toBeNull();
    expect(assistant!.problems.map((p) => [p.code, p.blocking])).toEqual(
      readiness!.problems.map((p) => [p.code, p.severity === 'blocking'])
    );
  });
});
