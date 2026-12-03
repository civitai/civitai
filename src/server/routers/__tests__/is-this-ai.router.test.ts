import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { isThisAiRouter } from '~/server/routers/is-this-ai.router';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

const flipt = vi.hoisted(() => ({
  isFliptSync: vi.fn<(key?: string) => boolean | null>(() => null),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
  isFliptSync: flipt.isFliptSync,
  getFliptClientSync: vi.fn(() => null),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));

const USER = { id: 990000201, username: 'Fox', isModerator: false, muted: false, onboarding: 0x1f };
const UPLOAD = 'https://orchestration.civitai.com/v2/consumer/blobs/0123456789abcdef.jpg';
const caller = (flag: boolean, credential: object = {}) =>
  isThisAiRouter.createCaller({
    acceptableOrigin: true,
    user: USER,
    tokenScope: TokenScope.Full,
    ...credential,
    req: { headers: {} },
    // Per request, as production evaluates it, so the flag here is the one the guard reads.
    features: { trpcFlagGuardPerRequest: true, isThisAiWatermark: flag },
    track: {},
  } as never);

beforeEach(() => {
  flipt.isFliptSync.mockReset().mockImplementation(() => null);
  redisMock.redis.packed.get.mockResolvedValue(null);
  redisMock.redis.packed.set.mockResolvedValue(undefined as never);
});

describe('isThisAi router', () => {
  it('starts a check only with the flag on', async () => {
    await expect(caller(false).checkWatermark({ uploadUrl: UPLOAD })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller(true).checkWatermark({ uploadUrl: UPLOAD })).resolves.toEqual({
      checkId: expect.any(String),
    });
  });

  it('refuses even a full-access API key with the flag on, so files cannot be checked by script', async () => {
    // Full scope, so only blockApiKeys stands between this key and the check.
    await expect(
      caller(true, { apiKeyId: 990000301, tokenScope: TokenScope.Full }).checkWatermark({
        uploadUrl: UPLOAD,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('the isThisAiWatermark flag', () => {
  it('is off for a moderator until Flipt turns it on', async () => {
    const mod = { id: 990000202, isModerator: true, tier: 'free' } as SessionUser;
    expect((await getFeatureFlagsAsync({ user: mod })).isThisAiWatermark).toBeFalsy();
  });

  it('follows its own Flipt key', async () => {
    // Key-aware, so a typo in `fliptKey` leaves the flag off and turns this red.
    flipt.isFliptSync.mockImplementation((key?: string) => key === 'is-this-ai-watermark' || null);
    const mod = { id: 990000203, isModerator: true, tier: 'free' } as SessionUser;
    expect((await getFeatureFlagsAsync({ user: mod })).isThisAiWatermark).toBe(true);
  });
});
