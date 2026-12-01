import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';

vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));

const getReviewImageIds = vi.hoisted(() => vi.fn());
vi.mock('~/server/services/resourceReview.service', () => ({ getReviewImageIds }));

// image.getInfinite's by-id read: the Go feed service, through the forwarder (Node's implementation is
// deleted). Its own behaviour is the Go service's; here only what this handler asks it for.
const getInfiniteImagesFromFeedGo = vi.hoisted(() => vi.fn());
vi.mock('~/server/controllers/image.controller', () => ({ getInfiniteImagesFromFeedGo }));

const { getResourceReviewImagesHandler } = await import(
  '~/server/controllers/resourceReview.controller'
);
const { NsfwLevel } = await import('~/server/common/enums');
const { allBrowsingLevelsFlag, sfwBrowsingLevelsFlag } = await import(
  '~/shared/constants/browsingLevel.constants'
);

const REQ = { headers: { host: 'civitai.example', cookie: 'a=b' }, query: { input: '{}' } };
const ctxFor = (user?: { id: number; showNsfw: boolean; browsingLevel: number }) =>
  ({ user, features: { canViewNsfw: true }, req: REQ } as unknown as Context);
const input = { reviewId: 7, limit: 4, browsingLevel: allBrowsingLevelsFlag };

beforeEach(() => {
  getReviewImageIds.mockReset();
  getInfiniteImagesFromFeedGo.mockReset();
});

describe('getResourceReviewImagesHandler', () => {
  it('hydrates the selected ids through the image feed and returns them in the selected order', async () => {
    getReviewImageIds.mockResolvedValue([3, 1, 2]);
    getInfiniteImagesFromFeedGo.mockResolvedValue({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] });

    const result = await getResourceReviewImagesHandler({
      input: { ...input, excludedTagIds: [5], disableMinor: true },
      ctx: ctxFor({ id: 9, showNsfw: true, browsingLevel: sfwBrowsingLevelsFlag }),
    });

    expect(result.items.map((i) => i.id)).toEqual([3, 1, 2]);
    expect(getInfiniteImagesFromFeedGo.mock.calls[0][0]).toEqual({
      ids: [3, 1, 2],
      limit: 3,
      browsingLevel: sfwBrowsingLevelsFlag,
      period: 'AllTime',
      excludedTagIds: [5],
      disablePoi: undefined,
      disableMinor: true,
    });
    // Asked as this request's viewer: its own headers and query, as received.
    expect(getInfiniteImagesFromFeedGo.mock.calls[0][1]).toEqual({
      headers: REQ.headers,
      query: REQ.query,
    });
  });

  it('never asks above the viewer’s own level, whatever the client sent', async () => {
    getReviewImageIds.mockResolvedValue([1]);
    getInfiniteImagesFromFeedGo.mockResolvedValue({ items: [{ id: 1 }] });
    const viewer = { id: 9, showNsfw: true, browsingLevel: NsfwLevel.PG };

    await getResourceReviewImagesHandler({ input, ctx: ctxFor(viewer) });
    await getResourceReviewImagesHandler({ input, ctx: ctxFor() });

    for (const [call] of getReviewImageIds.mock.calls)
      expect(call.browsingLevel).toBe(NsfwLevel.PG);
    for (const [call] of getInfiniteImagesFromFeedGo.mock.calls)
      expect(call.browsingLevel).toBe(NsfwLevel.PG);
  });

  it('passes the signed-in viewer to the service for its visibility checks, and nothing for anonymous', async () => {
    getReviewImageIds.mockResolvedValue([]);
    const viewer = { id: 9, showNsfw: true, browsingLevel: NsfwLevel.PG };

    await getResourceReviewImagesHandler({ input, ctx: ctxFor(viewer) });
    await getResourceReviewImagesHandler({ input, ctx: ctxFor() });

    expect(getReviewImageIds.mock.calls[0][0].userId).toBe(9);
    expect(getReviewImageIds.mock.calls[1][0].userId).toBeUndefined();
  });

  it('returns nothing without reading when the requested level is outside the viewer’s own', async () => {
    const viewer = { id: 9, showNsfw: true, browsingLevel: NsfwLevel.PG };

    const result = await getResourceReviewImagesHandler({
      input: { ...input, browsingLevel: NsfwLevel.X },
      ctx: ctxFor(viewer),
    });

    expect(result).toEqual({ items: [] });
    expect(getReviewImageIds).not.toHaveBeenCalled();
    expect(getInfiniteImagesFromFeedGo).not.toHaveBeenCalled();
  });

  it('skips the image read when no image qualifies', async () => {
    getReviewImageIds.mockResolvedValue([]);
    expect(await getResourceReviewImagesHandler({ input, ctx: ctxFor() })).toEqual({ items: [] });
    expect(getInfiniteImagesFromFeedGo).not.toHaveBeenCalled();
  });
});
