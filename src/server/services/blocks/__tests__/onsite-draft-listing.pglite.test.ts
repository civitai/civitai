import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  createOnsiteDraftListing,
  syncOnsiteDraftLinks,
} from '~/server/services/blocks/onsite-draft-listing';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * A submit that REUSES the submitter's own pre-approval draft applies the manifest's `repository`
 * / `bugs` links to it (`syncOnsiteDraftLinks`), run with its real Prisma WHERE and raw SQL
 * against PGlite: the links are added, changed and cleared on THAT draft, and no other row with
 * the slug's owner or name — another user's draft, an approved listing, a shadow revision — is
 * ever written. The column-unavailable and failure paths are in `publish-request.service.test.ts`.
 */

const SLUG = 'pixel-garden';
const OWNER = 7;
const OTHER = 8;

// Pairwise distinct, and each raw spelling differs from its stored (normalised) form.
const OLD_REPO = 'https://github.com/old-owner/pixel-garden-v0';
const RAW_REPO = 'https://GITHUB.com/new-owner/pixel-garden.git/';
const STORED_REPO = 'https://github.com/new-owner/pixel-garden';
const OLD_BUGS = 'https://old-tracker.example.org/pixel-garden';
const BUGS = 'https://support.example.net/pixel-garden/issues';

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const db = () => h.prisma as never;

beforeAll(async () => {
  h = await startPglitePrisma(`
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
  `);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  await h.pg.exec(`DELETE FROM "app_listings";`);
});

/** A listing of `SLUG`: the owner's pre-approval draft with the OLD links, unless `over` says otherwise. */
async function listing(over: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: 'apl_draft',
    kind: 'onsite',
    slug: SLUG,
    name: 'Pixel Garden',
    status: 'draft',
    source_repo_url: OLD_REPO,
    issue_tracker_url: OLD_BUGS,
    app_block_id: null,
    revision_of_id: null,
    user_id: OWNER,
    ...over,
  };
  const keys = Object.keys(row);
  await h.pg.query(
    `INSERT INTO "app_listings" (${keys.map((k) => `"${k}"`).join(', ')})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    keys.map((k) => row[k])
  );
}

async function links(id = 'apl_draft') {
  const { rows } = await h.pg.query<{
    source_repo_url: string | null;
    issue_tracker_url: string | null;
  }>(`SELECT "source_repo_url", "issue_tracker_url" FROM "app_listings" WHERE "id" = $1`, [id]);
  return rows[0];
}

const sync = (manifest: Record<string, unknown>, userId = OWNER) =>
  syncOnsiteDraftLinks(db(), { slug: SLUG, manifest, userId, logAs: 'test' });

describe('syncOnsiteDraftLinks — the reused draft', () => {
  it('🔴 a manifest that CHANGED both links: the draft shows the new ones', async () => {
    await listing();
    await sync({ name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS });
    expect(await links()).toEqual({ source_repo_url: STORED_REPO, issue_tracker_url: BUGS });
  });

  it('🔴 a manifest that ADDED both links to a draft minted without them', async () => {
    await listing({ source_repo_url: null, issue_tracker_url: null });
    await sync({ name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS });
    expect(await links()).toEqual({ source_repo_url: STORED_REPO, issue_tracker_url: BUGS });
  });

  it('🔴 a manifest that DROPPED both links: the draft clears them', async () => {
    await listing();
    await sync({ name: 'Pixel Garden' });
    expect(await links()).toEqual({ source_repo_url: null, issue_tracker_url: null });
  });

  it('a reused draft ends with the links a fresh draft of the same manifest is minted with', async () => {
    const manifest = { name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS };
    await listing();
    await sync(manifest);
    const reused = await links();
    await h.pg.exec(`DELETE FROM "app_listings";`);
    const id = await createOnsiteDraftListing(db(), {
      slug: SLUG,
      manifest,
      userId: OWNER,
      logAs: 'test',
    });
    expect(await links(id)).toEqual(reused);
  });

  it.each([
    ['ANOTHER user’s draft of the slug', { user_id: OTHER }],
    ['the owner’s APPROVED listing', { status: 'approved', app_block_id: 'blk_1' }],
    ['a draft with a backing AppBlock', { app_block_id: 'blk_1' }],
    ['a shadow revision draft', { revision_of_id: 'apl_parent' }],
    ['the owner’s OFF-SITE draft', { kind: 'offsite' }],
    ['the owner’s pending listing', { status: 'pending' }],
  ] as const)('never writes %s', async (_, over) => {
    if ('revision_of_id' in over)
      await listing({
        id: 'apl_parent',
        slug: 'parent-app',
        status: 'approved',
        app_block_id: 'blk_p',
      });
    await listing(over);
    await sync({ name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS });
    expect(await links()).toEqual({ source_repo_url: OLD_REPO, issue_tracker_url: OLD_BUGS });
  });

  it('positive control for the cases above: the same sync DOES write the owner’s draft', async () => {
    await listing();
    await sync({ name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS });
    expect(await links()).not.toEqual({ source_repo_url: OLD_REPO, issue_tracker_url: OLD_BUGS });
  });

  it('a draft of ANOTHER slug of the same owner is untouched', async () => {
    await listing({ id: 'apl_other_slug', slug: 'other-app' });
    await listing();
    await sync({ name: 'Pixel Garden', repository: RAW_REPO, bugs: BUGS });
    expect(await links('apl_other_slug')).toEqual({
      source_repo_url: OLD_REPO,
      issue_tracker_url: OLD_BUGS,
    });
    expect(await links()).toEqual({ source_repo_url: STORED_REPO, issue_tracker_url: BUGS });
  });
});
