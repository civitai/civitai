import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as RecipeRunner from '@civitai/db-queries/recipe-runner';

/**
 * A ban or an account delete takes the account's 3D models out of Published the way it takes
 * its models out: a ban unpublishes them (and an unban restores nothing), a delete with
 * "remove models" deletes them, and the owner cannot republish what a moderator unpublished.
 */

vi.mock('~/server/db/kyselyDb', async () =>
  (await import('~/__tests__/mocks/no-ledger-kysely')).noLedgerKyselyDb()
);
vi.mock('@civitai/db-queries/recipe-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof RecipeRunner>()),
  revokeRunnerAuthorizations: vi.fn(async () => 0),
}));

const { toggleBan, deleteUser } = await import('~/server/services/user.service');
const { publishModel3D, upsertModel3D } = await import('~/server/services/model3d.service');

const OWNER = 4242;
const MOD = 1;
const account = (bannedAt: Date | null) => ({
  id: OWNER,
  bannedAt,
  muted: false,
  meta: {},
  username: 'someone',
  email: 'someone@example.test',
});
const givenAccount = (bannedAt: Date | null) => {
  dbMock.dbRead.user.findUnique.mockResolvedValue(account(bannedAt) as never);
  dbMock.dbWrite.user.findUnique.mockResolvedValue(account(bannedAt) as never);
};
const ban = (extra: Record<string, unknown> = {}) =>
  toggleBan({ id: OWNER, userId: MOD, isModerator: true, ...extra } as never);

const model3dUpdates = () =>
  dbMock.dbWrite.model3D.update.mock.calls.map(([arg]) => arg as Record<string, any>);

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  loggingMock.logToAxiom.mockImplementation(() => ({ catch: () => undefined }));
  for (const model of ['userLink', 'model', 'post', 'article'] as const) {
    dbMock.dbWrite[model].deleteMany?.mockResolvedValue({ count: 0 } as never);
    dbMock.dbWrite[model].updateMany?.mockResolvedValue({ count: 0 } as never);
  }
  dbMock.dbWrite.user.update.mockResolvedValue(account(new Date()) as never);
  dbMock.dbRead.model3D.findMany.mockResolvedValue([
    { id: 31, meta: { keep: 'me' } },
    { id: 32, meta: null },
  ] as never);
  dbMock.dbWrite.model3D.update.mockResolvedValue({} as never);
  dbMock.dbWrite.model3D.updateMany.mockResolvedValue({ count: 2 } as never);
});

describe('ban', () => {
  it('🔴 unpublishes the account’s Published 3D models with a moderator stamp', async () => {
    givenAccount(null);
    await ban();

    expect(dbMock.dbRead.model3D.findMany).toHaveBeenCalledWith({
      where: { userId: OWNER, status: 'Published', deletedAt: null },
      select: { id: true, meta: true },
    });
    const updates = model3dUpdates();
    expect(updates.map((u) => u.where.id)).toEqual([31, 32]);
    for (const u of updates) {
      expect(u.data.status).toBe('Unpublished');
      expect(u.data.meta).toMatchObject({ unpublishedBy: MOD, unpublishedReason: 'other' });
    }
    expect(updates[0].data.meta.keep).toBe('me');
  });

  it('leaves 3D models alone when the moderator keeps the models', async () => {
    givenAccount(null);
    await ban({ removeModels: false });

    expect(dbMock.dbRead.model3D.findMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.model3D.update).not.toHaveBeenCalled();
  });

  it('an unban restores no 3D model, as it restores no model', async () => {
    givenAccount(new Date());
    await ban();

    expect(dbMock.dbRead.model3D.findMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.model3D.update).not.toHaveBeenCalled();
  });
});

describe('account delete', () => {
  beforeEach(() => {
    dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: OWNER, meta: {} } as never);
    dbMock.dbWrite.account.deleteMany.mockResolvedValue({ count: 0 } as never);
    dbMock.dbWrite.session.deleteMany.mockResolvedValue({ count: 0 } as never);
    dbMock.dbWrite.userEngagement.deleteMany.mockResolvedValue({ count: 0 } as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
  });
  const deleteAccount = (removeModels: boolean) =>
    deleteUser({ id: OWNER, username: 'someone', removeModels, actorId: MOD } as never);

  it('🔴 with "remove models", deletes the account’s 3D models in the delete transaction', async () => {
    await deleteAccount(true);

    expect(dbMock.dbWrite.model3D.updateMany).toHaveBeenCalledWith({
      where: { userId: OWNER, deletedAt: null },
      data: { status: 'Deleted', deletedAt: expect.any(Date), deletedBy: MOD },
    });
    expect(dbMock.dbWrite.$transaction.mock.calls[0][0]).toContain(
      dbMock.dbWrite.model3D.updateMany.mock.results[0].value
    );
  });

  it('without "remove models", leaves 3D models alone, as the models stay Published', async () => {
    await deleteAccount(false);

    expect(dbMock.dbWrite.model3D.updateMany).not.toHaveBeenCalled();
  });
});

describe('republish after a moderator unpublish', () => {
  const row = {
    id: 31,
    userId: OWNER,
    status: 'Unpublished',
    name: 'thing',
    thumbnailImageId: 5,
    deletedAt: null,
    meta: { keep: 'me', unpublishedBy: MOD, unpublishedReason: 'other' },
  };

  it('🔴 the owner is refused', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row as never);

    await expect(
      publishModel3D({ input: { id: 31 }, user: { id: OWNER } as never })
    ).rejects.toThrow('A moderator unpublished this 3D model.');
    expect(dbMock.dbWrite.model3D.update).not.toHaveBeenCalled();
  });

  it('a moderator may republish, and the stamp is cleared', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row as never);

    await publishModel3D({
      input: { id: 31 },
      user: { id: MOD, isModerator: true } as never,
    }).catch(
      () => undefined // the returned row's display shaping is not what this test is about
    );

    expect(model3dUpdates()[0]?.data).toMatchObject({ status: 'Published', meta: { keep: 'me' } });
    expect(model3dUpdates()[0]?.data.meta).not.toHaveProperty('unpublishedBy');
  });

  it('🔴 the owner cannot clear the stamp by rewriting meta', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({
      id: 31,
      userId: OWNER,
      lockedProperties: [],
      meta: row.meta,
    } as never);

    await upsertModel3D({
      input: { id: 31, meta: { other: 1, unpublishedBy: OWNER } } as never,
      user: { id: OWNER } as never,
    }).catch(() => undefined);

    expect(model3dUpdates()[0]?.data.meta).toEqual({
      other: 1,
      unpublishedBy: MOD,
      unpublishedReason: 'other',
    });
  });

  it('the owner may still republish a model they unpublished themselves', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({ ...row, meta: {} } as never);

    await publishModel3D({ input: { id: 31 }, user: { id: OWNER } as never }).catch(
      () => undefined
    );

    expect(model3dUpdates()[0]?.data.status).toBe('Published');
  });
});
