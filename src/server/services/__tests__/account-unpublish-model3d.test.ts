import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as RecipeRunner from '@civitai/db-queries/recipe-runner';

/**
 * Who calls the 3D model takedown writes, and when (civitai/civitai#12130). What the SQL itself
 * does is in `account-unpublish-model3d.pglite.test.ts`.
 */

vi.mock('~/server/db/kyselyDb', async () =>
  (await import('~/__tests__/mocks/no-ledger-kysely')).noLedgerKyselyDb()
);
vi.mock('@civitai/db-queries/recipe-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof RecipeRunner>()),
  revokeRunnerAuthorizations: vi.fn(async () => 0),
}));

const { toggleBan, deleteUser } = await import('~/server/services/user.service');
const { publishModel3D, unpublishModel3D, restoreModel3D, upsertModel3D } = await import(
  '~/server/services/model3d.service'
);

const OWNER = 4242;
const MOD = 1;
const STAMP = { unpublishedBy: MOD, unpublishedReason: 'other' };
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

/** The raw `UPDATE "Model3D"` statements, as SQL text plus their bound values. */
const model3dRawWrites = () =>
  dbMock.dbWrite.$executeRaw.mock.calls
    .map(([strings, ...values]) => ({
      // A nested Prisma.Sql fragment arrives as a value: inline its text.
      sql: (strings as unknown as string[])
        .map((s, i) => {
          const v = values[i] as { sql?: unknown } | undefined;
          return s + (typeof v?.sql === 'string' ? v.sql : i < values.length ? '?' : '');
        })
        .join(''),
      values: values as unknown[],
    }))
    .filter((call) => call.sql.includes('UPDATE "Model3D"'));

const asMod = { id: MOD, isModerator: true } as never;
const asOwner = { id: OWNER } as never;

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  loggingMock.logToAxiom.mockImplementation(() => ({ catch: () => undefined }));
  for (const model of ['userLink', 'model', 'post', 'article'] as const) {
    dbMock.dbWrite[model].deleteMany?.mockResolvedValue({ count: 0 } as never);
    dbMock.dbWrite[model].updateMany?.mockResolvedValue({ count: 0 } as never);
  }
  dbMock.dbWrite.user.update.mockResolvedValue(account(new Date()) as never);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
  dbMock.dbWrite.model3D.update.mockResolvedValue({} as never);
  dbMock.dbWrite.model3D.findUniqueOrThrow.mockResolvedValue({} as never);
  dbMock.dbWrite.model3D.updateMany.mockResolvedValue({ count: 2 } as never);
});

describe('ban', () => {
  it('🔴 takes the account’s 3D models down in one write on the primary', async () => {
    givenAccount(null);
    await ban();

    const writes = model3dRawWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain(`status = 'Unpublished'`);
    expect(writes[0].values).toContain(OWNER);
    expect(dbMock.dbRead.model3D.findMany).not.toHaveBeenCalled();
  });

  it('leaves 3D models alone when the moderator keeps the models', async () => {
    givenAccount(null);
    await ban({ removeModels: false });

    expect(model3dRawWrites()).toEqual([]);
  });

  it('an unban restores no 3D model, as it restores no model', async () => {
    givenAccount(new Date());
    await ban();

    expect(model3dRawWrites()).toEqual([]);
  });

  it('a failed 3D write is logged and does not fail the ban', async () => {
    givenAccount(null);
    dbMock.dbWrite.$executeRaw.mockImplementation((async (strings: string[]) => {
      if (strings.join('?').includes('UPDATE "Model3D"')) throw new Error('boom');
      return 1;
    }) as never);

    await ban();

    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ban-user-unpublish-model3d', message: 'boom' })
    );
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

describe('per-model moderation', () => {
  const row = (extra: Record<string, unknown> = {}) => ({
    id: 31,
    userId: OWNER,
    status: 'Unpublished',
    name: 'thing',
    thumbnailImageId: 5,
    deletedAt: null,
    ...extra,
  });

  it('🔴 a moderator’s unpublish stamps the row', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row({ status: 'Published' }) as never);
    await unpublishModel3D({ input: { id: 31 }, user: asMod }).catch(() => undefined);

    const writes = model3dRawWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain('SET meta =');
    expect(JSON.parse(writes[0].values.find((v) => typeof v === 'string') as string)).toEqual(
      expect.objectContaining(STAMP)
    );
  });

  it('the owner’s own unpublish leaves no stamp', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row({ status: 'Published' }) as never);
    await unpublishModel3D({ input: { id: 31 }, user: asOwner }).catch(() => undefined);

    expect(model3dRawWrites()).toEqual([]);
    expect(dbMock.dbWrite.model3D.update).toHaveBeenCalled();
  });

  it('🔴 the owner is refused when the guarded publish writes nothing', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row() as never);
    dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);

    await expect(publishModel3D({ input: { id: 31 }, user: asOwner })).rejects.toThrow(
      'A moderator unpublished this 3D model.'
    );
    expect(model3dRawWrites()[0].sql).toContain(`meta->>'unpublishedBy'`);
  });

  it('a moderator’s publish is not owner-guarded', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row() as never);
    await publishModel3D({ input: { id: 31 }, user: asMod }).catch(() => undefined);

    const writes = model3dRawWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain(`status = 'Published'`);
    expect(writes[0].sql).not.toContain(`meta->>'unpublishedBy'`);
  });

  it('🔴 restoring a deleted model stamps it as moderator-unpublished', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row({ status: 'Deleted' }) as never);
    await restoreModel3D({ id: 31, user: asMod }).catch(() => undefined);

    const writes = model3dRawWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain('SET meta =');
    expect(dbMock.dbWrite.model3D.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Unpublished' }) })
    );
  });

  it('🔴 restoring an unpublished model publishes it through the stamp-clearing write', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue(row() as never);
    await restoreModel3D({ id: 31, user: asMod }).catch(() => undefined);

    const writes = model3dRawWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain(`status = 'Published'`);
    expect(dbMock.dbWrite.model3D.update).not.toHaveBeenCalled();
  });

  it('🔴 an owner rewriting meta keeps the stamp, read under the row lock', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({
      id: 31,
      userId: OWNER,
      lockedProperties: [],
    } as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ meta: { keep: 'me', ...STAMP } }] as never);

    await upsertModel3D({
      input: { id: 31, meta: { other: 1, unpublishedBy: OWNER } } as never,
      user: asOwner,
    }).catch(() => undefined);

    expect((dbMock.dbWrite.$queryRaw.mock.calls[0][0] as unknown as string[]).join('?')).toContain(
      'FOR UPDATE'
    );
    expect(dbMock.dbWrite.model3D.update.mock.calls[0]?.[0]).toMatchObject({
      data: { meta: { other: 1, ...STAMP } },
    });
  });
});
