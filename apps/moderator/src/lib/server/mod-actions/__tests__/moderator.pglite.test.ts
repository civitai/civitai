import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

// Every mod action the main app delegates runs as `moderatorById(userId)`. The main app checks the
// moderator too; this pins that the moderator app does not rest on that check alone (ruled by the
// Moderation Lead): a banned, deleted or demoted account is refused even while it still holds its roles.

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
vi.mock('../../page-access', () => ({ loadPageAccessGrants: async () => ({}) }));

const { activeUserById, moderatorById } = await import('../moderator');

const ACTIVE = 11;
const BANNED = 12;
const DEMOTED = 13;
const UNKNOWN = 14;
const DELETED = 15;
const DELETED_MOD = 16;

let db: PGlite;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE IF NOT EXISTS "User" ("id" INTEGER PRIMARY KEY);
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isModerator" BOOLEAN,
      ADD COLUMN IF NOT EXISTS "bannedAt" TIMESTAMP(3),
      ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
    CREATE TABLE IF NOT EXISTS "UserRole" ("userId" INTEGER, "role" TEXT);
    INSERT INTO "User" ("id", "isModerator", "bannedAt") VALUES
      (${ACTIVE}, true, NULL), (${BANNED}, true, now()), (${DEMOTED}, false, NULL);
    INSERT INTO "User" ("id", "isModerator", "deletedAt") VALUES
      (${DELETED}, false, now()), (${DELETED_MOD}, true, now());
    INSERT INTO "UserRole" VALUES
      (${ACTIVE}, 'moderator:lists'), (${BANNED}, 'moderator:lists'), (${DEMOTED}, 'moderator:lists'),
      (${UNKNOWN}, 'moderator:lists'), (${DELETED_MOD}, 'moderator:lists');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

describe('moderatorById', () => {
  it('returns an active moderator with their roles', async () => {
    await expect(moderatorById(ACTIVE)).resolves.toEqual({
      id: ACTIVE,
      roles: ['moderator:lists'],
    });
  });

  it.each([
    ['banned, still holding a moderator role', BANNED],
    ['deleted, still flagged a moderator and holding a role', DELETED_MOD],
    ['no longer a moderator, still holding a role', DEMOTED],
    ['not a user at all', UNKNOWN],
  ])('refuses an account %s', async (_case, id) => {
    await expect(moderatorById(id)).rejects.toMatchObject({
      status: 403,
      public: true,
      message: 'This account is not an active moderator.',
    });
  });
});

describe('activeUserById', () => {
  it('accepts an existing account that is not a moderator', async () => {
    await expect(activeUserById(DEMOTED)).resolves.toBeUndefined();
  });

  it.each([
    ['banned', BANNED],
    ['deleted', DELETED],
    ['not a user at all', UNKNOWN],
  ])('refuses an account %s', async (_case, id) => {
    await expect(activeUserById(id)).rejects.toMatchObject({ status: 403, public: true });
  });
});
