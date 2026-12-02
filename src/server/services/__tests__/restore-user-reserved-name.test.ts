import {
  NOT_RESERVED_LOOKALIKES,
  RESERVED_LOOKALIKES,
} from '@civitai/shared/username-lookalike.fixtures';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as KyselyDb from '~/server/db/kyselyDb';
import type * as AccountDeletionImages from '~/server/services/account-deletion-images';
import type * as HatSync from '~/server/events/points/sync';
import type * as UserRestrictionService from '~/server/services/user-restriction.service';

/**
 * Restoring a closed account cannot hand it the shared moderation account's reserved username,
 * and cannot restore a banned account at all.
 */

vi.mock('~/server/services/user-restriction.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserRestrictionService>()),
  reopenGenerationRestrictionsOfRestoredAccount: vi.fn(async () => 0),
}));
vi.mock('~/server/services/account-deletion-images', async (importOriginal) => ({
  ...(await importOriginal<typeof AccountDeletionImages>()),
  disarmAccountDeletionImagePurge: vi.fn(() => 'disarm-statement'),
  lockAccountDeletionPendingDeletes: vi.fn(() => 'lock-statement'),
  releaseAccountDeletionPendingDeletes: vi.fn(() => 'release-statement'),
  recordPendingImageRestore: vi.fn(async () => true),
  countPendingAccountDeletionImageRestores: vi.fn(async () => 0),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  userBasicCache: { refresh: vi.fn(async () => undefined) },
}));
vi.mock('~/server/search-index', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  usersSearchIndex: { queueUpdate: vi.fn(async () => undefined) },
}));
// The runner revoke goes through kyselyWrite; this PGlite has no runner table outside the runner tests.
const runnerDb = vi.hoisted(() => ({ pg: undefined as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', async (importOriginal) => ({
  ...(await importOriginal<typeof KyselyDb>()),
  kyselyWrite: pgliteKysely(() => runnerDb.pg),
}));
beforeAll(async () => {
  runnerDb.pg = await PGlite.create();
});
afterAll(async () => {
  await runnerDb.pg.close();
});

vi.mock('~/server/events/points/sync', async (importOriginal) => ({
  ...(await importOriginal<typeof HatSync>()),
  syncOwnerEventHats: vi.fn(),
}));

import { restoreUser } from '~/server/services/user.service';

const USER_ID = 7;
const LOOKALIKES = RESERVED_LOOKALIKES;

const restore = (username: string) =>
  restoreUser({ id: USER_ID, username, email: 'back@x.com', restoreModels: false });

beforeEach(() => {
  vi.clearAllMocks();
  setEnv({ CIVITAI_MODERATION_USER_ID: '' });
  dbMock.dbWrite.user.findFirst.mockImplementation(async ({ where }: { where: { id?: number } }) =>
    where.id === USER_ID
      ? { id: USER_ID, deletedAt: new Date('2026-07-28T00:00:00Z'), meta: {} }
      : null
  );
  dbMock.dbWrite.user.update.mockResolvedValue({ id: USER_ID });
});

