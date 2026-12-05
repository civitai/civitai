import { describe, expect, it } from 'vitest';
import { appFeedbackRouter } from '../app-feedback.router';
import { appPlatformUpdatesRouter } from '../app-platform-updates.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const ctx = (impersonatedBy: number | null) =>
  ({
    acceptableOrigin: true,
    user: { id: 100, isModerator: false, onboarding: 0x1f },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {},
    track: undefined,
  } as never);

const FEEDBACK = "App feedback can't be changed while impersonating";
const RESOLVE = "Platform updates can't be resolved while impersonating";

// The refusal runs ahead of input validation, so an empty input reaches it.
type Call = (impersonatedBy: number | null) => Promise<unknown>;
const CASES: { name: string; message: string; call: Call }[] = [
  {
    name: 'appFeedback.setOwnerStatus',
    message: FEEDBACK,
    call: (i) => appFeedbackRouter.createCaller(ctx(i)).setOwnerStatus({} as never),
  },
  {
    name: 'appFeedback.flagAbusive',
    message: FEEDBACK,
    call: (i) => appFeedbackRouter.createCaller(ctx(i)).flagAbusive({} as never),
  },
  {
    name: 'appPlatformUpdates.resolve',
    message: RESOLVE,
    call: (i) => appPlatformUpdatesRouter.createCaller(ctx(i)).resolve({} as never),
  },
];

describe.each(CASES)('$name under impersonation', ({ message, call }) => {
  it('is refused with its message', async () => {
    await expect(call(5)).rejects.toMatchObject({ code: 'FORBIDDEN', message });
  });

  it('control: the user’s own session is not refused for impersonation', async () => {
    const error = await call(null).catch((e: unknown) => e);
    expect((error as { message?: string } | undefined)?.message).not.toBe(message);
  });
});
