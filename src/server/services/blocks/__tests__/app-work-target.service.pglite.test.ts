import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { resolveWorkTarget } from '~/server/services/blocks/app-work-target.service';

/**
 * "Work on this app": which version the team opens, run against a real Postgres (PGlite) through
 * the generated Prisma client, so the access read (`resolveListingAccess`), the pending lookup and
 * the latest-approved order are the queries production runs.
 *
 * The rule (operator decisions on the "Work on this app" proposal): the owner and ACCEPTED editors
 * get the team's newest submit, the pending version when a team member submitted it, else the
 * latest approved build; a staff platform update in review loads the live version; anyone else
 * gets `null`, identical to a missing listing, so a pending version's existence never reaches
 * them.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "username" TEXT);
  CREATE TABLE "OauthClient" ("id" TEXT PRIMARY KEY, "userId" INTEGER NOT NULL);
  CREATE TABLE "app_blocks" (
    "id" TEXT PRIMARY KEY,
    "app_id" TEXT NOT NULL,
    "block_id" TEXT NOT NULL UNIQUE
  );
  CREATE TABLE "app_listings" (
    "id" TEXT PRIMARY KEY,
    "slug" TEXT NOT NULL UNIQUE,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "app_block_id" TEXT UNIQUE,
    "revision_of_id" TEXT
  );
  CREATE TABLE "app_collaborators" (
    "app_listing_id" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    PRIMARY KEY ("app_listing_id", "user_id")
  );
  CREATE TABLE "app_block_publish_requests" (
    "id" TEXT PRIMARY KEY,
    "app_block_id" TEXT,
    "slug" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "submitted_by_user_id" INTEGER NOT NULL,
    "submitted_at" TIMESTAMPTZ NOT NULL,
    "reviewed_at" TIMESTAMPTZ,
    "bundle_key" TEXT NOT NULL DEFAULT '',
    "forgejo_commit_sha" TEXT,
    "file_summary" JSONB NOT NULL DEFAULT '{}'::jsonb
  );
`;

// Pairwise-distinct ids, versions and names: no assertion can pass by matching another row.
const OWNER = 7101;
const EDITOR = 7102;
const INVITED = 7103;
const STRANGER = 7104;
const MODERATOR = 7105;
const EX_EDITOR = 7106;

const LISTING = 'apl_work_0001';
const SHADOW = 'apl_work_shadow_0002';
const OFFSITE = 'apl_work_off_0003';
const FIRST = 'apl_work_first_0004';
const BLOCK = 'ab_work_0011';
const SLUG = 'work-alpha';
const FIRST_SLUG = 'work-first-beta';
const APPROVED_ID = 'pubreq_approved_0021';
const LIVE_VERSION = '0.1.2';
const NEXT_VERSION = '0.1.3';

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const db = () => h.prisma as unknown as Parameters<typeof resolveWorkTarget>[0];
const target = (userId: number, listingId = LISTING) =>
  resolveWorkTarget(db(), { listingId, userId });

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(() => h?.stop());

beforeEach(async () => {
  await h.pg.exec(`
    TRUNCATE "User", "OauthClient", "app_blocks", "app_listings", "app_collaborators",
      "app_block_publish_requests";
    INSERT INTO "User" VALUES
      (${OWNER}, 'owner_user'), (${EDITOR}, 'editor_user'), (${INVITED}, 'invited_user'),
      (${STRANGER}, 'stranger_user'), (${MODERATOR}, 'moderator_user'), (${EX_EDITOR}, 'ex_editor_user');
    INSERT INTO "OauthClient" VALUES ('oc_work_0031', ${OWNER});
    INSERT INTO "app_blocks" VALUES ('${BLOCK}', 'oc_work_0031', '${SLUG}');
    INSERT INTO "app_listings" VALUES
      ('${LISTING}', '${SLUG}', 'Work Alpha', 'onsite', ${OWNER}, '${BLOCK}', NULL),
      ('${SHADOW}', 'rev-work-alpha', 'Work Alpha (draft)', 'onsite', ${OWNER}, NULL, '${LISTING}'),
      ('${OFFSITE}', 'work-offsite-gamma', 'Work Gamma', 'offsite', ${OWNER}, NULL, NULL),
      ('${FIRST}', '${FIRST_SLUG}', 'Work Beta', 'onsite', ${OWNER}, NULL, NULL);
    INSERT INTO "app_collaborators" VALUES
      ('${LISTING}', ${EDITOR}, 'accepted'),
      ('${LISTING}', ${INVITED}, 'pending'),
      ('${LISTING}', ${EX_EDITOR}, 'rejected');
    INSERT INTO "app_block_publish_requests"
      ("id", "app_block_id", "slug", "status", "version", "submitted_by_user_id", "submitted_at",
       "reviewed_at", "bundle_key", "forgejo_commit_sha") VALUES
      ('pubreq_old_0020', '${BLOCK}', '${SLUG}', 'approved', '0.1.1', ${OWNER},
       '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', 'bundles/old.zip', '${'b'.repeat(40)}'),
      ('${APPROVED_ID}', '${BLOCK}', '${SLUG}', 'approved', '${LIVE_VERSION}', ${OWNER},
       '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 'bundles/live.zip', '${'c'.repeat(40)}');
  `);
});

async function addRequest(row: {
  id: string;
  status: string;
  version?: string;
  by: number;
  at: string;
  slug?: string;
  block?: string | null;
  fileSummary?: unknown;
}) {
  const block = row.block === undefined ? BLOCK : row.block;
  await h.pg.query(
    `INSERT INTO "app_block_publish_requests"
       ("id", "app_block_id", "slug", "status", "version", "submitted_by_user_id", "submitted_at",
        "file_summary")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      row.id,
      block,
      row.slug ?? SLUG,
      row.status,
      row.version ?? NEXT_VERSION,
      row.by,
      row.at,
      JSON.stringify(row.fileSummary ?? {}),
    ]
  );
}

const live = {
  listingId: LISTING,
  slug: SLUG,
  appName: 'Work Alpha',
  publishRequestId: APPROVED_ID,
  version: LIVE_VERSION,
  state: 'live',
  notice: null,
};

describe('who gets a target', () => {
  it('the owner gets the latest approved build', async () => {
    expect(await target(OWNER)).toEqual(live);
  });

  it('an accepted editor gets the same', async () => {
    expect(await target(EDITOR)).toEqual(live);
  });

  it('an editor arriving through a draft revision resolves to the parent listing', async () => {
    expect(await target(EDITOR, SHADOW)).toEqual(live);
  });

  it('a pending invite, a rejected seat, a stranger and a non-owner moderator get null', async () => {
    // The resolver takes no role: a moderator is on the team only through a seat, as for edits.
    for (const userId of [INVITED, EX_EDITOR, STRANGER, MODERATOR]) {
      expect(await target(userId)).toBeNull();
    }
  });

  it('the App Assistant page asks by slug and gets the same target', async () => {
    expect(await resolveWorkTarget(db(), { slug: SLUG, userId: EDITOR })).toEqual(live);
    expect(await resolveWorkTarget(db(), { slug: SLUG, userId: STRANGER })).toBeNull();
    // A draft revision's own synthetic slug is not an app's.
    expect(await resolveWorkTarget(db(), { slug: 'rev-work-alpha', userId: OWNER })).toBeNull();
  });

  it('a missing listing is null', async () => {
    expect(await target(OWNER, 'apl_work_missing_0099')).toBeNull();
  });
});

describe('which version', () => {
  it("a team member's pending version wins: the submitter sees no notice", async () => {
    await addRequest({
      id: 'pubreq_pend_0041',
      status: 'pending',
      by: EDITOR,
      at: '2026-11-20T00:00:00Z',
    });
    expect(await target(EDITOR)).toEqual({
      ...live,
      publishRequestId: 'pubreq_pend_0041',
      version: NEXT_VERSION,
      state: 'in-review',
    });
  });

  it('another team member sees who submitted it, since their own submit waits on it', async () => {
    await addRequest({
      id: 'pubreq_pend_0042',
      status: 'pending',
      by: EDITOR,
      at: '2026-11-20T00:00:00Z',
    });
    expect(await target(OWNER)).toEqual({
      ...live,
      publishRequestId: 'pubreq_pend_0042',
      version: NEXT_VERSION,
      state: 'in-review',
      notice: { kind: 'in-review-by-teammate', submitterUsername: 'editor_user' },
    });
  });

  it('a staff platform update in review loads the live version, with its notice', async () => {
    await addRequest({
      id: 'pubreq_staff_0043',
      status: 'pending',
      by: MODERATOR,
      at: '2026-11-20T00:00:00Z',
      fileSummary: { onBehalf: { platformUpdateId: 'pu_work_0051', ownerUserId: OWNER } },
    });
    expect(await target(OWNER)).toEqual({ ...live, notice: { kind: 'civitai-update-in-review' } });
  });

  it("the owner's copy of a staff build in review is still a Civitai update", async () => {
    await addRequest({
      id: 'pubreq_staged_0044',
      status: 'pending',
      by: OWNER,
      at: '2026-11-20T00:00:00Z',
      fileSummary: { stagedFromOnBehalf: { platformUpdateId: 'pu_work_0052' } },
    });
    expect(await target(EDITOR)).toEqual({ ...live, notice: { kind: 'civitai-update-in-review' } });
  });

  it("a former editor's pending version is not loaded, and strangers learn nothing of it", async () => {
    await addRequest({
      id: 'pubreq_ex_0045',
      status: 'pending',
      by: EX_EDITOR,
      at: '2026-11-20T00:00:00Z',
    });
    expect(await target(OWNER)).toEqual({ ...live, notice: { kind: 'other-version-in-review' } });
    expect(await target(STRANGER)).toBeNull();
  });

  it('a rejected newest submit loads the live version and says so', async () => {
    await addRequest({
      id: 'pubreq_rej_0046',
      status: 'rejected',
      by: OWNER,
      at: '2026-11-20T00:00:00Z',
    });
    expect(await target(OWNER)).toEqual({
      ...live,
      notice: { kind: 'latest-not-approved', version: NEXT_VERSION, status: 'rejected' },
    });
  });

  it('a withdrawn newest submit says withdrawn', async () => {
    await addRequest({
      id: 'pubreq_wd_0047',
      status: 'withdrawn',
      by: EDITOR,
      at: '2026-11-20T00:00:00Z',
    });
    expect((await target(OWNER))?.notice).toEqual({
      kind: 'latest-not-approved',
      version: NEXT_VERSION,
      status: 'withdrawn',
    });
  });

  it("a rejected staff platform update is not the team's submit", async () => {
    await addRequest({
      id: 'pubreq_staffrej_0053',
      status: 'rejected',
      by: MODERATOR,
      at: '2026-11-22T00:00:00Z',
      fileSummary: { onBehalf: { platformUpdateId: 'pu_work_0054', ownerUserId: OWNER } },
    });
    expect(await target(OWNER)).toEqual(live);
  });

  it('a rejection older than the live version says nothing', async () => {
    await addRequest({
      id: 'pubreq_rej_0048',
      status: 'rejected',
      by: OWNER,
      at: '2026-10-20T00:00:00Z',
    });
    expect(await target(OWNER)).toEqual(live);
  });

  it('an app with no approved build and nothing pending has no target', async () => {
    await h.pg.exec(`DELETE FROM "app_block_publish_requests"`);
    expect(await target(OWNER)).toBeNull();
  });
});

describe('listings with no app to open', () => {
  it('an off-site listing is null, even for its owner and with a request under its slug', async () => {
    await addRequest({
      id: 'pubreq_off_0050',
      status: 'pending',
      by: OWNER,
      at: '2026-11-21T00:00:00Z',
      slug: 'work-offsite-gamma',
      block: null,
    });
    expect(await target(OWNER, OFFSITE)).toBeNull();
  });

  it('a first version in review opens for its submitter only', async () => {
    await addRequest({
      id: 'pubreq_first_0049',
      status: 'pending',
      version: '0.0.9',
      by: OWNER,
      at: '2026-11-21T00:00:00Z',
      slug: FIRST_SLUG,
      block: null,
    });
    expect(await target(OWNER, FIRST)).toEqual({
      listingId: FIRST,
      slug: FIRST_SLUG,
      appName: 'Work Beta',
      publishRequestId: 'pubreq_first_0049',
      version: '0.0.9',
      state: 'in-review',
      notice: null,
    });
    expect(await target(STRANGER, FIRST)).toBeNull();
    // A seat on the listing is not a share in a version nobody approved into an app yet.
    await h.pg.exec(`INSERT INTO "app_collaborators" VALUES ('${FIRST}', ${EDITOR}, 'accepted')`);
    expect(await target(EDITOR, FIRST)).toBeNull();
  });

  it('a first version with nothing pending is null', async () => {
    expect(await target(OWNER, FIRST)).toBeNull();
  });
});
