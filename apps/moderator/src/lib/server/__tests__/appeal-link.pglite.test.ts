import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { IMAGE_PAGES_SCHEMA } from './appeal-media-schema';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import type { AppealLinkNotice } from '$lib/tickets/appeals';

/**
 * A link to one appeal, through the pages' own loads: it opens past page 1, and it never shows what the
 * queue it opens in would leave out.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, flagAppeals } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  flagAppeals: vi.fn(),
}));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
vi.mock('../clickhouse', () => ({ getClickhouse: () => ({}) }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));
// Its query is run against Postgres in minor-flag-appeals.pglite.test.ts, linked appeal included.
vi.mock('../minor-hash.service', async (original) => ({
  ...(await original<object>()),
  getMinorFlagAppealsForReview: flagAppeals,
  getMinorFlagAppealGroups: async () => [],
}));

const link = await import('../../../routes/appeal/[id]/+page.server');
const site = await import('../../../routes/appeals/[queue=appealQueue]/+page.server');
const removed = await import('../../../routes/images/removed-appeals/+page.server');
const images = await import('../../../routes/images/[slug]/+page.server');
const reports = await import('../../../routes/reports/image/+page.server');
const audio = await import('../../../routes/audio-review/+page.server');
const flags = await import('../../../routes/models/flags/appeals/+page.server');
const { applyGrants, canAccess, SUPER_ROLE } = await import('../access');

const OWNER = 7;
const EXCLUDED_OWNER = 8;
const ADMIN = { id: 3, roles: [SUPER_ROLE] };
/** Holds every appeal queue's page, and not the review that opens withheld media. */
const REVIEWER = { id: 2, roles: ['appeals-reviewer'] };
const NOBODY = { id: 4, roles: ['other-role'] };

const PICTURE = 4_000;
const SONG = 4_001;
const WITHHELD = 4_002;
const WITHHELD_DECIDED = 4_003;

// Appeal ids. The filler rows are older, so each of these sits after a full page.
const ACCOUNT = 9_001;
const REMOVED = 9_002;
const IMAGE = 9_003;
const SONG_APPEAL = 9_004;
const MODEL_FLAG = 9_005;
const EXCLUDED = 9_006;
const WITHHELD_APPEAL = 9_007;
const WITHHELD_DECIDED_APPEAL = 9_008;
const DECIDED_ACCOUNT = 9_009;
const NO_QUEUE = 9_010;
const DECIDED_IMAGE = 9_011;
const EXCLUDED_DECIDED = 9_012;
const MISSING = 9_999;

let db: PGlite;

