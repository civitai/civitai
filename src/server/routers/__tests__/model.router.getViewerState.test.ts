import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The reads behind the two procedures, at the query package (no own-module mocks): the viewer's
// reviews and the model's version ids (hot-reads-5), the viewer's version engagements (hot-reads-6).
vi.mock('@civitai/db-queries/hot-reads-5', async (importOriginal) => {
  const actual = await importOriginal<typeof HotReads5>();
  return {
    ...actual,
    listUserResourceReviews: vi.fn(),
    listModelVersionIds: vi.fn(),
  };
});
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => {
  const actual = await importOriginal<typeof HotReads6>();
  return { ...actual, listModelVersionEngagements: vi.fn() };
});
// The viewer's downloads (`userDownloadsCache`'s lookup) come from ClickHouse.
const clickhouse = vi.hoisted(() => ({ $query: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse }));

import * as reads5 from '@civitai/db-queries/hot-reads-5';
import * as reads6 from '@civitai/db-queries/hot-reads-6';
import { modelRouter } from '~/server/routers/model.router';
import { resourceReviewRouter } from '~/server/routers/resourceReview.router';
import { userRouter } from '~/server/routers/user.router';

/**
 * `model.getViewerState({ modelId })` answers, in one call, exactly what the model page's two
 * viewer reads answer for the same viewer and model — `resourceReview.getUserResourceReview({ modelId })`
 * and `user.getEngagedModelVersions({ id: modelId })` — because the client seeds those two queries'
 * caches from it. Through the real routers, with the database and ClickHouse answers faked.
 */

const VIEWER = { id: 5, isModerator: false };
const MODEL_ID = 4201;
const REVIEWS = [
  {
    id: 7701,
    modelId: MODEL_ID,
    modelVersionId: 9301,
    recommended: true,
    details: '<p>lovely</p>',
    createdAt: new Date('2026-01-02T00:00:00Z'),
    exclude: false,
  },
];

function ctxFor(user: typeof VIEWER | undefined, tokenScope: bigint = TokenScope.Full) {
  return {
    user,
    acceptableOrigin: true,
    tokenScope,
    apiKeyId: null,
    req: { headers: { host: 'example.test' }, query: {} },
    res: { setHeader: () => undefined, removeHeader: () => undefined },
    cache: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0, canCache: true, skip: false },
    features: {},
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never;
}

beforeEach(() => {
  vi.mocked(reads5.listUserResourceReviews)
    .mockReset()
    .mockResolvedValue(REVIEWS as never);
  vi.mocked(reads5.listModelVersionIds)
    .mockReset()
    .mockResolvedValue([{ id: 9301 }, { id: 9302 }, { id: 9303 }]);
  vi.mocked(reads6.listModelVersionEngagements)
    .mockReset()
    .mockResolvedValue([
      { type: 'Notify', modelVersionId: 9302 },
      { type: 'Notify', modelVersionId: 9303 },
    ] as never);
  clickhouse.$query.mockReset().mockResolvedValue([
    { userId: VIEWER.id, modelVersionId: 9301, fileId: 1, lastDownloaded: '2026-01-03 00:00:00' },
    // Another model's version: not one of this model's, so neither answer lists it.
    { userId: VIEWER.id, modelVersionId: 5555, fileId: 2, lastDownloaded: '2026-01-03 00:00:00' },
  ]);
  // The viewer's settings row (no `hideDownloadsSince`).
  dbMock.dbWrite.$queryRaw.mockResolvedValue([
    { id: VIEWER.id, settings: {}, showNsfw: false, blurNsfw: true, autoplayGifs: true },
  ]);
});

describe('model.getViewerState', () => {
  it("answers exactly the two reads' answers for the same viewer and model", async () => {
    const state = await modelRouter.createCaller(ctxFor(VIEWER)).getViewerState({
      modelId: MODEL_ID,
    });
    const reviews = await resourceReviewRouter
      .createCaller(ctxFor(VIEWER))
      .getUserResourceReview({ modelId: MODEL_ID });
    const engaged = await userRouter
      .createCaller(ctxFor(VIEWER))
      .getEngagedModelVersions({ id: MODEL_ID });

    expect(state).toEqual({
      resourceReviews: { status: 'ok', data: reviews },
      engagedModelVersions: { status: 'ok', data: engaged },
    });
    // Pinned, so the equality above is not two empty answers agreeing.
    expect(engaged).toEqual({ Notify: [9302, 9303], Downloaded: [9301] });
    expect(reviews).toEqual([
      expect.objectContaining({ id: 7701, modelVersionId: 9301, recommended: true }),
    ]);
    expect(reviews?.[0]).toHaveProperty('maskedDetails');
    // Both reads ran for this viewer and model.
    expect(vi.mocked(reads5.listUserResourceReviews).mock.calls[0][1]).toEqual({
      modelId: MODEL_ID,
      modelVersionId: undefined,
      userId: VIEWER.id,
    });
    expect(vi.mocked(reads5.listModelVersionIds).mock.calls[0][1]).toBe(MODEL_ID);
  });

  it('one read failing does not fail the other: the failed half carries its error code', async () => {
    vi.mocked(reads6.listModelVersionEngagements).mockRejectedValue(new Error('engagements down'));
    const reviews = await resourceReviewRouter
      .createCaller(ctxFor(VIEWER))
      .getUserResourceReview({ modelId: MODEL_ID });

    const state = await modelRouter.createCaller(ctxFor(VIEWER)).getViewerState({
      modelId: MODEL_ID,
    });

    expect(state).toEqual({
      resourceReviews: { status: 'ok', data: reviews },
      engagedModelVersions: { status: 'error', code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(reviews).toHaveLength(1);
    // The same failure, through its own procedure.
    await expect(
      userRouter.createCaller(ctxFor(VIEWER)).getEngagedModelVersions({ id: MODEL_ID })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('refuses a signed-out caller', async () => {
    await expect(
      modelRouter.createCaller(ctxFor(undefined)).getViewerState({ modelId: MODEL_ID })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(reads5.listUserResourceReviews).not.toHaveBeenCalled();
  });

  it('needs both scopes the two reads need: a token with only one is refused', async () => {
    for (const scope of [TokenScope.UserRead, TokenScope.MediaRead]) {
      await expect(
        modelRouter.createCaller(ctxFor(VIEWER, scope)).getViewerState({ modelId: MODEL_ID })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(reads5.listUserResourceReviews).not.toHaveBeenCalled();
    await expect(
      modelRouter
        .createCaller(ctxFor(VIEWER, TokenScope.UserRead | TokenScope.MediaRead))
        .getViewerState({ modelId: MODEL_ID })
    ).resolves.toHaveProperty('engagedModelVersions');
  });
});
