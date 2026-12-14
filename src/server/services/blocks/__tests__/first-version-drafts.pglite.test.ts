import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { readFirstVersionDrafts } from '~/server/services/blocks/onsite-draft-listing';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * The owner's read of each unkeyed first version's pre-approval draft (`listMyPublishRequests`
 * reports its listing problems from it), with its real Prisma where against PGlite. A withdraw
 * keeps the draft, so a withdrawn first version reads it like a pending or rejected one; a
 * withdrawn one whose draft is gone reads none.
 */

const OWNER = 7;
const OTHER = 8;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "app_listings" (
      "id" text PRIMARY KEY, "kind" text NOT NULL, "slug" text UNIQUE NOT NULL,
      "status" text NOT NULL, "app_block_id" text, "user_id" int NOT NULL, "icon_id" int
    );
  `);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  await h.pg.exec(`DELETE FROM "app_listings";`);
});

async function listing(
  id: string,
  slug: string,
  { status = 'draft', appBlockId = null as string | null, userId = OWNER } = {}
) {
  await h.pg.query(
    `INSERT INTO "app_listings" ("id", "kind", "slug", "status", "app_block_id", "user_id")
     VALUES ($1, 'onsite', $2, $3, $4, $5)`,
    [id, slug, status, appBlockId, userId]
  );
}

const row = (slug: string, status: string, appBlockId: string | null = null) => ({
  slug,
  status,
  appBlock: appBlockId ? { id: appBlockId } : null,
});

async function read(rows: ReturnType<typeof row>[]) {
  const bySlug = await readFirstVersionDrafts<{ id: string; slug: string }>(h.prisma, {
    userId: OWNER,
    rows,
    select: { id: true },
  });
  return Object.fromEntries([...bySlug].map(([slug, l]) => [slug, l.id]));
}

describe('readFirstVersionDrafts', () => {
  it('a withdrawn first version reads its kept draft, as pending and rejected ones do', async () => {
    await listing('apl_w', 'wd-app');
    await listing('apl_p', 'pend-app');
    await listing('apl_r', 'rej-app');

    expect(
      await read([
        row('wd-app', 'withdrawn'),
        row('pend-app', 'pending'),
        row('rej-app', 'rejected'),
      ])
    ).toEqual({ 'wd-app': 'apl_w', 'pend-app': 'apl_p', 'rej-app': 'apl_r' });
  });

  it('a withdrawn first version whose draft is gone reads no listing', async () => {
    // Purged: no row at all.
    // Superseded: another user's draft now holds the name.
    await listing('apl_other', 'taken-app', { userId: OTHER });
    // Already transitioned: the listing is keyed and approved.
    await listing('apl_live', 'live-app', { status: 'approved', appBlockId: 'blk_1' });

    expect(
      await read([
        row('purged-app', 'withdrawn'),
        row('taken-app', 'withdrawn'),
        row('live-app', 'withdrawn'),
      ])
    ).toEqual({});
  });

  it('an approved or keyed row reads no draft, even where one exists', async () => {
    await listing('apl_a', 'appr-app');
    await listing('apl_k', 'keyed-app');

    expect(
      await read([row('appr-app', 'approved'), row('keyed-app', 'withdrawn', 'blk_k')])
    ).toEqual({});
  });
});
