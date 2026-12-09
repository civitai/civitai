import { describe, expect, it } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { createCallerFactory } from '~/server/trpc';
import { featurePagesRouter } from '~/server/routers/feature-pages.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// featurePages.comments needs BOTH flags: one `isFlagProtected` with two flags would pass on either.
const caller = (
  features: { featurePages: boolean; featurePagesLiveRead: boolean },
  user: { id: number; isModerator: boolean } | null = { id: 5, isModerator: false }
) =>
  createCallerFactory(featurePagesRouter)({
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    user: user ?? undefined,
    features: { trpcFlagGuardPerRequest: true, ...features },
    track: new Proxy({}, { get: () => async () => undefined }),
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: undefined,
  } as never);

const subject = 'urn:data.civitai.com:feature-pages/features/dark-mode';

describe('featurePages.comments', () => {
  it.each([
    { featurePages: true, featurePagesLiveRead: false },
    { featurePages: false, featurePagesLiveRead: true },
  ])('is FORBIDDEN unless both flags are on (%o)', async (features) => {
    await expect(caller(features).comments.count({ subject })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller(features).comments.list({ subject })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('with both on and the relay unset, answers SERVICE_UNAVAILABLE without its detail', async () => {
    envMock.set({ FEATURE_PAGES_CONN_URL: undefined, FEATURE_PAGES_CONN_KEYS: undefined });
    const both = caller({ featurePages: true, featurePagesLiveRead: true });
    await expect(both.comments.count({ subject })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Comments are unavailable',
    });
    await expect(both.comments.list({ subject })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Comments are unavailable',
    });
  });

  it('reaches the read signed out (the relay unset answers SERVICE_UNAVAILABLE, not UNAUTHORIZED)', async () => {
    envMock.set({ FEATURE_PAGES_CONN_URL: undefined, FEATURE_PAGES_CONN_KEYS: undefined });
    const out = caller({ featurePages: true, featurePagesLiveRead: true }, null);
    await expect(out.comments.count({ subject })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await expect(out.comments.list({ subject })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it.each([
    { subject, limit: 0 },
    { subject, limit: 51 },
    { subject: 'urn:data.civitai.com:feature-pages/features/Not_A_Slug' },
    { subject: 'urn:data.civitai.com:models/1' },
  ])('refuses list input %o as BAD_REQUEST', async (input) => {
    const both = caller({ featurePages: true, featurePagesLiveRead: true });
    await expect(both.comments.list(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
