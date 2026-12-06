import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';

const { mockAcceptAppDeveloperTerms } = vi.hoisted(() => ({
  mockAcceptAppDeveloperTerms: vi.fn(async () => ({ ok: true })),
}));

vi.mock('~/server/services/blocks/app-developer-terms.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppDeveloperTermsService>()),
  acceptAppDeveloperTerms: mockAcceptAppDeveloperTerms,
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import { appListingsRouter } from '../app-listings.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { APP_DEVELOPER_TERMS_VERSION } from '~/shared/constants/app-developer-terms.constants';

type Caller = ReturnType<typeof appListingsRouter.createCaller>;

const caller = (impersonatedBy: number | null = null): Caller =>
  appListingsRouter.createCaller({
    acceptableOrigin: true,
    user: { id: 100, isModerator: false, onboarding: 0x1f },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { trpcFlagGuardPerRequest: true, appBlocksAuthor: true },
    track: undefined,
  } as never);

const LISTING = "App listings can't be changed while impersonating";
const TERMS = "The App Developer Terms can't be accepted while impersonating";
const REVIEW_MESSAGE = "App review messages can't be sent while impersonating";
const UNPUBLISH =
  "App listings can't be unpublished or republished while impersonating; use the moderator delist or relist action";
const VISIBILITY =
  "App listing visibility can't be changed while impersonating; use the moderator visibility action";

// The refusal runs ahead of input validation, so an empty input reaches it.
type Call = (c: Caller) => Promise<unknown>;
const anyCall =
  (name: string): Call =>
  (c) =>
    (c as unknown as Record<string, (input: unknown) => Promise<unknown>>)[name]({});

const REFUSED: { name: string; message: string; call?: Call }[] = [
  ...[
    'setIcon',
    'setCover',
    'setRedMedia',
    'addScreenshot',
    'reorderScreenshots',
    'updateScreenshotCaption',
    'removeScreenshot',
    'submitExternalListing',
    'withdrawExternalRequest',
    'updateListing',
    'updateRevisionDraft',
    'beginListingRevision',
    'submitListingRevision',
    'persistAssetImage',
    'ingestAssetFromUrl',
    'ingestAssetFromDataUri',
    'setSourcePublic',
    'withdrawMyCatalogSubListing',
    'startFork',
    'startWork',
  ].map((name) => ({ name, message: LISTING })),
  { name: 'postReviewMessage', message: REVIEW_MESSAGE },
  { name: 'acceptDeveloperTerms', message: TERMS },
  { name: 'unpublishOwnListing', message: UNPUBLISH },
  { name: 'republishOwnListing', message: UNPUBLISH },
  { name: 'setListingVisibility', message: VISIBILITY },
];

describe.each(REFUSED)('appListings.$name under impersonation', ({ name, message }) => {
  const call = anyCall(name);

  it('is refused with its message', async () => {
    await expect(call(caller(5))).rejects.toMatchObject({ code: 'FORBIDDEN', message });
  });

  it('control: the user’s own session is not refused for impersonation', async () => {
    const error = await call(caller()).catch((e: unknown) => e);
    expect((error as { message?: string } | undefined)?.message).not.toBe(message);
  });
});

describe('appListings.acceptDeveloperTerms', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records acceptance of the current version', async () => {
    await caller().acceptDeveloperTerms({ version: APP_DEVELOPER_TERMS_VERSION });
    expect(mockAcceptAppDeveloperTerms).toHaveBeenCalledWith({
      userId: 100,
      version: APP_DEVELOPER_TERMS_VERSION,
    });
  });

  it('refuses a stale version with CONFLICT and records nothing', async () => {
    await expect(
      caller().acceptDeveloperTerms({ version: `${APP_DEVELOPER_TERMS_VERSION}-stale` })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockAcceptAppDeveloperTerms).not.toHaveBeenCalled();
  });

  it('records no consent in the user’s name while impersonating', async () => {
    await expect(
      caller(5).acceptDeveloperTerms({ version: APP_DEVELOPER_TERMS_VERSION })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: TERMS });
    expect(mockAcceptAppDeveloperTerms).not.toHaveBeenCalled();
  });
});
