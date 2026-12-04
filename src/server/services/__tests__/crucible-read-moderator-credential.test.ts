import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const { getInfiniteCruciblesHandler, getCrucibleEntriesHandler, getRequiredModelsHandler } =
  await import('~/server/controllers/crucible.controller');

/**
 * A moderator sees a taken-down crucible on the crucible reads only on a session or a full-access
 * key (`actsAsModerator`): on an app token they read it as anyone does.
 */

const MOD = { id: 990_811_001, isModerator: true };

const SESSION = { tokenScope: TokenScope.Full, apiKeyId: null };
const APP_TOKEN = {
  tokenScope: TokenScope.Full,
  apiKeyId: 7,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client-abc' },
};
type Credential = typeof SESSION | typeof APP_TOKEN;

const ctx = (credential: Credential) => ({ user: MOD, features: {}, ...credential } as never);

const takenDown = {
  id: 1,
  status: 'Active',
  userId: 990_811_002,
  textNsfw: false,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  takenDownAt: new Date('2026-01-01'),
  prizePositions: [],
  allowedResources: [],
  image: null,
};

beforeEach(() => {
  dbMock.dbRead.crucible.findMany.mockResolvedValue([] as never);
  dbMock.dbRead.crucible.findUnique.mockResolvedValue(takenDown as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

describe('crucible.getInfinite for a moderator', () => {
  const whereFor = async (credential: Credential) => {
    await getInfiniteCruciblesHandler({ input: { limit: 10 } as never, ctx: ctx(credential) });
    return JSON.stringify(dbMock.dbRead.crucible.findMany.mock.calls.at(-1)![0].where);
  };

  it('lists taken-down crucibles on a session', async () => {
    expect(await whereFor(SESSION)).not.toContain('"takenDownAt":null');
  });

  it('leaves them out on an app token', async () => {
    expect(await whereFor(APP_TOKEN)).toContain('"takenDownAt":null');
  });
});

describe.each([
  [
    'crucible.getEntries',
    (credential: Credential) =>
      getCrucibleEntriesHandler({
        input: { crucibleId: 1, limit: 10, cursor: 1 } as never,
        ctx: ctx(credential),
      }),
  ],
  [
    'crucible.getRequiredModels',
    (credential: Credential) =>
      getRequiredModelsHandler({ input: { id: 1 } as never, ctx: ctx(credential) }),
  ],
])('%s on a taken-down crucible, for a moderator', (_, read) => {
  it('reads it on a session', async () => {
    await expect(read(SESSION)).resolves.toBeDefined();
  });

  it('is not found on an app token', async () => {
    await expect(read(APP_TOKEN)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
