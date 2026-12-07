import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FeatureFlags from '~/server/services/feature-flags.service';
import type * as Model3DService from '~/server/services/model3d.service';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The procedure hands the service the viewer's own capped level: a router that dropped it would
// leave every viewer at the service's PG default, and one that passed the input through would
// let a request ask past its cap.

const { related, unpublish, byWorkflow, files, byPost } = vi.hoisted(() => ({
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
