import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { purchasableRewardRouter } from '../purchasable-reward.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `generationDataRequiresLogin` on the public rewards list (purchasableReward.getPaged): while it
 * is on, a signed-out viewer gets each reward's cover without its `meta` (prompt, settings). Off,
 * or signed in, unchanged.
 * Access policy: generationDataRequiresLogin (civitai/civitai#11617)
 */

const META = { prompt: 'a lighthouse at dusk', seed: 42 };
const VIEWER = { id: 7, isModerator: false };

const callerFor = (user: typeof VIEWER | undefined, flagOn: boolean) =>
  purchasableRewardRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: {
      trpcFlagGuardPerRequest: true,
      ...(flagOn ? { generationDataRequiresLogin: true } : {}),
    },
    req: undefined,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: {},
    ip: '127.0.0.1',
  } as never);

beforeEach(() => {
  dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([
    {
      id: 1,
      title: 'A reward',
      coverImage: { id: 10, url: 'cover-url', nsfwLevel: 1, meta: { ...META }, metadata: null },
    },
    { id: 2, title: 'No cover', coverImage: null },
  ] as never);
  dbMock.dbRead.purchasableReward.count.mockResolvedValue(2 as never);
  // strangerCoverPicker's servable-image read: the cover is servable to a stranger.
  dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 10 }] as never);
});

const coversOf = async (user: typeof VIEWER | undefined, flagOn: boolean) => {
  const { items } = await callerFor(user, flagOn).getPaged({ limit: 10, page: 1 } as never);
  return items.map(
    (item) => item.coverImage && { url: item.coverImage.url, meta: item.coverImage.meta }
  );
};

describe('purchasableReward.getPaged and generationDataRequiresLogin', () => {
  it('ON, signed out: the cover carries no meta', async () => {
    expect(await coversOf(undefined, true)).toEqual([{ url: 'cover-url', meta: null }, null]);
  });

  it.each([
    ['OFF, signed out', undefined, false],
    ['ON, signed in', VIEWER, true],
  ] as const)('%s: unchanged', async (_l, user, flagOn) => {
    expect(await coversOf(user, flagOn)).toEqual([{ url: 'cover-url', meta: META }, null]);
  });
});
