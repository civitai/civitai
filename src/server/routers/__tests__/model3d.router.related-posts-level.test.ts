import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FeatureFlags from '~/server/services/feature-flags.service';
import type * as Model3DService from '~/server/services/model3d.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The procedure hands the service the viewer's own capped level: a router that dropped it would
// leave every viewer at the service's PG default, and one that passed the input through would
// let a request ask past its cap.

const { related, unpublish, byWorkflow, files, byPost, summary, gallery } = vi.hoisted(() => ({
  summary: vi.fn(async (..._: unknown[]) => ({})),
  gallery: vi.fn(async (..._: unknown[]) => null),
  related: vi.fn(async (..._: unknown[]) => ({ items: [], nextCursor: undefined })),
  unpublish: vi.fn(async (..._: unknown[]) => ({})),
  byWorkflow: vi.fn(async (..._: unknown[]) => null),
  files: vi.fn(async (..._: unknown[]) => []),
  byPost: vi.fn(async (..._: unknown[]) => null),
}));
vi.mock('~/server/services/model3d.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Model3DService>()),
  getModel3DRelatedPosts: related,
  unpublishModel3D: unpublish,
  getModel3DByWorkflowId: byWorkflow,
  getModel3DFiles: files,
  getModel3DByPostId: byPost,
  getModel3DReviewSummary: summary,
  getModel3DGallerySettings: gallery,
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  getFeatureFlags: () => ({ model3dFeed: true }),
}));

const { model3dRouter } = await import('../model3d.router');

const SESSION = { tokenScope: TokenScope.Full, apiKeyId: null };
const APP_TOKEN = {
  tokenScope: TokenScope.Full,
  apiKeyId: 7,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client-abc' },
};

const caller = (
  user: Record<string, unknown> | undefined,
  canViewNsfw: boolean,
  credential: typeof SESSION | typeof APP_TOKEN = SESSION
) =>
  model3dRouter.createCaller({
    user,
    acceptableOrigin: true,
    ...credential,
    req: { headers: { host: 'example.test' } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { model3dFeed: true, canViewNsfw, isGreen: !canViewNsfw },
    track: {},
  } as never);

const levelPassed = async (
  user: Record<string, unknown> | undefined,
  canViewNsfw: boolean,
  browsingLevel?: number
) => {
  await caller(user, canViewNsfw).getRelatedPosts({ model3dId: 1, browsingLevel });
  return (related.mock.calls[0][0] as { browsingLevel: number }).browsingLevel;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('model3d.getRelatedPosts', () => {
  it('passes a signed-out viewer PG, whatever the request asks', async () => {
    expect(await levelPassed(undefined, true, NsfwLevel.XXX)).toBe(NsfwLevel.PG);
  });

  it('passes a signed-in mature viewer their saved level, or the one they ask for', async () => {
    const user = {
      id: 7,
      isModerator: false,
      showNsfw: true,
      browsingLevel: NsfwLevel.PG | NsfwLevel.R,
    };
    expect(await levelPassed(user, true)).toBe(NsfwLevel.PG | NsfwLevel.R);
    related.mockClear();
    expect(await levelPassed(user, true, NsfwLevel.XXX)).toBe(NsfwLevel.XXX);
  });
});

describe('model3d.reviews.getInfinite', () => {
  const reviewImageIds = async (user: Record<string, unknown> | undefined) => {
    dbMock.dbRead.model3D.findFirst.mockResolvedValue({ userId: 1, poi: false } as never);
    dbMock.dbRead.model3DReview.count.mockResolvedValue(1 as never);
    dbMock.dbRead.model3DReview.findMany.mockResolvedValue([
      {
        id: 1,
        post: {
          id: 1,
          images: [
            { id: 101, userId: 1, nsfwLevel: NsfwLevel.PG },
            { id: 102, userId: 1, nsfwLevel: NsfwLevel.R },
          ],
        },
      },
    ] as never);
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { id: 101, userId: 1 },
      { id: 102, userId: 1 },
    ] as never);
    const { items } = await caller(user, true, APP_TOKEN).reviews.getInfinite({
      model3dId: 1,
    } as never);
    return items[0].post?.images.map((image) => image.id);
  };

  it("holds review images to the viewer's capped level", async () => {
    expect(await reviewImageIds(undefined)).toEqual([101]);
    const mature = {
      id: 7,
      isModerator: false,
      showNsfw: true,
      onboarding: 0xffff,
      browsingLevel: NsfwLevel.PG | NsfwLevel.R,
    };
    expect(await reviewImageIds(mature)).toEqual([101, 102]);
  });
});