beforeEach(async () => {
  applyGrants(
    Object.fromEntries(
      [
        '/appeals/account',
        '/appeals/articles',
        '/images/appeals',
        '/images/removed-appeals',
        '/audio-review',
        '/models/flags/appeals',
      ].map((path) => [path, REVIEWER.roles])
    )
  );
  flagAppeals.mockReset();
  flagAppeals.mockResolvedValue({ items: [], hasMore: false });
  db = await freshPglite();
  await db.exec(IMAGE_PAGES_SCHEMA);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(`
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS meta JSONB,
      ADD COLUMN IF NOT EXISTS "muteExpiresAt" TIMESTAMP(3);
    ALTER TABLE "Appeal" ADD COLUMN IF NOT EXISTS context JSONB,
      ADD COLUMN IF NOT EXISTS "buzzTransactionId" TEXT,
      ADD COLUMN IF NOT EXISTS "internalNotes" TEXT;
    CREATE TABLE IF NOT EXISTS "Track" ("imageId" INTEGER PRIMARY KEY, "coverImageId" INTEGER UNIQUE);
    CREATE TABLE IF NOT EXISTS "UserReport" ("userId" INTEGER, "reportId" INTEGER);
    CREATE TABLE IF NOT EXISTS "RatingReview" (id SERIAL PRIMARY KEY, "entityType" TEXT, "entityId" INTEGER, status TEXT);
    CREATE TABLE IF NOT EXISTS "TextScanHold" (id SERIAL PRIMARY KEY, "entityType" TEXT, "entityId" INTEGER, label TEXT, status TEXT, "createdAt" TIMESTAMP(3));
    INSERT INTO "User" (id, username) VALUES (${OWNER}, 'owner'), (${EXCLUDED_OWNER}, 'excluded');
    INSERT INTO "User" (id, username) SELECT n, 'filler' || n FROM generate_series(1001, 1120) n;
    INSERT INTO "Image" (id, url, type, ingestion, "needsReview", "blockedFor", "userId")
      SELECT n + 1000, 'k' || n, 'image', 'Blocked', 'appeal', 'moderated', n
      FROM generate_series(1001, 1120) n;
    INSERT INTO "Image" (id, url, type, ingestion, "needsReview", "blockedFor", "userId") VALUES
      (${PICTURE}, 'picture', 'image', 'Blocked', 'appeal', 'moderated', ${OWNER}),
      (${SONG}, 'song', 'audio', 'Blocked', 'appeal', 'moderated', ${OWNER}),
      (${WITHHELD}, 'withheld-key', 'image', 'Blocked', 'appeal', 'CSAM', ${EXCLUDED_OWNER}),
      (${WITHHELD_DECIDED}, 'withheld-key-2', 'image', 'Blocked', NULL, 'CSAM', ${EXCLUDED_OWNER});
    INSERT INTO "Appeal" (id, "userId", "entityType", "entityId", category, "createdAt")
      SELECT n, n, 'User', n, 'Account', '2026-01-01' FROM generate_series(1001, 1120) n;
    INSERT INTO "Appeal" (id, "userId", "entityType", "entityId", "entityRemovedAt", "createdAt")
      SELECT n + 1000, n, 'Image', n, '2026-01-01', '2026-01-01' FROM generate_series(1001, 1120) n;
    INSERT INTO "Appeal" (id, "userId", "entityType", "entityId", "createdAt")
      SELECT n + 2000, n, 'Image', n + 1000, '2026-01-01' FROM generate_series(1001, 1120) n;
    INSERT INTO "Appeal" (id, "userId", "entityType", "entityId", status, category,
      "entityRemovedAt", "resolvedAt", "resolvedMessage", "appealMessage", "createdAt") VALUES
      (${ACCOUNT}, ${OWNER}, 'User', ${OWNER}, 'Pending', 'Account', NULL, NULL, NULL, 'text', '2026-02-01'),
      (${REMOVED}, ${OWNER}, 'Image', 1, 'Pending', NULL, '2026-02-01', NULL, NULL, 'text', '2026-02-01'),
      (${IMAGE}, ${OWNER}, 'Image', ${PICTURE}, 'Pending', NULL, NULL, NULL, NULL, 'text', '2026-02-01'),
      (${SONG_APPEAL}, ${OWNER}, 'Image', ${SONG}, 'Pending', NULL, NULL, NULL, NULL, 'text', '2026-02-01'),
      (${MODEL_FLAG}, ${OWNER}, 'Model', 5, 'Pending', NULL, NULL, NULL, NULL, 'text', '2026-02-01'),
      (${EXCLUDED}, ${EXCLUDED_OWNER}, 'Model', 6, 'Pending', NULL, '2026-02-01', NULL, NULL, 'text', '2026-02-01'),
      (${WITHHELD_APPEAL}, ${EXCLUDED_OWNER}, 'Image', ${WITHHELD}, 'Pending', NULL, NULL, NULL, NULL, 'secret words', '2026-02-01'),
      (${WITHHELD_DECIDED_APPEAL}, ${EXCLUDED_OWNER}, 'Image', ${WITHHELD_DECIDED}, 'Rejected', NULL, NULL, '2026-02-03', 'said', 'text', '2026-02-01'),
      (${DECIDED_ACCOUNT}, ${OWNER}, 'User', ${OWNER}, 'Rejected', 'Account', NULL, '2026-02-03', 'said', 'text', '2026-02-01'),
      (${NO_QUEUE}, ${OWNER}, 'Article', 1, 'Pending', NULL, NULL, NULL, NULL, 'text', '2026-02-01'),
      (${DECIDED_IMAGE}, ${OWNER}, 'Image', ${PICTURE}, 'Approved', NULL, NULL, '2026-02-03', 'said', 'text', '2026-01-15'),
      (${EXCLUDED_DECIDED}, ${EXCLUDED_OWNER}, 'Model', 6, 'Void', NULL, '2026-02-01', '2026-02-03', NULL, 'text', '2026-02-01');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  applyGrants({});
  dbHandle.current = null;
  await db.close();
});

type User = { id: number; roles: string[] };
type Loaded = {
  items: { id: number; restricted?: boolean }[];
  pinned: { id: number; appealId?: number } | null;
  appealNotice: AppealLinkNotice | null;
  appeals: { items: { id: number }[]; notice: AppealLinkNotice | null };
};

const loadAt = (
  load: (event: never) => unknown,
  path: string,
  user: User,
  params: Record<string, string> = {}
) =>
  load({
    url: new URL(path, 'https://mod.example'),
    params,
    locals: { user, grants: {} },
  } as never) as Promise<Loaded>;

const account = (query: string, user: User = REVIEWER) =>
  loadAt(site.load, `/appeals/account${query}`, user, { queue: 'account' });
const removedPage = (query: string, user: User = REVIEWER) =>
  loadAt(removed.load, `/images/removed-appeals${query}`, user);
const imagePage = (query: string, user: User = REVIEWER) =>
  loadAt(images.load, `/images/appeals${query}`, user, { slug: 'appeals' });
const audioPage = (query: string, user: User = REVIEWER) =>
  loadAt(audio.load, `/audio-review?tab=appeals${query}`, user);
const flagPage = (query: string, user: User = REVIEWER) =>
  loadAt(flags.load, `/models/flags/appeals${query}`, user);

const follow = (id: number | string, user: User) =>
  loadAt(link.load, `/appeal/${id}`, user, { id: String(id) }).then(
    () => {
      throw new Error('the link neither redirected nor refused');
    },
    (e: { status: number; location?: string; body?: { message: string } }) => e
  );

const unavailable = (id: number) => ({ id, state: 'unavailable' });

describe('an appeal past page 1 opens from its link', () => {
  it('beside the whole account queue', async () => {
    const plain = await account('');
    const linked = await account(`?appeal=${ACCOUNT}`);
    expect(plain.items.map((i) => i.id)).not.toContain(ACCOUNT);
    expect(linked.items).toHaveLength(plain.items.length);
    expect(linked.pinned?.id).toBe(ACCOUNT);
  });

  it('and a reload with a row of the page selected keeps the queue whole', async () => {
    const page = await account('?appeal=1003');
    expect(page.items).toHaveLength(50);
    expect(page).toMatchObject({ pinned: null, appealNotice: null });
  });

  it('on the removed-content queue', async () => {
    expect((await removedPage('')).items.map((i) => i.id)).not.toContain(REMOVED);
    expect((await removedPage(`?appeal=${REMOVED}`)).items.map((i) => i.id)).toEqual([REMOVED]);
  });

  it('on the image queue, whatever the level filter', async () => {
    expect((await imagePage('')).items.map((i) => i.id)).not.toContain(PICTURE);
    await db.exec(`UPDATE "Image" SET "nsfwLevel" = 16 WHERE id = ${PICTURE}`);
    const linked = await imagePage(`?appeal=${IMAGE}&level=1&cursor=99999`);
    expect(linked.items.map((i) => i.id)).toEqual([PICTURE]);
  });

  it('on Audio review', async () => {
    const { appeals } = await audioPage(`&appeal=${SONG_APPEAL}&kind=cover&page=4`);
    expect(appeals.items.map((i) => i.id)).toEqual([SONG]);
  });

  it('beside the whole model flag queue', async () => {
    const row = (appealId: number) => ({ appealId, coverImages: [], comFace: null });
    flagAppeals.mockImplementation(async (q: { appealId?: number }) => ({
      items: q.appealId ? [row(q.appealId)] : [row(1)],
      hasMore: true,
    }));
    const page = await flagPage(`?appeal=${MODEL_FLAG}&flag=minor`);
    expect(page.items).toHaveLength(1);
    expect(page.pinned?.appealId).toBe(MODEL_FLAG);
  });
});

describe('what a queue leaves out stays out of its linked view', () => {
  it('says an excluded appeal is not available, pending or decided', async () => {
    for (const id of [EXCLUDED, EXCLUDED_DECIDED])
      expect(await removedPage(`?appeal=${id}`)).toMatchObject({
        items: [],
        appealNotice: unavailable(id),
      });
  });

  it('withholds an image exactly as the list does', async () => {
    const page = await imagePage(`?appeal=${WITHHELD_APPEAL}`);
    expect(page.items.map((i) => [i.id, i.restricted])).toEqual([[WITHHELD, true]]);
    expect(JSON.stringify(page)).not.toMatch(/withheld-key|secret words/);
    // Shown to the holder of the grant, so the check above can fail.
    const open = await imagePage(`?appeal=${WITHHELD_APPEAL}`, ADMIN);
    expect(JSON.stringify(open)).toMatch(/withheld-key.*secret words|secret words.*withheld-key/);
  });

  it('says nothing about a decided appeal of a withheld image', async () => {
    const query = `?appeal=${WITHHELD_DECIDED_APPEAL}`;
    expect((await imagePage(query)).appealNotice).toEqual(unavailable(WITHHELD_DECIDED_APPEAL));
    expect((await imagePage(query, ADMIN)).appealNotice).toMatchObject({ state: 'decided' });
  });

  it('answers another queue’s appeal and a missing one alike', async () => {
    for (const id of [IMAGE, DECIDED_IMAGE, MISSING]) {
      expect((await account(`?appeal=${id}`)).appealNotice).toEqual(unavailable(id));
      expect((await removedPage(`?appeal=${id}`)).appealNotice).toEqual(unavailable(id));
      expect((await flagPage(`?appeal=${id}`)).appealNotice).toEqual(unavailable(id));
      expect((await audioPage(`&appeal=${id}`)).appeals.notice).toEqual(unavailable(id));
    }
    expect((await imagePage(`?appeal=${ACCOUNT}`)).appealNotice).toEqual(unavailable(ACCOUNT));
  });
});

describe('a decided appeal', () => {
  it('shows its outcome and date, and nothing else of it', async () => {
    const at = new Date('2026-02-03');
    const byAccount = await account(`?appeal=${DECIDED_ACCOUNT}`);
    expect(byAccount.pinned).toBeNull();
    expect(byAccount.appealNotice).toEqual({
      id: DECIDED_ACCOUNT,
      state: 'decided',
      status: 'Rejected',
      at,
    });
    const image = await imagePage(`?appeal=${DECIDED_IMAGE}`);
    expect(image.items).toEqual([]);
    expect(image.appealNotice).toEqual({
      id: DECIDED_IMAGE,
      state: 'decided',
      status: 'Approved',
      at,
    });
  });
});

describe('the id-only link', () => {
  it.each([
    [ACCOUNT, `/appeals/account?appeal=${ACCOUNT}`],
    [REMOVED, `/images/removed-appeals?appeal=${REMOVED}`],
    [IMAGE, `/images/appeals?appeal=${IMAGE}`],
    [SONG_APPEAL, `/audio-review?tab=appeals&appeal=${SONG_APPEAL}`],
    [MODEL_FLAG, `/models/flags/appeals?appeal=${MODEL_FLAG}`],
  ])('sends appeal %i to its queue', async (id, location) => {
    expect(await follow(id, REVIEWER)).toMatchObject({ status: 303, location });
  });

  it('is open to every moderator, and refuses one without the queue’s grant the same way for every kind', async () => {
    expect(canAccess(NOBODY, `/appeal/${ACCOUNT}`)).toBe(true);
    const refusals = await Promise.all(
      [ACCOUNT, REMOVED, IMAGE, SONG_APPEAL, MODEL_FLAG].map((id) => follow(id, NOBODY))
    );
    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ status: 403 });
      expect(refusal).toEqual(refusals[0]);
    }
  });

  it('leaves the queues themselves closed to that moderator', () => {
    for (const path of ['/appeals/account', '/images/appeals', '/audio-review'])
      expect(canAccess(NOBODY, path)).toBe(false);
  });

  it('answers a missing appeal, one no queue shows and a malformed id alike', async () => {
    const answers = await Promise.all(
      [MISSING, NO_QUEUE, 'abc', '99999999999'].map((id) => follow(id, ADMIN))
    );
    for (const answer of answers) {
      expect(answer).toMatchObject({ status: 404 });
      expect(answer).toEqual(answers[0]);
    }
  });
});

describe('a report link whose image was deleted', () => {
  const report = async (id: number) =>
    (await loadAt(reports.load, `/reports/image?report=${id}`, ADMIN)) as unknown as {
      items: unknown[];
      reportImageDeleted: boolean;
    };

  it('says so, and only then', async () => {
    const { REPORT_ENTITIES } = await import('../report-entities');
    for (const { reportTable } of REPORT_ENTITIES)
      await db.exec(`CREATE TABLE IF NOT EXISTS "${reportTable}" ("reportId" INTEGER)`);
    await db.exec(`
      CREATE TYPE "EntityType" AS ENUM ('Image');
      CREATE TYPE "JobQueueType" AS ENUM ('PendingDelete');
      CREATE TABLE "ModerationRule" (id INTEGER PRIMARY KEY, action TEXT, enabled BOOLEAN);
      CREATE TABLE "ModerationRuleVersion" ("ruleId" INTEGER, action TEXT);
      CREATE TABLE IF NOT EXISTS "JobQueue" (type "JobQueueType", "entityType" "EntityType", "entityId" INTEGER, data JSONB);
      INSERT INTO "Report" (id, "userId", reason, status) VALUES
        (1, ${OWNER}, 'TOSViolation', 'Pending'), (2, ${OWNER}, 'TOSViolation', 'Pending'),
        (3, ${OWNER}, 'TOSViolation', 'Pending');
      INSERT INTO "ImageReport" ("imageId", "reportId") VALUES (${PICTURE}, 1);
      INSERT INTO "ModelReport" ("reportId") VALUES (3);
    `);
    expect(await report(1)).toMatchObject({ items: [{ id: PICTURE }], reportImageDeleted: false });
    expect(await report(2)).toMatchObject({ items: [], reportImageDeleted: true });
    // Another entity's report, and no report at all.
    expect(await report(3)).toMatchObject({ items: [], reportImageDeleted: false });
    expect(await report(4)).toMatchObject({ items: [], reportImageDeleted: false });
  });
});
