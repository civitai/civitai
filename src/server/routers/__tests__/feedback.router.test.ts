import { codeRulesOf } from '~/__tests__/usage-limit-rules';
import type { UsageLimitRef } from '~/shared/constants/usage-limits';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MiddlewareTrpc from '~/server/middleware.trpc';
import type * as FeedbackService from '~/server/services/feedback.service';
import type * as FeedbackHqService from '~/server/services/feedback-hq.service';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { FEEDBACK_RATE_LIMIT } from '~/shared/constants/feedback.constants';
import {
  GENERIC_FEEDBACK_APP_BLOCK_REFUSAL,
  GENERIC_FEEDBACK_APPS_PLATFORM_REFUSAL,
} from '~/server/schema/feedback.schema';

/**
 * `feedback.create` — the extended context must survive the ROUTER, and the
 * per-user quota must stay a quota on SUBMISSIONS.
 *
 * The quota point is the one worth stating plainly: a submission can now carry up
 * to four uploads, so "5 per hour" is only a real bound if attaching images buys no
 * extra submissions. Nothing about the payload may feed into the limiter — hence
 * the configuration assertion below rather than a behavioural one. `rateLimit` is a
 * hard no-op in test/dev/preview by design (`middleware.trpc.ts` returns early for
 * `isTest`), so a behavioural rate-limit test in this project would pass whether or
 * not the limiter were wired at all. What IS observable here is the argument the
 * router hands it, captured at import time.
 */

const {
  rateLimitCalls,
  createFeedbackMock,
  isFeedbackAreaEnabledMock,
  fileFeedbackToHqMock,
  captureMock,
} = vi.hoisted(() => ({
  captureMock: vi.fn(async () => null),
  fileFeedbackToHqMock: vi.fn(),
  // A plain array, not a spy: `vi.clearAllMocks()` in `beforeEach` would erase a
  // spy's record of a call that happened once, at module import.
  rateLimitCalls: [] as unknown[][],
  createFeedbackMock: vi.fn(),
  isFeedbackAreaEnabledMock: vi.fn(),
}));

vi.mock('~/server/middleware.trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof MiddlewareTrpc>();
  return {
    ...actual,
    rateLimit: (...args: Parameters<typeof actual.rateLimit>) => {
      rateLimitCalls.push(args);
      return actual.rateLimit(...args);
    },
  };
});

vi.mock('~/server/services/feedback.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeedbackService>()),
  createFeedback: createFeedbackMock,
  isFeedbackAreaEnabled: isFeedbackAreaEnabledMock,
}));

vi.mock('~/server/services/feedback-capture.service', () => ({
  captureFeedbackScreenshot: captureMock,
}));
vi.mock('~/server/services/feedback-hq.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeedbackHqService>()),
  fileFeedbackToHq: fileFeedbackToHqMock,
}));

const { feedbackRouter } = await import('~/server/routers/feedback.router');

const USER_ID = 42;

const caller = () =>
  feedbackRouter.createCaller({
    user: {
      id: USER_ID,
      isModerator: false,
      muted: false,
      onboarding: OnboardingSteps.Buzz,
      tier: 'gold',
    },
    req: { headers: { 'user-agent': 'TestAgent/1.0', host: 'civitai.red' } },
    domain: 'red',
    acceptableOrigin: true,
    // Without a full token scope the procedure throws FORBIDDEN for a SCOPE reason.
    // That matters: the "disabled area" test below also expects FORBIDDEN, so an
    // under-specified ctx would make it pass for entirely the wrong reason.
    tokenScope: TokenScope.Full,
    features: { assistant: true },
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  createFeedbackMock.mockResolvedValue({ id: 1 });
  isFeedbackAreaEnabledMock.mockResolvedValue(true);
  fileFeedbackToHqMock.mockResolvedValue(undefined);
});

/**
 * Synthetic v4 uuids — the shape `createFeedbackSchema` now REQUIRES of an image id,
 * and the shape both mint paths emit (`randomUUID()`, in the presign at
 * `src/pages/api/v1/image-upload/index.ts` and in the relay's own server-side mint in
 * `src/utils/s3-utils.ts`). Not keys copied out of production: this repo is public and
 * a real id is a live object key in our store.
 */
const UUID_1 = '11111111-2222-4333-8444-555555555555';
const UUID_2 = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';
const UUID_3 = '00000000-0000-4000-a000-000000000000';
const UUID_SHOT = '99999999-8888-4777-b666-555544443333';

const submission = {
  area: 'bitdex-image-feed' as const,
  message: 'the feed repeated itself',
  context: {
    path: '/images',
    images: [UUID_1, UUID_2, UUID_3],
    screenshotId: UUID_SHOT,
    sessionId: 'faro-abc',
  },
};

