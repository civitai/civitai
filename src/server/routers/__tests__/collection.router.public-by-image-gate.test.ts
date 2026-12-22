import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The image page's "In collections" list is behind the sidebar flag. Flag off, the refusal comes
// before any read: the service's first database act is the candidate query on a cache miss.

const { collectionRouter } = await import('~/server/routers/collection.router');
const { createCallerFactory } = await import('~/server/trpc');
const createCaller = createCallerFactory(collectionRouter);

function ctx(flag: boolean) {
  return {
    user: undefined,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    // The guard reads the request's own flags.
    features: { trpcFlagGuardPerRequest: true, imageDetailSidebarV2: flag },
    track: { action: async () => undefined },
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: undefined,
  } as never;
}

const publicByImage = (flag: boolean) => createCaller(ctx(flag)).getPublicByImage({ imageId: 7 });

beforeEach(() => {
  installFakeCacheRedis();
  dbMock.dbRead.$queryRaw.mockReset().mockResolvedValue([] as never);
});

describe('collection.getPublicByImage gate', () => {
  it('refuses while the sidebar flag is off, before any read', async () => {
    await expect(publicByImage(false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
  });

  it('reads the candidates with the flag on (control)', async () => {
    await expect(publicByImage(true)).resolves.toEqual([]);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalled();
  });
});
