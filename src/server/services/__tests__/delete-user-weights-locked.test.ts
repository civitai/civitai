import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as RecipeRunner from '@civitai/db-queries/recipe-runner';

// The account path revokes run authorizations through Kysely; this suite has no runner table.
vi.mock('@civitai/db-queries/recipe-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof RecipeRunner>()),
  revokeRunnerAuthorizations: vi.fn(async () => 0),
}));

import * as UserService from '~/server/services/user.service';

/**
 * An owner deleting their own account with its models erases a model holding a weights-locked
 * version too (a moderation ruling: the lock keeps the owner from changing what generation is
 * served, not from erasing their account), and the deletion is logged by model and version id.
 */

const OWNER = 42;
const MODERATOR = 1;
const LOCKED = [
  { modelId: 7, versionId: 70 },
  { modelId: 7, versionId: 71 },
];

const lockLog = () =>
  loggingMock.logToAxiom.mock.calls
    .map(([arg]) => arg as Record<string, unknown>)
    .filter((arg) => arg?.name === 'self-deleted-weights-locked');

beforeEach(() => {
  vi.clearAllMocks();
  loggingMock.logToAxiom.mockImplementation(() => ({ catch: () => undefined }));
  dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: OWNER, meta: {} });
  dbMock.dbWrite.user.update.mockResolvedValue({});
  dbMock.dbWrite.model.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.account.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.session.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userEngagement.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.$transaction.mockImplementation(async (ops: unknown) =>
    Promise.all(ops as unknown[])
  );
  // The version-status UPDATE inside the delete returns nothing; the lock read returns LOCKED.
  dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
    strings.join('?').includes('mv.flags &') ? LOCKED : []) as never);
});

const deleteAs = (actorId: number) =>
  UserService.deleteUser({
    id: OWNER,
    username: 'owner',
    removeModels: true,
    actorId,
  } as Parameters<typeof UserService.deleteUser>[0]);

describe('deleteUser — a model holding a weights-locked version', () => {
  it('🔴 the owner deleting their own account deletes the locked model with the rest', async () => {
    await expect(deleteAs(OWNER)).resolves.toBeDefined();

    expect(dbMock.dbWrite.model.updateMany).toHaveBeenCalledWith({
      where: { userId: OWNER },
      data: expect.objectContaining({ status: 'Deleted' }),
    });
  });

  it('🔴 logs the locked model and version ids of a self deletion', async () => {
    await deleteAs(OWNER);

    expect(lockLog()).toEqual([
      expect.objectContaining({ count: 2, modelIds: [7], versionIds: [70, 71] }),
    ]);
  });

  it('logs nothing for a moderator deletion', async () => {
    await deleteAs(MODERATOR);

    expect(lockLog()).toEqual([]);
  });
});