describe("model3d's owner view follows the credential", () => {
  const owner = { id: 7, isModerator: false, onboarding: 0xffff };
  const ownerViewOf = (call: unknown[]) => (call[0] as { asOwner: boolean }).asOwner;

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('getRelatedPosts on %s', async (_, credential, asOwner) => {
    await caller(owner, true, credential).getRelatedPosts({ model3dId: 1 });
    expect(ownerViewOf(related.mock.calls[0])).toBe(asOwner);
  });

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)("a write's returned row on %s", async (_, credential, asOwner) => {
    await caller(owner, true, credential).unpublish({ id: 1 });
    expect(ownerViewOf(unpublish.mock.calls[0])).toBe(asOwner);
  });
});

// civitai/civitai#11589.
describe("model3d.getRelatedPosts's moderator view follows the credential", () => {
  const mod = { id: 8, isModerator: true, onboarding: 0xffff };

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('on %s', async (_, credential, asModerator) => {
    await caller(mod, true, credential).getRelatedPosts({ model3dId: 1 });
    expect((related.mock.calls[0][0] as { asModerator: boolean }).asModerator).toBe(asModerator);
  });
});

describe("model3d's draft reads take the moderator view from the credential", () => {
  const mod = { id: 8, isModerator: true, onboarding: 0xffff };
  const flag = (fn: { mock: { calls: unknown[][] } }, key: string) =>
    (fn.mock.calls[0][0] as Record<string, boolean>)[key];

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('on %s', async (_, credential, moderator) => {
    const call = caller(mod, true, credential);
    await call.getByWorkflowId({ workflowId: 'wf-1' } as never);
    await call.getFiles({ id: 1 } as never);
    await call.getByPostId({ postId: 1 } as never);
    expect(flag(byWorkflow, 'asModerator')).toBe(moderator);
    expect(flag(files, 'asModerator')).toBe(moderator);
    expect(flag(byPost, 'isModerator')).toBe(moderator);
  });
});

describe("model3d's per-model reads take the viewer from the credential", () => {
  const owner = { id: 7, isModerator: false, onboarding: 0xffff };
  const mod = { id: 8, isModerator: true, onboarding: 0xffff };
  const args = (fn: { mock: { calls: unknown[][] } }) =>
    fn.mock.calls[0][0] as { user?: { id: number }; asOwner?: boolean; asModerator?: boolean };

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('reviews.getInfinite owner view on %s', async (_, credential, asOwner) => {
    dbMock.dbRead.model3D.findFirst.mockResolvedValue({ userId: owner.id, poi: false } as never);
    dbMock.dbRead.model3DReview.count.mockResolvedValue(1 as never);
    dbMock.dbRead.model3DReview.findMany.mockResolvedValue([
      { id: 1, post: { id: 1, images: [{ id: 101 }] } },
    ] as never);
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
    await caller(owner, true, credential).reviews.getInfinite({ model3dId: 1 } as never);
    // The image visibility read names the owner only when the credential carries the owner view.
    const sql = dbMock.dbRead.$queryRaw.mock.calls[0][1] as { values: unknown[] };
    expect(sql.values.includes(owner.id)).toBe(asOwner);
  });

  it.each([
    ['a session', SESSION, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('reviews summary and gallery settings on %s', async (_, credential, asModerator) => {
    const call = caller(mod, true, credential);
    await call.reviews.getSummary({ model3dId: 1 } as never);
    await call.getGallerySettings({ id: 1 } as never);
    for (const fn of [summary, gallery]) {
      expect(args(fn).user?.id).toBe(mod.id);
      expect(args(fn).asModerator).toBe(asModerator);
    }
  });
});

describe('model3dFeed flag off', () => {
  const flagOff = () =>
    model3dRouter.createCaller({
      user: undefined,
      acceptableOrigin: true,
      ...SESSION,
      req: { headers: { host: 'example.test' } },
      res: { setHeader: () => undefined },
      cache: { edgeTTL: 0 },
      features: { trpcFlagGuardPerRequest: true, model3dFeed: false },
      track: {},
    } as never);

  it('refuses the review summary as it refuses the review list', async () => {
    await expect(flagOff().reviews.getInfinite({ model3dId: 1 } as never)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(flagOff().reviews.getSummary({ model3dId: 1 } as never)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(summary).not.toHaveBeenCalled();
  });
});
