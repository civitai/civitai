import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const { getInfiniteCruciblesHandler } = await import('~/server/controllers/crucible.controller');

/**
 * The crucible feed lets a creator's own crucibles past the listing gates (scan, cover review,
 * level) only on a session or a full-access key: on an app token their own rows are gated like
 * anyone's.
 */

const OWNER = 990_810_001;

const SESSION = { tokenScope: TokenScope.Full, apiKeyId: null };
const APP_TOKEN = {
  tokenScope: TokenScope.Full,
  apiKeyId: 7,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client-abc' },
};

type Where = { AND: Array<{ OR?: Array<Record<string, unknown>> }> };

const whereFor = async (credential: typeof SESSION | typeof APP_TOKEN) => {
  await getInfiniteCruciblesHandler({
    input: { limit: 10 } as never,
    ctx: { user: { id: OWNER, isModerator: false }, features: {}, ...credential } as never,
  });
  return dbMock.dbRead.crucible.findMany.mock.calls.at(-1)![0].where as Where;
};

/** Whether the query lets OWNER's rows past the gates whatever they are. */
const exemptsOwnRows = (where: Where) =>
  where.AND.some((clause) => clause.OR?.some((branch) => branch.userId === OWNER) ?? false);

beforeEach(() => {
  dbMock.dbRead.crucible.findMany.mockResolvedValue([] as never);
});

describe('crucible.getInfinite for a creator', () => {
  it('lists their own crucibles past the gates on a session', async () => {
    expect(exemptsOwnRows(await whereFor(SESSION))).toBe(true);
  });

  it('holds their own crucibles to the gates on an app token', async () => {
    expect(exemptsOwnRows(await whereFor(APP_TOKEN))).toBe(false);
  });
});