describe('restoreUser and the reserved username', () => {
  it.each(['CivitaiModeration', 'civitaimoderation'])(
    'refuses restoring another account as %s',
    async (username) => {
      await expect(restore(username)).rejects.toThrow(/reserved/);
      expect(dbMock.dbWrite.user.update).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(LOOKALIKES)('refuses restoring another account as the lookalike %j', async (username) => {
    await expect(restore(username)).rejects.toThrow(/reserved/);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it.each(NOT_RESERVED_LOOKALIKES)(
    'restores another account as %j, which holds only part of the reserved name',
    async (username) => {
      await expect(restore(username)).resolves.toEqual(expect.objectContaining({ id: USER_ID }));
    }
  );

  it('refuses restoring the shared account under a lookalike of its name', async () => {
    setEnv({ CIVITAI_MODERATION_USER_ID: USER_ID });
    await expect(restore(LOOKALIKES[0])).rejects.toThrow(/keeps its reserved username/);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses restoring the shared account under another name', async () => {
    setEnv({ CIVITAI_MODERATION_USER_ID: USER_ID });
    await expect(restore('back')).rejects.toThrow(/keeps its reserved username/);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('restores the shared account itself under its name, and other accounts under other names', async () => {
    await expect(restore('back')).resolves.toEqual(expect.objectContaining({ id: USER_ID }));
    setEnv({ CIVITAI_MODERATION_USER_ID: USER_ID });
    await expect(restore('CivitaiModeration')).resolves.toEqual(
      expect.objectContaining({ id: USER_ID })
    );
  });
});

describe('restoreUser and a banned account', () => {
  const DELETED_AT = new Date('2026-07-28T00:00:00Z');
  const deleted = (bannedAt: Date | null) =>
    dbMock.dbWrite.user.findFirst.mockImplementation(
      async ({ where, select }: { where: { id?: number }; select?: Record<string, boolean> }) =>
        where.id === USER_ID
          ? {
              id: USER_ID,
              deletedAt: DELETED_AT,
              meta: {},
              // Only what the read selects, so a read that stops selecting the ban cannot see it.
              ...(select?.bannedAt ? { bannedAt } : {}),
            }
          : null
    );
  const landsFirst = () =>
    dbMock.dbWrite.user.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record found', {
        code: 'P2025',
        clientVersion: 'test',
      })
    );
  const guardedWrite = expect.objectContaining({
    where: expect.objectContaining({ id: USER_ID, deletedAt: DELETED_AT, bannedAt: null }),
  });

  it('refuses a banned account and leaves its images hidden', async () => {
    deleted(new Date('2026-07-27T00:00:00Z'));
    await expect(restore('back')).rejects.toThrow(/is banned; unban the account/);
    expect(dbMock.dbWrite.user.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses, in the purge-disarm transaction, when a ban lands before the write', async () => {
    deleted(null);
    landsFirst();
    const write = dbMock.dbWrite.user.update;
    await expect(restore('back')).rejects.toThrow(/banned, restored or deleted again meanwhile/);
    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith(guardedWrite);
    // The guarded write and the purge disarm commit or roll back together, the write first so it
    // takes the row lock before anything else is written.
    const batch = dbMock.dbWrite.$transaction.mock.calls[0][0] as unknown[];
    expect(batch).toHaveLength(4);
    expect(batch[0]).toBe(write.mock.results[0].value);
  });

  it('passes any other failure of the write through unchanged', async () => {
    deleted(null);
    dbMock.dbWrite.user.update.mockRejectedValueOnce(new Error('connection reset'));
    await expect(restore('back')).rejects.toThrow('connection reset');
  });

  it('refuses the model reclaim too, in the same transaction, when a ban lands first', async () => {
    deleted(null);
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ id: 501 }]);
    landsFirst();
    await expect(
      restoreUser({ id: USER_ID, username: 'back', email: 'back@x.com', restoreModels: true })
    ).rejects.toThrow(/banned, restored or deleted again meanwhile/);
    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith(guardedWrite);
    // One batch: the guarded write, the purge disarm, the drain's lock and release, the reclaim and
    // its ownership record.
    expect(dbMock.dbWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.$transaction.mock.calls[0][0]).toHaveLength(6);
  });

  it('reports how many models the reclaim moved, and none when there was nothing to reclaim', async () => {
    deleted(null);
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ id: 501 }, { id: 502 }, { id: 503 }]);
    dbMock.dbWrite.$transaction.mockResolvedValueOnce([{ id: USER_ID }, 0, 0, [], { count: 2 }, 2]);
    await expect(
      restoreUser({ id: USER_ID, username: 'back', email: 'back@x.com', restoreModels: true })
    ).resolves.toMatchObject({ modelsRestored: 2, modelIds: [501, 502, 503] });

    dbMock.dbWrite.$transaction.mockResolvedValueOnce([{ id: USER_ID }, 0, 0, []]);
    await expect(restore('back')).resolves.toMatchObject({ modelsRestored: 0, modelIds: [] });
  });

  it('restores an account that is not banned', async () => {
    deleted(null);
    await expect(restore('back')).resolves.toEqual(expect.objectContaining({ id: USER_ID }));
    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ deletedAt: null }) })
    );
  });
});

// Deletion revokes them best-effort, so a restore revokes again, against the runner table.
describe('restoreUser and recipe runner authorizations', () => {
  beforeEach(async () => {
    await runnerDb.pg.exec(`DROP TABLE IF EXISTS runner_run_authorizations;
      CREATE TABLE runner_run_authorizations (
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, runner_client_id TEXT NOT NULL,
        revoked_at TIMESTAMPTZ, revoked_reason TEXT
      )`);
    await runnerDb.pg.query(
      `INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, revoked_at, revoked_reason)
       VALUES ('a1', $1, 'runner-a', NULL, NULL), ('a2', $1, 'runner-b', NULL, NULL),
              ('o1', $2, 'runner-a', NULL, NULL)`,
      [USER_ID, USER_ID + 1]
    );
  });
  afterEach(async () => {
    await runnerDb.pg.exec('DROP TABLE IF EXISTS runner_run_authorizations');
  });
  const authorizations = async () =>
    (
      await runnerDb.pg.query<{ id: string; revoked_reason: string | null }>(
        'SELECT id, revoked_reason FROM runner_run_authorizations ORDER BY id'
      )
    ).rows;

  it("revokes every runner's authorizations of the account before it comes back", async () => {
    await restore('back');
    expect(await authorizations()).toEqual([
      { id: 'a1', revoked_reason: 'deleted' },
      { id: 'a2', revoked_reason: 'deleted' },
      { id: 'o1', revoked_reason: null },
    ]);
    expect(dbMock.dbWrite.$transaction).toHaveBeenCalled();
  });

  it('refuses the restore when they cannot be revoked', async () => {
    await runnerDb.pg.exec(
      'ALTER TABLE runner_run_authorizations RENAME COLUMN revoked_reason TO old'
    );
    await expect(restore('back')).rejects.toThrow(/retry the restore/);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('restores where the runner tables do not exist', async () => {
    await runnerDb.pg.exec('DROP TABLE runner_run_authorizations');
    await expect(restore('back')).resolves.toEqual(expect.objectContaining({ id: USER_ID }));
  });
});