describe('feedback.create — extended context reaches the service', () => {
  it('forwards images, screenshotId and sessionId with the caller’s user id', async () => {
    await caller().create(submission);

    expect(createFeedbackMock).toHaveBeenCalledTimes(1);
    expect(createFeedbackMock.mock.calls[0][0]).toEqual({
      area: 'bitdex-image-feed',
      message: 'the feed repeated itself',
      userId: USER_ID,
      context: {
        path: '/images',
        images: [UUID_1, UUID_2, UUID_3],
        screenshotId: UUID_SHOT,
        sessionId: 'faro-abc',
      },
      server: expect.objectContaining({
        userAgent: 'TestAgent/1.0',
        tier: 'gold',
        site: 'red',
        host: 'civitai.red',
        flags: expect.objectContaining({ assistant: true }),
      }),
    });
  });

  // 🔴 All four are VALID uuids, deliberately. With placeholder ids this test went on
  // passing after image ids became uuid-shaped — but for the wrong reason, rejected on
  // SHAPE before the count was ever reached, which is a count guard that no longer
  // guards the count. Keeping them well-formed leaves the array length as the only
  // thing this case can fail on.
  it('rejects a four-image submission at the boundary, before the service is reached', async () => {
    await expect(
      caller().create({
        ...submission,
        context: { ...submission.context, images: [UUID_1, UUID_2, UUID_3, UUID_SHOT] },
      })
    ).rejects.toThrow();
    expect(createFeedbackMock).not.toHaveBeenCalled();
  });

  // The boundary's OTHER rejection, and the one that did not exist before: an id that
  // is not a uuid never reaches the service. Same assertion shape as the count case
  // above, so the two failure modes are visibly siblings.
  it('rejects an image id that is not a uuid, before the service is reached', async () => {
    await expect(
      caller().create({
        ...submission,
        context: { ...submission.context, images: ['https://attacker.example/x.png'] },
      })
    ).rejects.toThrow();
    expect(createFeedbackMock).not.toHaveBeenCalled();
  });

  it('still refuses a disabled area even when uploads are attached', async () => {
    isFeedbackAreaEnabledMock.mockResolvedValue(false);

    // Matched on the MESSAGE as well as the code: several unrelated middlewares in
    // this chain (token scope, mute, onboarding) also throw FORBIDDEN, and any of
    // them would satisfy a code-only assertion while saying nothing about the flag.
    await expect(caller().create(submission)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Feedback is not being collected here right now.',
    });
    expect(createFeedbackMock).not.toHaveBeenCalled();
  });

  it('accepts a submission with no sessionId (Faro absent)', async () => {
    await caller().create({
      area: 'bitdex-image-feed',
      message: 'no faro here',
      context: { path: '/images', images: [UUID_1] },
    });

    expect(createFeedbackMock).toHaveBeenCalledTimes(1);
    expect(createFeedbackMock.mock.calls[0][0].context).not.toHaveProperty('sessionId');
  });
});

/**
 * `app-block` is a declared area (moderators and the DB CHECK need the slug), but its rows must
 * carry a server-resolved listing and are read by the app's OWNER, so only the dedicated
 * app-feedback procedure may write them. The generic route refuses the slug DETERMINISTICALLY:
 * the flag mock below says ON, so the only thing that can stop the submission is the guard.
 *
 * Matched on the guard's OWN message, not just `BAD_REQUEST`: any input-validation failure (an
 * unknown slug, an over-long message) is also BAD_REQUEST, and would satisfy a code-only check
 * while saying nothing about this guard. The unknown-slug case below is that control.
 */
