import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/**
 * `blocks.getActionsRepositoryLink` / `confirmActionsRepositoryLink` / `unlinkActionsRepository`
 * through the REAL blocks router: a browser session only. The link decides where a personal API
 * key may submit the app from, so no key or token may read or change it, the `civitai login` token
 * included. The owner checks behind it are pinned in `actions-repository-link.service.test.ts`.
 */

// Flipt is a process boundary: the App Blocks flag reads on for every evaluation here.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => true),
}));

import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const APP_BLOCK_ID = 'ab_router_link_31';
const OWNER = { id: 7123, isModerator: false, tier: 'free', username: 'owner' };

function ctx(credential: Record<string, unknown>) {
  return {
    acceptableOrigin: true,
    user: OWNER,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { appBlocks: true } as never,
    track: undefined,
    ...credential,
  };
}

const SESSION = {};
const PERSONAL_FULL_KEY = {
  apiKeyId: 9101,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9101 },
  tokenScope: TokenScope.Full,
};
const CIVITAI_LOGIN_TOKEN = {
  apiKeyId: 9102,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};

beforeEach(() => {
  dbMock.dbRead.appBlock.findUnique.mockReset();
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({
    id: APP_BLOCK_ID,
    app: { userId: OWNER.id },
  });
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockResolvedValue([]);
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  redisMock.redis.hGetAll.mockReset();
  redisMock.redis.hGetAll.mockResolvedValue({
    '640022117': JSON.stringify({
      repositoryId: '640022117',
      repositoryOwnerId: '7700112',
      repository: 'owner-co/router-app',
      ownerLogin: 'owner-co',
      workflowRef: 'owner-co/router-app/.github/workflows/release.yml@refs/tags/v1.0.0',
      ref: 'refs/tags/v1.0.0',
      sha: '1f2e3d4c5b6a79881726354433221100ffeeddcc',
      runId: '5550001',
      proposedByUserId: OWNER.id,
      proposedAt: new Date(Date.now() - 3600_000).toISOString(),
    }),
  } as never);
});

describe('the GitHub Actions repository link procedures: browser session only', () => {
  it('a session reads the state and links the proposal (positive control)', async () => {
    const caller = blocksRouter.createCaller(ctx(SESSION) as never);
    await expect(
      caller.getActionsRepositoryLink({ appBlockId: APP_BLOCK_ID })
    ).resolves.toMatchObject({
      available: true,
      linked: null,
      proposals: [{ repositoryId: '640022117', proposedByOwner: true }],
    });
    await expect(
      caller.confirmActionsRepositoryLink({ appBlockId: APP_BLOCK_ID, repositoryId: '640022117' })
    ).resolves.toMatchObject({ repositoryId: '640022117' });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a Full personal API key', PERSONAL_FULL_KEY],
    ['the civitai login token', CIVITAI_LOGIN_TOKEN],
  ])('%s is refused on all three, and nothing is read or written', async (_, credential) => {
    const caller = blocksRouter.createCaller(ctx(credential) as never);
    await expect(
      caller.getActionsRepositoryLink({ appBlockId: APP_BLOCK_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.confirmActionsRepositoryLink({ appBlockId: APP_BLOCK_ID, repositoryId: '640022117' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.unlinkActionsRepository({ appBlockId: APP_BLOCK_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(dbMock.dbRead.appBlock.findUnique).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});
