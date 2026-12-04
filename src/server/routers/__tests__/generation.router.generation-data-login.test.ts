import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MiddlewareTrpc from '~/server/middleware.trpc';

/**
 * `generationDataRequiresLogin` on `generation.getGenerationData`: with the flag on, an image's or
 * video's generation data is refused to a signed-out caller before the service runs. Model versions
 * stay public, and with the flag off nothing changes.
 */

const { mockGetGenerationData } = vi.hoisted(() => ({ mockGetGenerationData: vi.fn() }));

// Cuts to keep Prisma, Redis and the orchestrator off the load path.
vi.mock('~/server/services/generation/generation.service', () => ({
  checkResourcesCoverage: vi.fn(),
  getGenerationData: mockGetGenerationData,
  getGenerationStatus: vi.fn(),
  getGateRules: vi.fn(),
  getGeneratorMessages: vi.fn(),
  getGenerationConfig: vi.fn(),
  getResourceData: vi.fn(),
  resolveImageMeta: vi.fn(),
  saveGateRule: vi.fn(),
  deleteGateRule: vi.fn(),
  saveGeneratorMessage: vi.fn(),
  deleteGeneratorMessage: vi.fn(),
  setGenerationStatus: vi.fn(),
  setSelfHostedGenerationStatus: vi.fn(),
  toggleGenerationDisabled: vi.fn(),
  setEvictable: vi.fn(),
  setAdditionalResourceFeeWaived: vi.fn(),
}));
vi.mock('~/server/services/wildcard-pack.service', () => ({
  resolveWildcardPackForUser: vi.fn(),
}));
vi.mock('~/server/services/resource-file.service', () => ({
  resolveResourceFileForUser: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/comfy/comfy.utils', () => ({
  getWorkflowDefinitions: vi.fn(),
  setWorkflowDefinition: vi.fn(),
}));
vi.mock('~/server/middleware.trpc', async (importOriginal) => {
  const { middleware } = await import('~/server/trpc');
  const passthrough = () => middleware(async ({ next }) => next());
  return {
    ...(await importOriginal<typeof MiddlewareTrpc>()),
    rateLimit: passthrough,
    edgeCacheIt: passthrough,
    purgeOnSuccess: passthrough,
  };
});

import { generationRouter } from '../generation.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const signedIn = { id: 5, showNsfw: false, browsingLevel: 1 };

function callerFor(user: typeof signedIn | undefined, flagOn: boolean) {
  return generationRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: { host: 'example.test' } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: flagOn ? { generationDataRequiresLogin: true } : {},
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

const SERVED = { type: 'image', resources: [], params: { prompt: 'a lighthouse at dusk' } };

beforeEach(() => {
  mockGetGenerationData.mockReset().mockResolvedValue(SERVED);
});

describe('generation.getGenerationData with generationDataRequiresLogin', () => {
  it.each(['image', 'video'] as const)(
    'ON, signed out, %s: UNAUTHORIZED and the service never runs',
    async (type) => {
      await expect(
        callerFor(undefined, true).getGenerationData({ type, id: 3 })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockGetGenerationData).not.toHaveBeenCalled();
    }
  );

  it.each(['image', 'video'] as const)('OFF, signed out, %s: served', async (type) => {
    await expect(callerFor(undefined, false).getGenerationData({ type, id: 3 })).resolves.toEqual(
      SERVED
    );
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('signed in, image, flag %s: served', async (flagOn) => {
    await expect(
      callerFor(signedIn, flagOn).getGenerationData({ type: 'image', id: 3 })
    ).resolves.toEqual(SERVED);
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('signed out, model version, flag %s: served', async (flagOn) => {
    const version = { type: 'modelVersion', resources: [], params: {} };
    mockGetGenerationData.mockResolvedValueOnce(version);
    await expect(
      callerFor(undefined, flagOn).getGenerationData({ type: 'modelVersion', id: 9 })
    ).resolves.toEqual(version);
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });
});