describe('feedback — the generic route refuses the app-block area', () => {
  const refusal = expect.objectContaining({
    code: 'BAD_REQUEST',
    message: expect.stringContaining(GENERIC_FEEDBACK_APP_BLOCK_REFUSAL),
  });

  it('create refuses app-block before the flag lookup and the service, with the flag ON', async () => {
    await expect(
      caller().create({ area: 'app-block', message: 'this app is broken' })
    ).rejects.toEqual(refusal);
    expect(isFeedbackAreaEnabledMock).not.toHaveBeenCalled();
    expect(createFeedbackMock).not.toHaveBeenCalled();
  });

  // The seam with `create`: a notice that says "enabled" for an area whose submit is refused is
  // the disagreement `feedback.router.flag-context.test.ts` exists to prevent.
  it('getArea refuses app-block too, so it can never report it enabled', async () => {
    await expect(caller().getArea({ area: 'app-block' })).rejects.toEqual(refusal);
    expect(isFeedbackAreaEnabledMock).not.toHaveBeenCalled();
  });

  // `apps-platform` rows are counted on a server-computed fingerprint, so the generic route must
  // not be able to write one without it. Same shape as the app-block cases: flag ON, own message.
  it('create and getArea refuse apps-platform before the flag lookup and the service', async () => {
    const platformRefusal = expect.objectContaining({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(GENERIC_FEEDBACK_APPS_PLATFORM_REFUSAL),
    });
    await expect(
      caller().create({ area: 'apps-platform', message: 'the cli is broken' })
    ).rejects.toEqual(platformRefusal);
    await expect(caller().getArea({ area: 'apps-platform' })).rejects.toEqual(platformRefusal);
    expect(isFeedbackAreaEnabledMock).not.toHaveBeenCalled();
    expect(createFeedbackMock).not.toHaveBeenCalled();
  });

  // Positive control: every OTHER declared area still goes through both procedures. The list is
  // hand-typed so a third dedicated-procedure area cannot silently join it.
  it.each(['bitdex-image-feed', 'apps-marketplace', 'site-bug-report'] as const)(
    'still accepts %s on create and getArea',
    async (area) => {
      await expect(caller().getArea({ area })).resolves.toEqual({ enabled: true });
      await caller().create({ area, message: 'something looked wrong' });
      expect(createFeedbackMock).toHaveBeenCalledTimes(1);
      expect(createFeedbackMock.mock.calls[0][0].area).toBe(area);
    }
  );

  // Control for the matcher: an undeclared slug is ALSO a BAD_REQUEST, but not this guard's.
  it('an undeclared slug fails for a different reason (not the app-block message)', async () => {
    const err = await caller()
      .create({ area: 'models-feed' as never, message: 'x' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BAD_REQUEST' });
    expect((err as Error).message).not.toContain(GENERIC_FEEDBACK_APP_BLOCK_REFUSAL);
  });
});

describe('feedback.create — the submission quota is not widened by uploads', () => {
  it('wires exactly those numbers into the router’s rate limiter', () => {
    expect(rateLimitCalls).toHaveLength(1);
    const [ref] = rateLimitCalls[0] as [UsageLimitRef];
    expect(codeRulesOf(ref)).toMatchObject([{ limit: 5, period: 3600 }]);
  });

  it('takes no condition and no shared key — nothing about the payload can widen it', () => {
    // `rateLimit(limits, condition?, options?)`: a `condition` returning false SKIPS
    // the limiter entirely. Passing neither is what makes the quota unconditional,
    // so a future `condition` that exempted, say, image-free submissions would fail
    // here rather than silently uncapping the surface.
    const [, condition, options] = rateLimitCalls[0];
    expect(condition).toBeUndefined();
    expect(options).toBeUndefined();
  });

  it('caps the feedback surface at 20 uploads per hour on the successful path', () => {
    // 5 submissions x (3 attachments + 1 screenshot). Stated as a derivation so a
    // change to either constant makes the resulting budget visible in the diff.
    const perSubmission = 3 + 1;
    expect(FEEDBACK_RATE_LIMIT.max * perSubmission).toBe(20);
  });
});

describe('feedback.create — filing to HQ', () => {
  it('answers the reporter without waiting for the filing, after the row is saved', async () => {
    // A filing that never settles: an awaited call would hang the submit and time this test out.
    fileFeedbackToHqMock.mockReturnValue(new Promise(() => undefined));

    await expect(caller().create(submission)).resolves.toEqual({ id: 1 });

    expect(fileFeedbackToHqMock).toHaveBeenCalledTimes(1);
    expect(fileFeedbackToHqMock.mock.calls[0][0]).toMatchObject({
      feedbackId: 1,
      userId: USER_ID,
      area: submission.area,
      message: submission.message,
      server: expect.objectContaining({ site: 'red' }),
    });
  }, 2_000);

  it('stores the page capture for the saved report, then files with its outcome', async () => {
    captureMock.mockResolvedValueOnce({ screenshotImageId: 5 } as never);
    fileFeedbackToHqMock.mockResolvedValue(undefined);

    await caller().create(submission);
    await vi.waitFor(() => expect(fileFeedbackToHqMock).toHaveBeenCalledTimes(1));

    expect(captureMock).toHaveBeenCalledWith({
      feedbackId: 1,
      reporterId: USER_ID,
      screenshotId: UUID_SHOT,
    });
    expect(fileFeedbackToHqMock.mock.calls[0][0]).toMatchObject({
      feedbackId: 1,
      capture: { screenshotImageId: 5 },
    });
  });

  it('answers the reporter without waiting for the capture', async () => {
    captureMock.mockReturnValueOnce(new Promise(() => undefined) as never);
    await expect(caller().create(submission)).resolves.toEqual({ id: 1 });
  }, 2_000);

  it('files nothing when the report could not be saved', async () => {
    createFeedbackMock.mockRejectedValue(new Error('db down'));

    await expect(caller().create(submission)).rejects.toThrow();
    expect(fileFeedbackToHqMock).not.toHaveBeenCalled();
  });
});
