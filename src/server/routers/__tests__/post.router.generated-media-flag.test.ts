import { describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import { OnboardingComplete } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

import { postRouter } from '../post.router';

// The real router over the mocked database: generatorPostServerCopy is the kill switch for both
// server-copy procedures, and a call with it off must not reach the service.

const USER_ID = 7;
const input = { postId: 11, workflowId: 'wf-1', blobId: 'b' };

function callerWith(generatorPostServerCopy: boolean) {
  return postRouter.createCaller({
    user: {
      id: USER_ID,
      isModerator: false,
      tier: 'free',
      username: 'poster',
      onboarding: OnboardingComplete,
      emailVerified: new Date('2026-01-01T00:00:00Z'),
    },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: { host: 'civitai.com' } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { trpcFlagGuardPerRequest: true, generatorPostServerCopy, isGreen: true },
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

describe('post server-copy procedures behind generatorPostServerCopy', () => {
  it('refuses addGeneratedMedia with the flag off, before the service runs', async () => {
    await expect(callerWith(false).addGeneratedMedia(input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(dbMock.dbWrite.post.findFirst).not.toHaveBeenCalled();
  });

  it('refuses generatedMediaStatus with the flag off', async () => {
    await expect(callerWith(false).generatedMediaStatus(input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('reaches the service with the flag on', async () => {
    dbMock.dbWrite.post.findFirst.mockResolvedValue(null as never);
    await expect(callerWith(true).addGeneratedMedia(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(dbMock.dbWrite.post.findFirst).toHaveBeenCalled();
  });
});
