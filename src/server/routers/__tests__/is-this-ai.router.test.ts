import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { encodeOwnedToken } from '~/server/orchestrator/orchestrator-token-identity';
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
    features: { trpcFlagGuardPerRequest: true, isThisAiWatermark: flag },
    track: {},
  } as never);

beforeEach(() => {
  flipt.isFliptSync.mockReset().mockImplementation(() => null);
  redisMock.redis.packed.get.mockResolvedValue(null);
  redisMock.redis.packed.set.mockResolvedValue(undefined as never);
  // The account standing and token lookup a status read makes before the service.
  dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);
  redisMock.sysRedis.hGet.mockResolvedValue(encodeOwnedToken(USER.id, 'token') as never);
});

describe('isThisAi router', () => {
  // Rollout: dark until Flipt turns the flag on (civitai/civitai#11440).
  it('starts a check only with the flag on', async () => {
    await expect(caller(false).checkWatermark({ uploadUrl: UPLOAD })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller(true).checkWatermark({ uploadUrl: UPLOAD })).resolves.toEqual({
      checkId: expect.any(String),
    });
  });

  it('reads a check only with the flag on', async () => {
    const checkId = '00000000-0000-4000-8000-000000000000';
    await expect(caller(false).watermarkStatus({ checkId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // Control: with the flag on the read reaches the service, which has no such check.
    await expect(caller(true).watermarkStatus({ checkId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  // Access: session only, so files cannot be checked by script (civitai/civitai#11440).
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
