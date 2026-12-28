import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { permissionKey } from '$lib/permissions';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

// The grant checks are what the API exists to keep (ruled by the Moderation Lead), so they run here
// for real: the blocklist mod actions, `moderatorById`, `blocklist-edit` and the blocklist service
// against pglite. Only the boundaries are faked: Redis, the log sink, and the page-grant LOAD (its
// rows live in another database); the grants it returns are applied and checked by the real code.

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('../../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../../redis', () => ({ getRedis: vi.fn(), getSysRedis: vi.fn() }));
vi.mock('../../cache', () => ({ bustKeyBestEffort: vi.fn(async () => true) }));
vi.mock('../../axiom', () => ({ logToAxiom: vi.fn() }));
vi.mock('../../page-access', () => ({
  loadPageAccessGrants: async () => ({
    '/blocklists': ['moderator:lists'],
    [permissionKey('blocklists.scanMinorReview')]: ['moderator:scan'],
  }),
}));

const { blocklistAdd } = await import('../blocklist');

const LISTS_ONLY = 21; // the page grant, not the scan list grant
const BANNED = 22; // both grants' roles, banned
const NOT_MOD = 23; // both grants' roles, not a moderator

const SCAN_TAGS = ['qzx kept'];
const BENIGN = ['plate'];

let pg: PGlite;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS "User" ("id" INTEGER PRIMARY KEY);
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isModerator" BOOLEAN,
      ADD COLUMN IF NOT EXISTS "bannedAt" TIMESTAMP(3),
      ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
    CREATE TABLE IF NOT EXISTS "UserRole" ("userId" INTEGER, "role" TEXT);
    CREATE TABLE "Blocklist" (
      "id" SERIAL PRIMARY KEY, "type" TEXT NOT NULL, "data" TEXT[] NOT NULL,
      "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "ModActivity" (
      "id" SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER,
      "activity" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
    -- 'qzx new' is a known tagger tag, so the scan add is refused only for the grant, not the name.
    CREATE TABLE IF NOT EXISTS "Tag" ("id" INTEGER PRIMARY KEY, "name" TEXT);
    CREATE TABLE IF NOT EXISTS "TagsOnImageDetails" ("tagId" INTEGER, "automated" BOOLEAN, "source" TEXT);
    INSERT INTO "Tag" VALUES (1, 'qzx new');
    INSERT INTO "TagsOnImageDetails" VALUES (1, true, 'WD14');
    INSERT INTO "User" ("id", "isModerator", "bannedAt") VALUES
      (${LISTS_ONLY}, true, NULL), (${BANNED}, true, now()), (${NOT_MOD}, false, NULL);
    INSERT INTO "UserRole" VALUES
      (${LISTS_ONLY}, 'moderator:lists'),
      (${BANNED}, 'moderator:lists'), (${BANNED}, 'moderator:scan'),
      (${NOT_MOD}, 'moderator:lists'), (${NOT_MOD}, 'moderator:scan');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Blocklist", "ModActivity" RESTART IDENTITY;`);
  await pg.query(
    `INSERT INTO "Blocklist" ("type", "data") VALUES ('ScanMinorReviewTag', $1), ('ProfanityBenignWord', $2)`,
    [SCAN_TAGS, BENIGN]
  );
});

afterAll(async () => {
  dbHandle.current = null;
  await pg.close();
});

const add = (userId: number, type: string, entries: string[]) =>
  blocklistAdd.handler(blocklistAdd.schema.parse({ userId, type, entries }));

const list = async (type: string) =>
  (await pg.query<{ data: string[] }>(`SELECT "data" FROM "Blocklist" WHERE "type" = $1`, [type]))
    .rows[0].data;

const activityBy = async () =>
  (await pg.query<{ userId: number }>(`SELECT "userId" FROM "ModActivity"`)).rows.map(
    (r) => r.userId
  );

describe('blocklist mod actions, grants checked end to end', () => {
  it('lets a moderator with the page grant edit a list, recorded as them', async () => {
    await expect(add(LISTS_ONLY, 'ProfanityBenignWord', ['tray'])).resolves.toMatchObject({
      count: 1,
    });
    expect(await list('ProfanityBenignWord')).toEqual(['plate', 'tray']);
    expect(await activityBy()).toEqual([LISTS_ONLY]);
  });

  it('refuses the scan list to a moderator without its grant, and writes nothing', async () => {
    await expect(add(LISTS_ONLY, 'ScanMinorReviewTag', ['qzx new'])).rejects.toMatchObject({
      status: 403,
      public: true,
    });
    expect(await list('ScanMinorReviewTag')).toEqual(SCAN_TAGS);
    expect(await activityBy()).toEqual([]);
  });

  it.each([
    ['banned, still holding both roles', BANNED],
    ['no longer a moderator, still holding both roles', NOT_MOD],
  ])('refuses an account %s, on any list, and writes nothing', async (_case, userId) => {
    await expect(add(userId, 'ProfanityBenignWord', ['tray'])).rejects.toMatchObject({
      status: 403,
      message: 'This account is not an active moderator.',
    });
    expect(await list('ProfanityBenignWord')).toEqual(BENIGN);
    expect(await activityBy()).toEqual([]);
  });
});
