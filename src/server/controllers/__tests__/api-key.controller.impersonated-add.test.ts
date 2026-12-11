import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';

import { addApiKeyHandler } from '~/server/controllers/api-key.controller';

const USER_ID = 31;
const MODERATOR_ID = 5;
const OPEN = { muted: false, mutedAt: null, bannedAt: null, deletedAt: null };

type KeyRow = { id: number; userId: number; key: string };
let keys: KeyRow[] = [];
type ModActivityRow = { userId: number; activity: string; entityId: number[]; details: unknown };
let modActivity: ModActivityRow[] = [];

// As the real session builds it: an impersonated user never carries isModerator.
function givenModeratorAccount() {
  dbMock.dbWrite.user.findUnique.mockResolvedValue({ ...OPEN, isModerator: true } as never);
}

function add(impersonatedBy?: number) {
  return addApiKeyHandler({
    ctx: {
      user: { id: USER_ID, muted: false, mutedAt: null, isModerator: false },
      ...(impersonatedBy != null ? { impersonatedBy } : {}),
    } as never,
    input: { name: 'dev key', tokenScope: 1n } as never,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
  keys = [];
  modActivity = [];
  dbMock.dbWrite.user.findUnique.mockReset();
  dbMock.dbWrite.user.findUnique.mockResolvedValue(OPEN as never);
  dbMock.dbWrite.apiKey.create.mockReset();
  dbMock.dbWrite.apiKey.create.mockImplementation((async ({ data }: { data: KeyRow }) => {
    keys.push({ ...data, id: 100 + keys.length });
    return {};
  }) as never);
  dbMock.dbWrite.apiKey.findUniqueOrThrow.mockReset();
  dbMock.dbWrite.apiKey.findUniqueOrThrow.mockImplementation((async ({
    where,
  }: {
    where: { key: string };
  }) => {
    const row = keys.find((k) => k.key === where.key);
    if (!row) throw new Error('No ApiKey found');
    return row;
  }) as never);
  dbMock.dbWrite.apiKey.findMany.mockReset();
  dbMock.dbWrite.apiKey.findMany.mockImplementation((async ({
    where,
  }: {
    where: { key: string; userId: number };
  }) => keys.filter((k) => k.key === where.key && k.userId === where.userId)) as never);
  dbMock.dbWrite.apiKey.deleteMany.mockReset();
  dbMock.dbWrite.apiKey.deleteMany.mockImplementation((async ({
    where,
  }: {
    where: { AND: [unknown, { id: { in: number[] } }] };
  }) => {
    const ids = where.AND[1].id.in;
    const before = keys.length;
    keys = keys.filter((k) => !ids.includes(k.id));
    return { count: before - keys.length };
  }) as never);
  // trackModActivity's INSERT with details binds (userId, entityType, activity, entityId[], details).
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockImplementation(((
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (strings.join('?').includes('INSERT INTO "ModActivity"')) {
      const [userId, , activity, entityId, details] = values as [
        number,
        string,
        string,
        number[],
        string
      ];
      modActivity.push({ userId, activity, entityId, details: JSON.parse(details) });
    }
    return Promise.resolve(1);
  }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Allowed since civitai/civitai#12351: staff create keys for test accounts they impersonate.
describe('apiKey.add while a moderator is impersonating', () => {
  it('creates the key and records the moderator, the account and the key', async () => {
    await expect(add(MODERATOR_ID)).resolves.toEqual(expect.any(String));
    expect(keys).toEqual([expect.objectContaining({ id: 100, userId: USER_ID })]);
    expect(modActivity).toEqual([
      {
        userId: MODERATOR_ID,
        activity: 'mintApiKeyWhileImpersonating',
        entityId: [USER_ID],
        details: { apiKeyId: '100', name: 'dev key' },
      },
    ]);
  });

  it('deletes the key again when the audit row cannot be written', async () => {
    dbMock.dbWrite.$executeRaw.mockRejectedValue(new Error('primary unavailable'));
    await expect(add(MODERATOR_ID)).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(dbMock.dbWrite.apiKey.create).toHaveBeenCalledTimes(1);
    expect(keys).toEqual([]);
  });

  it('still fails, not with the delete error, when the delete fails too', async () => {
    dbMock.dbWrite.$executeRaw.mockRejectedValue(new Error('primary unavailable'));
    dbMock.dbWrite.apiKey.findMany.mockRejectedValue(new Error('delete failed'));
    await expect(add(MODERATOR_ID)).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('refuses a moderator account, creating nothing', async () => {
    givenModeratorAccount();
    await expect(add(MODERATOR_ID)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "API keys can't be created for a moderator account while impersonating",
    });
    expect(keys).toEqual([]);
    expect(modActivity).toEqual([]);
  });

  it("CONTROL: the user's own session creates a key and records nothing", async () => {
    await expect(add()).resolves.toEqual(expect.any(String));
    expect(keys).toHaveLength(1);
    expect(modActivity).toEqual([]);
  });

  it("CONTROL: a moderator's own session still creates a key", async () => {
    givenModeratorAccount();
    await expect(add()).resolves.toEqual(expect.any(String));
    expect(keys).toHaveLength(1);
  });
});
