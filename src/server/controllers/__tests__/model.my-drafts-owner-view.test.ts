import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getMyDraftModelsHandler } from '~/server/controllers/model.controller';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// civitai/civitai#11015: My Drafts leaves out the owner's taken-down models on a scoped key.

const SCOPED_KEY = {
  tokenScope: TokenScope.ModelsRead,
  apiKeyId: 5,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 5 },
};

async function draftsWhere(credential: object) {
  await getMyDraftModelsHandler({
    input: { page: 1, limit: 10 },
    ctx: { user: { id: 7 }, tokenScope: TokenScope.Full, apiKeyId: null, ...credential },
  } as unknown as Parameters<typeof getMyDraftModelsHandler>[0]);
  return dbMock.dbRead.model.findMany.mock.calls.at(-1)?.[0]?.where;
}

beforeEach(() => {
  dbMock.dbRead.model.findMany.mockReset();
  dbMock.dbRead.model.findMany.mockResolvedValue([]);
  dbMock.dbRead.model.count.mockResolvedValue(0);
});

describe('model.getMyDraftModels and takedowns', () => {
  it('leaves them out on a scoped key', async () => {
    expect((await draftsWhere(SCOPED_KEY))?.AND).toContainEqual({
      status: { not: 'UnpublishedViolation' },
    });
  });

  it('keeps them on a session', async () => {
    const where = await draftsWhere({});
    expect(where?.userId).toBe(7);
    expect(where?.AND).toBeUndefined();
  });
});
