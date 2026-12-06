import { describe, expect, it, vi } from 'vitest';
import { appAccessRequestRouter } from '../app-access-request.router';
import { appFeedbackRouter } from '../app-feedback.router';
import { appListingsRouter } from '../app-listings.router';
import { appPlatformUpdatesRouter } from '../app-platform-updates.router';
import { appStorageRouter } from '../app-storage.router';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING as UNAVAILABLE } from '~/server/auth/refuse-while-impersonating';
import type * as FliptClient from '~/server/flipt/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// appStorage's base procedure checks the Apps flag before any refusal can run; open the flags.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => true,
}));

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
  // Writes other people see as the user's, the takedown lift (its log names the session user), the
  // user's stored app data, and an access request filed as the user.
  {
    name: 'appFeedback.create',
    message: UNAVAILABLE,
    call: (i) => appFeedbackRouter.createCaller(ctx(i)).create({} as never),
  },
  {
    name: 'appListings.reportListing',
    message: UNAVAILABLE,
    call: (i) => appListingsRouter.createCaller(ctx(i)).reportListing({} as never),
  },
  {
    name: 'appListings.upsertReview',
    message: UNAVAILABLE,
    call: (i) => appListingsRouter.createCaller(ctx(i)).upsertReview({} as never),
  },
  {
    name: 'appListings.liftSourceTakedown',
    message: UNAVAILABLE,
    call: (i) => appListingsRouter.createCaller(ctx(i)).liftSourceTakedown({} as never),
  },
  {
    name: 'appStorage.emptyMine',
    message: UNAVAILABLE,
    call: (i) => appStorageRouter.createCaller(ctx(i)).emptyMine({} as never),
  },
  {
    name: 'appAccessRequest.submit',
    message: UNAVAILABLE,
    call: (i) => appAccessRequestRouter.createCaller(ctx(i)).submit({} as never),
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
