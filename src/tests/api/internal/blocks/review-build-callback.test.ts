import { createHmac } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import type * as BuildAttemptsService from '~/server/services/blocks/build-attempts.service';
import type * as FliptClient from '~/server/flipt/client';
import client from 'prom-client';
import { APP_BLOCK_BUILDS_METRIC } from '~/server/prom/app-block-build.metrics';

/**
 * MOD REVIEW SANDBOX (#2831) — coverage for POST
 * /api/internal/blocks/review-build-callback:
 *   - HMAC verification (BLOCK_BUILD_CALLBACK_SECRET) — bad sig → 401
 *   - pipeline flag kill-switch (503 when dark)
 *   - mode must be 'review'
 *   - review imageRef binding (expectedReviewImageRef helper, pure)
 *   - on success → triggerApplyReview + preview-deploying state
 *   - on failure → classified (review-build-failure): build failed / retrying / failed, no apply
 */

const {
  SECRET,
  mockEnvStore,
  mockFlag,
  mockRelease,
  mockReviewUnpublish,
  mockTriggerApplyReview,
  mockWaitApply,
  mockWaitReachable,
  mockMarkPreview,
  mockFindUnique,
  mockSetNx,
  mockRedisDel,
  mockSuperseded,
  mockRecordAttempt,
  mockQueryRaw,
} = vi.hoisted(() => {
  const SECRET = 'test-build-callback-secret';
  return {
    SECRET,
    mockEnvStore: { BLOCK_BUILD_CALLBACK_SECRET: SECRET } as Record<string, unknown>,
    // `bootCheck`: the `app-blocks-review-boot-check` variant (null = absent → off).
    mockFlag: {
      enabled: true,
      sharedServer: false,
      bootCheck: null as string | null,
      artifactDigest: false,
    },
    // The artifact-digest store's one statement (a raw UPDATE ... RETURNING the previous pair).
    mockQueryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => []),
    mockRelease: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
    mockReviewUnpublish: vi.fn(async (..._a: unknown[]) => ({ name: 'review-unpub-1' })),
    mockTriggerApplyReview: vi.fn(async () => ({ name: 'review-apply-1' })),
    mockWaitApply: vi.fn(async () => 'succeeded'),
    // Default: the review host becomes reachable → the watcher marks preview-live.
    mockWaitReachable: vi.fn(async () => true),
    mockMarkPreview: vi.fn(async () => undefined),
    // Default row = an ACTIVE preview (pending + a preview-* deployState) so the
    // callback's "preview no longer active" guard does NOT abort. Torn-down /
    // decided cases override this per-test (deployDetail/deployState nullable).
    mockFindUnique: vi.fn(
      async (): Promise<{
        deployDetail: string | null;
        status: string;
        deployState: string | null;
      }> => ({
        deployDetail: JSON.stringify({ url: 'https://x/y' }),
        status: 'pending',
        deployState: 'preview-building',
      })
    ),
    // replay-guard primitive — true = newly set (first callback → run apply).
    mockSetNx: vi.fn(async () => true),
    mockRedisDel: vi.fn(async () => undefined),
    // The stale-run guard's answer (its own logic is covered with an in-memory table in
    // the production build-callback suite and the service suite).
    mockSuperseded: vi.fn(async () => false),
    mockRecordAttempt: vi.fn(async () => true),
  };
});
vi.mock('~/server/services/blocks/build-attempts.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BuildAttemptsService>()),
  isSupersededRun: mockSuperseded,
  recordBuildAttempt: mockRecordAttempt,
}));

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (h: unknown) => h }));
vi.mock('~/env/server', () => ({
  env: new Proxy(mockEnvStore, {
    get(t, p: string) {
      if (p in t) return t[p];
      return undefined;
    },
  }),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) =>
    flag === 'app-blocks-pipeline-enabled'
      ? mockFlag.enabled
      : flag === 'app-blocks-review-shared-server'
      ? mockFlag.sharedServer
      : flag === 'app-blocks-artifact-digest'
      ? mockFlag.artifactDigest
      : false
  ),
  getFliptVariant: vi.fn(async (flag: string) =>
    flag === 'app-blocks-review-boot-check' ? mockFlag.bootCheck : null
  ),
}));
vi.mock('~/server/db/client', () => ({
  dbRead: { appBlockPublishRequest: { findUnique: mockFindUnique } },
  dbWrite: { $queryRaw: mockQueryRaw },
}));
vi.mock('~/server/redis/client', () => ({
  redis: { setNxKeepTtlWithEx: mockSetNx, del: mockRedisDel },
  REDIS_KEYS: { BLOCKS: { TOKEN_RATE_LIMIT: 'blocks:token-rate-limit' } },
}));
vi.mock('~/server/services/blocks/apps-pipeline.service', () => ({
  triggerApplyReview: mockTriggerApplyReview,
  waitForApplyJob: mockWaitApply,
  waitForReviewHostReachable: mockWaitReachable,
  triggerReviewUnpublish: (...a: unknown[]) => mockReviewUnpublish(...a),
  // The system user the probe's (and the boot check's) entry token is bound to.
  SHARED_REVIEW_PROBE_MOD_USER_ID: -1,
}));
vi.mock('~/server/services/blocks/publish-request.service', () => ({
  markReviewPreviewState: mockMarkPreview,
  releaseSettledBuildSlot: (...a: unknown[]) => mockRelease(...a),
  parseReviewDetail: (raw: string | null | undefined) => {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  },
}));

import handler, {
  expectedReviewImageRef,
  verifySignature,
  watchReviewApplyJob,
  watchDirectPublishedReview,
} from '~/pages/api/internal/blocks/review-build-callback';

const SLUG = 'my-app';
const SHA = 'a'.repeat(40);
const PUBREQ = 'pubreq_0123456789ABCDEFGHJKMNPQRS';

function sign(body: string) {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

const nowTs = () => Math.floor(Date.now() / 1000);

function makeReqRes(body: string, sig?: string) {
  const stream = Readable.from([Buffer.from(body)]) as unknown as NextApiRequest;
  stream.method = 'POST';
  (stream as any).headers = { 'x-appblocks-signature': sig ?? sign(body) };
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    setHeader() {},
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return {
    req: stream,
    res: res as unknown as NextApiResponse & { statusCode: number; body: any },
  };
}

/** The live counter value of one review build-outcome series (0 before the series exists). */
async function reviewOutcomeCount(failedStep: string): Promise<number> {
  const metric = client.register.getSingleMetric(APP_BLOCK_BUILDS_METRIC) as unknown as
    | { get(): Promise<{ values: { labels: Record<string, string>; value: number }[] }> }
    | undefined;
  if (!metric) return 0;
  const row = (await metric.get()).values.find(
    (v) =>
      v.labels.mode === 'review' &&
      v.labels.outcome === 'failed' &&
      v.labels.failed_step === failedStep
  );
  return row?.value ?? 0;
}

/** The moderator-visible text when a DIRECT publish never answers its probe (pinned whole). */
const DIRECT_UNREACHABLE_ERROR =
  'Preview published, but it never answered through the review gate (its page at / must return 200). The build may be broken: check it, then rebuild.';
/** The apply lane's text for the same probe failure (unchanged by the direct lane). */
const APPLY_UNREACHABLE_ERROR =
  'Preview deployed but its host did not become reachable in time (DNS propagation). Rebuild to retry.';

describe('expectedReviewImageRef (pure)', () => {
  it('binds to the review-prefixed image', () => {
    expect(expectedReviewImageRef(SLUG, SHA)).toBe(
      `ghcr.io/civitai/app-block-review-${SLUG}:${SHA}`
    );
  });
});

describe('verifySignature (pure)', () => {
  it('rejects a missing header', () => {
    expect(verifySignature(Buffer.from('x'), undefined)).toBe(false);
  });
});

describe('POST /api/internal/blocks/review-build-callback', () => {
  beforeEach(() => {
    mockFlag.enabled = true;
    mockTriggerApplyReview.mockClear();
    mockMarkPreview.mockClear();
    mockSetNx.mockClear();
    mockSetNx.mockResolvedValue(true);
    mockRedisDel.mockClear();
    mockWaitApply.mockClear();
    mockWaitApply.mockResolvedValue('succeeded');
    mockWaitReachable.mockClear();
    mockWaitReachable.mockResolvedValue(true);
  });
  afterEach(() => vi.clearAllMocks());

  // JSON.stringify drops an `undefined` field, so `goodBody({ ts: undefined })` signs a body with no ts.
  const goodBody = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Succeeded',
      ...over,
    });

  it('401 on a bad signature', async () => {
    const { req, res } = makeReqRes(goodBody(), 'deadbeef');
    await handler(req, res);
    expect(res.statusCode).toBe(401);
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
  });

  it('503 when the pipeline flag is off', async () => {
    mockFlag.enabled = false;
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(503);
  });

  describe('signed ts (replay freshness)', () => {
    it('401s a signed body with no ts, before any state is read or written', async () => {
      const body = goodBody({ ts: undefined });
      expect(body).not.toContain('"ts"');
      const { req, res } = makeReqRes(body);
      await handler(req, res);
      expect(res.statusCode).toBe(401);
      expect(mockFindUnique).not.toHaveBeenCalled();
      expect(mockSetNx).not.toHaveBeenCalled();
      expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    });

    it('401s a signed body with a null ts', async () => {
      const { req, res } = makeReqRes(goodBody({ ts: null }));
      await handler(req, res);
      expect(res.statusCode).toBe(401);
      expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    });

    it('401s a stale ts (a replayed callback)', async () => {
      const { req, res } = makeReqRes(goodBody({ ts: nowTs() - 3600 }));
      await handler(req, res);
      expect(res.statusCode).toBe(401);
      expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    });

    it('accepts a ts inside the window', async () => {
      const { req, res } = makeReqRes(goodBody({ ts: nowTs() - 60 }));
      await handler(req, res);
      expect(res.statusCode).toBe(200);
      expect(mockTriggerApplyReview).toHaveBeenCalledTimes(1);
    });
  });

  it('400 when mode is not review', async () => {
    const body = JSON.stringify({
      mode: 'build',
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Succeeded',
    });
    const { req, res } = makeReqRes(body);
    await handler(req, res);
    expect(res.statusCode).toBe(400);
  });

  it('400 when imageRef does not match the review slug/sha', async () => {
    const body = JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: `ghcr.io/civitai/app-block-${SLUG}:${SHA}`, // production image, not review
      status: 'Succeeded',
    });
    const { req, res } = makeReqRes(body);
    await handler(req, res);
    expect(res.statusCode).toBe(400);
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
  });

  it('on success → triggers review apply + marks deploying', async () => {
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockTriggerApplyReview).toHaveBeenCalledWith(
      expect.objectContaining({ slug: SLUG, sha: SHA, publishRequestId: PUBREQ })
    );
    expect(mockMarkPreview).toHaveBeenCalledWith(PUBREQ, 'preview-deploying', expect.anything(), {
      requireActivePreview: true,
    });
  });

  it('replay guard: a duplicate success callback short-circuits before the apply', async () => {
    // setNx returns false → key already present → this is a replay.
    mockSetNx.mockResolvedValueOnce(false);
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      applied: false,
      reason: 'duplicate callback (replay-guarded)',
    });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
  });

  // THE BUILD GATE: a failure with no step and no evidence is not the app's (unknown → treated as
  // platform), so an automatic build is retried, not failed (review-build-failure).
  it('on build failure → an automatic retry is scheduled, no apply', async () => {
    const body = JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Failed',
    });
    const { req, res } = makeReqRes(body);
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ applied: false, outcome: 'preview-retrying' });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockMarkPreview).toHaveBeenCalledWith(PUBREQ, 'preview-retrying', expect.anything(), {
      requireActivePreview: true,
    });
  });

  it('torn-down mid-build → aborts: no apply, no state write, no resurrection', async () => {
    // A mod tore the preview down while the build was running: teardownPreview
    // cleared deployState→null but left status='pending'. A SUCCESS callback must
    // NOT re-create the k8s resources or re-write preview-live (which would
    // silently refill the cap slot with a detail-less zombie).
    mockFindUnique.mockResolvedValueOnce({
      deployDetail: null,
      status: 'pending',
      deployState: null,
    });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      applied: false,
      reason: 'preview no longer active (torn down or decided)',
    });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockMarkPreview).not.toHaveBeenCalled();
  });

  // A finished build of a request that is no longer an active preview (torn down mid-build,
  // superseded, decided) releases the build slot its row still holds, so the queue moves on.
  it('a build finishing for a no-longer-active preview releases its build slot', async () => {
    mockRelease.mockClear();
    mockFindUnique.mockResolvedValueOnce({
      deployDetail: null,
      status: 'withdrawn',
      deployState: 'preview-building',
    });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false });
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
  });

  it('a torn-down-mid-build preview (no preview, build detail kept) is not resurrected by its build', async () => {
    mockRelease.mockClear();
    mockFindUnique.mockResolvedValueOnce({
      deployDetail: JSON.stringify({ actor: 'system', buildStartedAt: '2026-11-09T00:00:00.000Z' }),
      status: 'pending',
      deployState: null,
    });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    // Only THIS build's slot: identified by its sha.
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
  });

  it.each([true, false])(
    'the serving mode (shared server = %s) is recorded on the preview detail from the deploying write on',
    async (on) => {
      mockFlag.sharedServer = on;
      mockMarkPreview.mockClear();
      try {
        const { req, res } = makeReqRes(goodBody());
        await handler(req, res);
        expect(mockMarkPreview).toHaveBeenCalledWith(
          PUBREQ,
          'preview-deploying',
          expect.objectContaining({ sha: SHA, sharedServer: on }),
          { requireActivePreview: true }
        );
      } finally {
        mockFlag.sharedServer = false;
      }
    }
  );

  it.each([true, false])(
    'the review apply Job is told shared server = %s, from the flag read once per build',
    async (on) => {
      mockFlag.sharedServer = on;
      try {
        const { req, res } = makeReqRes(goodBody());
        await handler(req, res);
        expect(mockTriggerApplyReview).toHaveBeenCalledWith(
          expect.objectContaining({ sharedServer: on })
        );
      } finally {
        mockFlag.sharedServer = false;
      }
    }
  );

  // RESUBMIT REPLACES: a version its author replaced with a newer submission is `withdrawn` (with
  // the replaced marker) while its review build may still be running. Neither outcome of that
  // build may touch it: no apply, no preview write, no retry, no build-failed verdict.
  // An invariant guard (this abort predates the replace): it pins that a replaced row reads as
  // no longer active, whatever the build reports.
  it.each(['Succeeded', 'Failed'])(
    'a %s build of a version its author replaced → aborts: no apply, no state write',
    async (status) => {
      mockFindUnique.mockResolvedValueOnce({
        deployDetail: JSON.stringify({ sha: SHA }),
        status: 'withdrawn',
        deployState: 'preview-building',
      });
      const { req, res } = makeReqRes(
        JSON.stringify({
          mode: 'review',
          ts: nowTs(),
          slug: SLUG,
          sha: SHA,
          publishRequestId: PUBREQ,
          imageRef: expectedReviewImageRef(SLUG, SHA),
          status,
        })
      );
      await handler(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ applied: false });
      expect(mockTriggerApplyReview).not.toHaveBeenCalled();
      expect(mockMarkPreview).not.toHaveBeenCalled();
    }
  );

  it('request already decided (approved) → aborts: no apply, no state write', async () => {
    // The request was approved/rejected before the build finished; the approve
    // path already tore down + flipped deployState to a production value. A late
    // review success callback must not touch it.
    mockFindUnique.mockResolvedValueOnce({
      deployDetail: null,
      status: 'approved',
      deployState: 'building', // production build state (no preview- prefix)
    });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ applied: false });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockMarkPreview).not.toHaveBeenCalled();
  });
});

// The apply watcher runs fire-and-forget AFTER the handler returns 200 to Tekton,
// so it can't be observed through the HTTP response — drive it directly. This is
// where the DNS-reachability gate lives: on a successful apply we only mark
// preview-live once the PUBLIC review host actually answers, so a mod never
// clicks through to ERR_NAME_NOT_RESOLVED while the per-host DNS record is still
// propagating.
describe('watchReviewApplyJob (reachability gate)', () => {
  const HOST = 'review-abc123def4567890.civit.ai';
  const baseDetail = { sha: SHA, host: HOST, url: `https://${HOST}/${SLUG}` };

  it('a shared-server preview is probed on the shared route', async () => {
    mockWaitReachable.mockClear();
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
      sharedServer: true,
      onSettled: () => undefined,
    });
    expect(mockWaitReachable).toHaveBeenCalledWith(HOST, { sharedServer: true });
  });

  beforeEach(() => {
    mockWaitApply.mockClear();
    mockWaitApply.mockResolvedValue('succeeded');
    mockWaitReachable.mockClear();
    mockWaitReachable.mockResolvedValue(true);
    mockMarkPreview.mockClear();
    mockRedisDel.mockClear();
  });
  afterEach(() => vi.clearAllMocks());

  it('apply succeeded + host reachable → marks preview-live', async () => {
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
    });
    expect(mockWaitReachable).toHaveBeenCalledWith(HOST, { sharedServer: false });
    expect(mockMarkPreview).toHaveBeenCalledWith(PUBREQ, 'preview-live', baseDetail, {
      requireActivePreview: true,
      expectedSha: SHA,
    });
    // Not marked failed, and the dedup slot is NOT freed on the happy path.
    expect(mockMarkPreview).toHaveBeenCalledTimes(1);
    expect(mockRedisDel).not.toHaveBeenCalled();
  });

  // A watcher whose preview was torn down (or superseded by a newer build) writes nothing: its
  // guarded live-mark matches no row. It must not report the build live, or an agent review
  // would start for a preview that no longer exists.
  it.each([
    [1, true],
    [0, false],
  ])('a live-mark matching %d row(s) settles the build with live=%s', async (matched, live) => {
    mockMarkPreview.mockImplementation((async (_id: string, state: string) =>
      state === 'preview-live' ? matched : 0) as never);
    const onSettled = vi.fn();
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
      onSettled,
    });
    expect(onSettled.mock.calls).toEqual([[PUBREQ, live]]);
    mockMarkPreview.mockImplementation(async () => undefined);
  });

  // A row torn down, withdrawn, superseded or decided while its apply ran still holds its build
  // slot, and its build callback has already run: the watcher is what releases it.
  it.each([
    ['succeeded', true],
    ['failed', true],
    ['succeeded', false],
  ] as const)(
    'apply %s (reachable=%s): the settled row releases its build slot before the queue moves',
    async (outcome, reachable) => {
      mockWaitApply.mockResolvedValueOnce(outcome);
      mockWaitReachable.mockResolvedValueOnce(reachable);
      mockRelease.mockClear();
      const order: string[] = [];
      mockRelease.mockImplementationOnce(async () => {
        order.push('release');
      });
      await watchReviewApplyJob({
        publishRequestId: PUBREQ,
        sha: SHA,
        jobName: 'review-apply-1',
        baseDetail,
        onSettled: () => order.push('settled'),
      });
      expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA, buildStartedAt: undefined });
      expect(order).toEqual(['release', 'settled']);
    }
  );

  // An old watcher must never free the slot a newer build of the same request holds.
  it("the watcher releases only its own build's slot (its sha and buildStartedAt)", async () => {
    mockRelease.mockClear();
    const started = '2026-11-09T10:00:00.000Z';
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail: { ...baseDetail, buildStartedAt: started },
      onSettled: () => undefined,
    });
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA, buildStartedAt: started });
  });

  // The apply Job published this sha, but the row stopped being this preview while it ran: its
  // teardown's unpublish may have landed first, and the row no longer has the sha to retry it.
  it.each([
    ['live', true],
    ['host unreachable', false],
  ] as const)(
    'published (%s) for a row that is no longer this preview: the watcher unpublishes that sha',
    async (_label, reachable) => {
      mockReviewUnpublish.mockClear();
      mockWaitReachable.mockResolvedValueOnce(reachable);
      mockMarkPreview.mockImplementation((async () => 0) as never);
      try {
        await watchReviewApplyJob({
          publishRequestId: PUBREQ,
          slug: SLUG,
          sha: SHA,
          jobName: 'review-apply-1',
          baseDetail,
          sharedServer: true,
          onSettled: () => undefined,
        });
      } finally {
        mockMarkPreview.mockImplementation(async () => undefined);
      }
      expect(mockReviewUnpublish).toHaveBeenCalledTimes(1);
      expect(mockReviewUnpublish).toHaveBeenCalledWith({
        slug: SLUG,
        sha: SHA,
        publishRequestId: PUBREQ,
      });
    }
  );

  it.each([
    ['the row is still this preview', 1, true],
    ['the write failed (unknown)', -1, true],
    ['per-preview serving (nothing published to the shared server)', 0, false],
  ] as const)('CONTROL: no unpublish when %s', async (_label, matched, sharedServer) => {
    mockReviewUnpublish.mockClear();
    mockMarkPreview.mockImplementation((async () => matched) as never);
    try {
      await watchReviewApplyJob({
        publishRequestId: PUBREQ,
        slug: SLUG,
        sha: SHA,
        jobName: 'review-apply-1',
        baseDetail,
        sharedServer,
        onSettled: () => undefined,
      });
    } finally {
      mockMarkPreview.mockImplementation(async () => undefined);
    }
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
  });

  it('apply succeeded + host NEVER reachable → marks preview-failed with the DNS detail + frees the dedup slot', async () => {
    mockWaitReachable.mockResolvedValueOnce(false);
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
    });
    // Must NOT go live — that's the whole point of the gate.
    expect(mockMarkPreview).not.toHaveBeenCalledWith(
      PUBREQ,
      'preview-live',
      expect.anything(),
      expect.anything()
    );
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({ error: expect.stringContaining('DNS propagation') }),
      { requireActivePreview: true, expectedSha: SHA }
    );
    // Dedup slot freed (mirrors the other definitive-failed path) so a same-sha
    // rebuild isn't suppressed within the TTL window.
    expect(mockRedisDel).toHaveBeenCalledTimes(1);
  });

  it('is the gate: removing the reachable check would let a not-reachable host go live', async () => {
    // Sanity anchor for the gate — with reachable=false the ONLY live-marking
    // call count is 0. (If the gate were removed this would be 1 and the test
    // would fail, per the task requirement.)
    mockWaitReachable.mockResolvedValueOnce(false);
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
    });
    const liveCalls = (mockMarkPreview.mock.calls as unknown[][]).filter(
      (c) => c[1] === 'preview-live'
    );
    expect(liveCalls).toHaveLength(0);
  });

  it('apply failed → marks preview-failed, never probes reachability, frees the dedup slot', async () => {
    mockWaitApply.mockResolvedValueOnce('failed');
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
    });
    expect(mockWaitReachable).not.toHaveBeenCalled();
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({ error: 'review deploy failed' }),
      { requireActivePreview: true, expectedSha: SHA }
    );
    expect(mockRedisDel).toHaveBeenCalledTimes(1);
  });

  it('apply timeout → marks preview-failed, never probes reachability, does NOT free the dedup slot', async () => {
    mockWaitApply.mockResolvedValueOnce('timeout');
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
    });
    expect(mockWaitReachable).not.toHaveBeenCalled();
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({ error: 'review deploy timed out' }),
      { requireActivePreview: true, expectedSha: SHA }
    );
    // 'timeout' leaves the dedup slot for the TTL (the Job may still run).
    expect(mockRedisDel).not.toHaveBeenCalled();
  });

  it('no host on the detail (degraded read) → skips the probe and marks live', async () => {
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail: { sha: SHA },
    });
    expect(mockWaitReachable).not.toHaveBeenCalled();
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-live',
      { sha: SHA },
      { requireActivePreview: true, expectedSha: SHA }
    );
  });
});

describe('review-build-callback — structured signals', () => {
  const RUN = 'app-blocks-review-my-app-aaaaaaaa-111111';
  const failBody = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'None',
      ...over,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockFlag.enabled = true;
    mockSuperseded.mockResolvedValue(false);
  });

  const errorWritten = () =>
    (mockMarkPreview.mock.calls.at(-1) as unknown as [string, string, { error?: string }])[2].error;

  it("ABSENT signals: not the app's fault, so the automatic build is retried", async () => {
    const { req, res } = makeReqRes(failBody());
    await handler(req, res);
    expect(res.body).toEqual({
      ok: true,
      applied: false,
      reason: 'review build failed',
      outcome: 'preview-retrying',
    });
    expect(errorWritten()).toBe(
      "Review build failed (not the app's fault); retrying automatically (attempt 2 of 3)."
    );
    expect(mockRecordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'review',
        status: 'failed',
        publishRequestId: PUBREQ,
        failedStep: undefined,
        failureClass: null,
      })
    );
  });

  it('ORDER: the preview-failed write precedes the attempt row', async () => {
    const { req, res } = makeReqRes(failBody({ failedStep: 'scan', runId: RUN }));
    await handler(req, res);
    expect(mockMarkPreview.mock.invocationCallOrder[0]).toBeLessThan(
      mockRecordAttempt.mock.invocationCallOrder[0]
    );
  });

  it('a reported step names the step and class (structured, no build output)', async () => {
    const { req, res } = makeReqRes(failBody({ failedStep: 'scan', runId: RUN }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    // A scan finding is not retried (the same image scans the same way): moderators see it.
    expect((mockMarkPreview.mock.calls.at(-1) as unknown[])[1]).toBe('preview-failed');
    expect(errorWritten()).toBe(
      'Review build failed at security scan and could not be checked (unknown cause, attempt 1). Rebuild the preview.'
    );
    expect(mockRecordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN, failedStep: 'scan', failureClass: 'unknown' })
    );
  });

  it('an invalid field is dropped; the failure is still written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { req, res } = makeReqRes(failBody({ failedStep: 'deploy' }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(errorWritten()).toBe(
      "Review build failed (not the app's fault); retrying automatically (attempt 2 of 3)."
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dropped invalid optional field(s) failedStep')
    );
    warn.mockRestore();
  });

  it('a failure from a SUPERSEDED run leaves the newer preview alone', async () => {
    mockSuperseded.mockResolvedValue(true);
    const { req, res } = makeReqRes(failBody({ failedStep: 'build', runId: RUN }));
    await handler(req, res);
    expect(res.body).toEqual({ ok: true, applied: false, reason: 'superseded run' });
    expect(mockSuperseded).toHaveBeenCalledWith({
      mode: 'review',
      slug: SLUG,
      sha: SHA,
      runId: RUN,
    });
    expect(mockMarkPreview).not.toHaveBeenCalled();
    // An ignored failure writes no attempt row.
    expect(mockRecordAttempt).not.toHaveBeenCalled();
  });

  it('the preview failure is written even when the attempt write reports failure', async () => {
    mockRecordAttempt.mockResolvedValueOnce(false);
    const { req, res } = makeReqRes(failBody({ failedStep: 'build', runId: RUN }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(errorWritten()).toBe(
      "Review build failed at build (not the app's fault); retrying automatically (attempt 2 of 3)."
    );
  });
});

describe('review-build-callback — the build gate', () => {
  const RUN = 'app-blocks-review-my-app-aaaaaaaa-222222';
  const LOCKFILE_EXCERPT = [
    'npm error code EUSAGE',
    'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.',
    'npm error Missing: left-pad@1.3.0 from lock file',
    // A synthetic, credential-SHAPED query value: the redaction must remove it.
    'npm error fetched from http://pkg-cache.example-ns.svc.cluster.local:3000/x?token=zqSYNTHETICzq', // gitleaks:allow synthetic test value
  ].join('\n');
  const failBody = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'None',
      runId: RUN,
      ...over,
    });
  const row = (detail: Record<string, unknown>) => ({
    deployDetail: JSON.stringify({ sha: SHA, url: 'https://x/y', ...detail }),
    status: 'pending',
    deployState: 'preview-building',
  });
  type Written = {
    attempt?: number;
    retryAt: string;
    verifiedSha?: string;
    verifiedAt?: string;
    buildFailure: { excerpt: string } & Record<string, unknown>;
  } & Record<string, unknown>;
  const lastWrite = () => mockMarkPreview.mock.calls.at(-1) as unknown as [string, string, Written];

  beforeEach(() => {
    vi.clearAllMocks();
    mockFlag.enabled = true;
    mockSuperseded.mockResolvedValue(false);
    mockSetNx.mockResolvedValue(true);
  });
  afterEach(() => {
    mockFindUnique.mockReset();
    mockFindUnique.mockResolvedValue({
      deployDetail: JSON.stringify({ url: 'https://x/y' }),
      status: 'pending',
      deployState: 'preview-building',
    });
  });

  it("the app's own build failure (an npm lockfile error) → build failed, excerpt stored redacted, no agent review", async () => {
    mockFindUnique.mockResolvedValue(row({ actor: 'system' }));
    const { req, res } = makeReqRes(
      failBody({ failedStep: 'build', failedReason: 'Failed', failureReason: LOCKFILE_EXCERPT })
    );
    await handler(req, res);
    expect(res.body).toMatchObject({ outcome: 'preview-build-failed' });
    const [, state, detail] = lastWrite();
    expect(state).toBe('preview-build-failed');
    expect(detail.buildFailure).toMatchObject({
      cause: 'app',
      rule: 'build-app-pattern',
      failedStep: 'build',
      attempt: 1,
    });
    expect(detail.buildFailure.excerpt).toContain(
      'npm error Missing: left-pad@1.3.0 from lock file'
    );
    // Scrubbed: the cluster-internal host and the credential-shaped query value.
    expect(detail.buildFailure.excerpt).not.toContain('svc.cluster.local');
    expect(detail.buildFailure.excerpt).not.toContain('zqSYNTHETICzq');
    expect(detail.buildFailure.excerpt).toContain('[internal-host]');
    expect(detail.buildFailure.excerpt).toContain('token=[redacted]');
    expect(detail.verifiedSha).toBeUndefined();
  });

  it("a network error in the same npm output is the platform's, so it is retried", async () => {
    mockFindUnique.mockResolvedValue(row({ actor: 'system' }));
    const { req, res } = makeReqRes(
      failBody({
        failedStep: 'build',
        failedReason: 'Failed',
        failureReason: 'npm error code ECONNRESET\nnpm error network aborted',
      })
    );
    await handler(req, res);
    const [, state, detail] = lastWrite();
    expect(state).toBe('preview-retrying');
    expect(detail).toMatchObject({ attempt: 2 });
    expect(Date.parse(detail.retryAt)).toBeGreaterThan(Date.now());
    expect(detail.buildFailure).toMatchObject({ cause: 'platform', attempt: 1 });
  });

  it('the last automatic attempt goes to moderators (preview-failed), not to the author', async () => {
    mockFindUnique.mockResolvedValue(row({ actor: 'system', attempt: 3 }));
    const { req, res } = makeReqRes(failBody({ failedStep: 'clone' }));
    await handler(req, res);
    const [, state, detail] = lastWrite();
    expect(state).toBe('preview-failed');
    expect(detail.buildFailure).toMatchObject({ cause: 'platform', attempt: 3 });
  });

  it("a moderator's own build is not retried: a platform failure shows to the moderator", async () => {
    mockFindUnique.mockResolvedValue(row({ actor: 'moderator', modUserId: 7 }));
    const { req, res } = makeReqRes(failBody({ failedStep: 'push' }));
    await handler(req, res);
    expect(lastWrite()[1]).toBe('preview-failed');
  });

  it('a passed build is recorded as verified (verifiedSha) on the deploying write', async () => {
    mockFindUnique.mockResolvedValue(row({ actor: 'system' }));
    const { req, res } = makeReqRes(
      JSON.stringify({
        mode: 'review',
        ts: nowTs(),
        slug: SLUG,
        sha: SHA,
        publishRequestId: PUBREQ,
        imageRef: expectedReviewImageRef(SLUG, SHA),
        status: 'Succeeded',
      })
    );
    await handler(req, res);
    const deploying = (mockMarkPreview.mock.calls as unknown as unknown[][]).find(
      (c) => c[1] === 'preview-deploying'
    ) as [string, string, Record<string, unknown>];
    expect(deploying[2]).toMatchObject({ verifiedSha: SHA });
    expect(typeof deploying[2].verifiedAt).toBe('string');
  });

  it('a later rebuild of a verified request keeps its first pass', async () => {
    const OLD = '2026-11-01T00:00:00.000Z';
    mockFindUnique.mockResolvedValue(row({ verifiedSha: SHA, verifiedAt: OLD }));
    const { req, res } = makeReqRes(
      failBody({ failedStep: 'build', failureReason: LOCKFILE_EXCERPT })
    );
    await handler(req, res);
    const [, , detail] = lastWrite();
    expect(detail).toMatchObject({ verifiedSha: SHA, verifiedAt: OLD });
  });
});

// DIRECT PUBLISH: the review build published the preview to the shared static server itself and
// says so with `directPublish: true` in its signed callback. Success skips the review apply Job
// and goes straight to the shared-route probe; everything without the field is unchanged.
describe('review-build-callback with directPublish: true', () => {
  const HOST = 'review-abc123def4567890.civit.ai';
  const activeRow = {
    deployDetail: JSON.stringify({ sha: SHA, host: HOST, url: `https://${HOST}/${SLUG}` }),
    status: 'pending',
    deployState: 'preview-building',
  };
  const directBody = (fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Succeeded',
      directPublish: true,
      ...fields,
    });

  beforeEach(() => {
    mockFlag.enabled = true;
    mockFlag.sharedServer = false;
    mockFindUnique.mockResolvedValue(activeRow);
    mockSetNx.mockResolvedValue(true);
    mockWaitReachable.mockResolvedValue(true);
    mockMarkPreview.mockImplementation(async () => undefined);
  });
  afterEach(() => {
    vi.clearAllMocks();
    // A once-implementation a case did not consume (the code under test never called it) must
    // not leak into the next case: drop it and restore the default.
    mockReviewUnpublish.mockReset();
    mockReviewUnpublish.mockImplementation(async () => ({ name: 'review-unpub-1' }));
    mockFindUnique.mockReset();
    mockFindUnique.mockResolvedValue({
      deployDetail: JSON.stringify({ url: 'https://x/y' }),
      status: 'pending',
      deployState: 'preview-building',
    });
  });

  it('success: no review apply Job, and the response says it was a direct publish', async () => {
    const { req, res } = makeReqRes(directBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, applied: true, directPublish: true });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
  });

  it('success: recorded as served by the shared server even while that flag reads off', async () => {
    const { req, res } = makeReqRes(directBody());
    await handler(req, res);
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-deploying',
      expect.objectContaining({ sha: SHA, host: HOST, sharedServer: true }),
      { requireActivePreview: true }
    );
  });

  it('success: probes the shared route and marks the preview live, waiting on no Job', async () => {
    const { req, res } = makeReqRes(directBody());
    await handler(req, res);
    await vi.waitFor(() =>
      expect(mockMarkPreview).toHaveBeenCalledWith(
        PUBREQ,
        'preview-live',
        expect.objectContaining({ host: HOST, sharedServer: true }),
        { requireActivePreview: true, expectedSha: SHA }
      )
    );
    expect(mockWaitReachable).toHaveBeenCalledWith(HOST, { sharedServer: true });
    expect(mockWaitApply).not.toHaveBeenCalled();
  });

  it('failure: settled like any failed build (here: an automatic retry), no apply', async () => {
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false, reason: 'review build failed' });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockMarkPreview).toHaveBeenCalledWith(PUBREQ, 'preview-retrying', expect.anything(), {
      requireActivePreview: true,
    });
  });

  // The build publishes files + meta BEFORE this callback, so a publish that wrote its meta and
  // then failed would leave the preview served (behind the gate) until the bucket lifecycle. A
  // failed direct callback unpublishes its sha, without holding the response, and the row stays
  // failed.
  it('failure: unpublishes what the build may have published, without waiting on it', async () => {
    let finish: (v: { name: string }) => void = () => undefined;
    mockReviewUnpublish.mockImplementationOnce(
      () => new Promise<{ name: string }>((r) => (finish = r))
    );
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    const done = handler(req, res);
    try {
      await vi.waitFor(() => expect(res.statusCode).toBe(200), { timeout: 1000 });
      expect(res.body).toMatchObject({ applied: false, reason: 'review build failed' });
      expect(mockReviewUnpublish.mock.calls).toEqual([
        [{ slug: SLUG, sha: SHA, publishRequestId: PUBREQ }],
      ]);
      const states = (mockMarkPreview.mock.calls as unknown as unknown[][]).map((c) => c[1]);
      expect(states).toEqual(['preview-retrying']);
    } finally {
      finish({ name: 'review-unpub-1' });
      await done;
    }
  });

  it('failure: a rejected unpublish does not fail the callback', async () => {
    mockReviewUnpublish.mockRejectedValueOnce(new Error('k8s down'));
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockReviewUnpublish).toHaveBeenCalledTimes(1);
  });

  // A superseded run's late failure must not unpublish: a newer run of the SAME sha may have
  // published the preview the moderator is looking at.
  it('failure from a SUPERSEDED direct run: no unpublish, no state write', async () => {
    mockSuperseded.mockResolvedValueOnce(true);
    const { req, res } = makeReqRes(directBody({ status: 'Failed', runId: 'old-run' }));
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false, reason: 'superseded run' });
    expect(mockSuperseded).toHaveBeenCalledTimes(1);
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
    expect(mockMarkPreview).not.toHaveBeenCalled();
  });

  // INVARIANT GUARD (green before and after): a failed build without the field published nothing
  // to the shared server, so its callback unpublishes nothing.
  it('failure without the field: no unpublish', async () => {
    mockFlag.sharedServer = true;
    const { req, res } = makeReqRes(directBody({ status: 'Failed', directPublish: undefined }));
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false, reason: 'review build failed' });
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
  });

  it('success for a preview torn down mid-build: unpublishes what the build just published', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    const { req, res } = makeReqRes(directBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false });
    expect(mockReviewUnpublish).toHaveBeenCalledWith({
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
    });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockMarkPreview).not.toHaveBeenCalled();
  });

  it('a failed unpublish of that orphan does not fail the callback', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'rejected', deployState: null });
    mockReviewUnpublish.mockRejectedValueOnce(new Error('k8s down'));
    const { req, res } = makeReqRes(directBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
  });

  // A direct build can publish its meta and THEN fail (a later step, or its callback reports
  // failure). Its failed detail must still say it was served by the shared server, or a
  // different-sha rebuild (unpublishReplacedSharedPreview needs sharedServer === true and the
  // old sha) skips unpublishing it, and teardown falls back to the CURRENT flag.
  it('failure: the failed detail records sharedServer: true and the sha, even while that flag reads off', async () => {
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false, reason: 'review build failed' });
    const failedWrites = (mockMarkPreview.mock.calls as unknown as unknown[][]).filter(
      (c) => c[1] === 'preview-retrying'
    );
    expect(failedWrites).toHaveLength(1);
    // What the row will hold, read back the way the rebuild reads it (a JSON round trip).
    const stored = JSON.parse(JSON.stringify(failedWrites[0][2]));
    expect(stored.sharedServer).toBe(true);
    expect(stored.sha).toBe(SHA);
  });

  // INVARIANT GUARD (green before and after): a failed build WITHOUT the field published
  // nothing to the shared server, so its failed detail does not claim it.
  it('failure without the field: the failed detail does not claim the shared server', async () => {
    mockFlag.sharedServer = true;
    const { req, res } = makeReqRes(directBody({ status: 'Failed', directPublish: undefined }));
    await handler(req, res);
    const failedWrites = (mockMarkPreview.mock.calls as unknown as unknown[][]).filter(
      (c) => c[1] === 'preview-retrying'
    );
    expect(failedWrites).toHaveLength(1);
    expect((failedWrites[0][2] as { sharedServer?: unknown }).sharedServer).toBeUndefined();
  });

  // The orphan unpublish creates a k8s Job (two API calls with long timeouts) and must not hold
  // the Tekton callback's short request window: the handler answers without waiting on it.
  it('torn-down success: responds without waiting on the orphan unpublish', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    let finish: (v: { name: string }) => void = () => undefined;
    mockReviewUnpublish.mockImplementationOnce(
      () => new Promise<{ name: string }>((r) => (finish = r))
    );
    const { req, res } = makeReqRes(directBody());
    const done = handler(req, res);
    try {
      await vi.waitFor(() => expect(res.statusCode).toBe(200), { timeout: 1000 });
      expect(res.body).toMatchObject({ applied: false });
      expect(mockReviewUnpublish).toHaveBeenCalledTimes(1);
      expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
    } finally {
      finish({ name: 'review-unpub-1' });
      await done;
    }
  });

  // A FAILED direct build may also have published before failing; on a row torn down or decided
  // mid-build that teardown's unpublish may have run before the publish landed. Unpublish its sha
  // (not waiting on it), leave the row alone, release the slot as before.
  it('failure for a preview torn down mid-build: unpublishes its sha, without waiting on it', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    let finish: (v: { name: string }) => void = () => undefined;
    mockReviewUnpublish.mockImplementationOnce(
      () => new Promise<{ name: string }>((r) => (finish = r))
    );
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    const done = handler(req, res);
    try {
      await vi.waitFor(() => expect(res.statusCode).toBe(200), { timeout: 1000 });
      expect(res.body).toMatchObject({
        applied: false,
        reason: 'preview no longer active (torn down or decided)',
      });
      expect(mockReviewUnpublish.mock.calls).toEqual([
        [{ slug: SLUG, sha: SHA, publishRequestId: PUBREQ }],
      ]);
      expect(mockMarkPreview).not.toHaveBeenCalled();
      expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
    } finally {
      finish({ name: 'review-unpub-1' });
      await done;
    }
  });

  it('failure for a decided preview: a rejected unpublish does not fail the callback', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'rejected', deployState: null });
    mockReviewUnpublish.mockRejectedValueOnce(new Error('k8s down'));
    const { req, res } = makeReqRes(directBody({ status: 'Failed' }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockReviewUnpublish).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
  });

  // GUARD (green before and after): a superseded run's late failure on a torn-down row does not
  // unpublish — a newer run of the same sha may have published.
  it('failure from a SUPERSEDED direct run on a torn-down row: no unpublish, slot still released', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    mockSuperseded.mockResolvedValueOnce(true);
    const { req, res } = makeReqRes(directBody({ status: 'Failed', runId: 'old-run' }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
    expect(mockMarkPreview).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalledWith(PUBREQ, { sha: SHA });
  });

  // INVARIANT GUARD (green before and after): a failed build without the field on a torn-down
  // row published nothing to the shared server, so nothing is unpublished.
  it('failure without the field for a torn-down preview: no unpublish', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    const { req, res } = makeReqRes(directBody({ status: 'Failed', directPublish: undefined }));
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
  });

  // INVARIANT GUARDS (green before the change too): the old body is still the old path.
  it('without the field, a torn-down preview is NOT unpublished by its build callback', async () => {
    mockFindUnique.mockResolvedValue({ deployDetail: null, status: 'pending', deployState: null });
    const { req, res } = makeReqRes(directBody({ directPublish: undefined }));
    await handler(req, res);
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
  });

  it.each(['true', 1, 'yes'])(
    'a non-boolean directPublish (%s) still runs the review apply Job',
    async (v) => {
      const { req, res } = makeReqRes(directBody({ directPublish: v }));
      await handler(req, res);
      expect(mockTriggerApplyReview).toHaveBeenCalledTimes(1);
      expect(res.body).toMatchObject({ applied: true, jobName: 'review-apply-1' });
    }
  );
});

describe('watchDirectPublishedReview', () => {
  const HOST = 'review-abc123def4567890.civit.ai';
  const baseDetail = { sha: SHA, host: HOST, url: `https://${HOST}/${SLUG}` };
  afterEach(() => vi.clearAllMocks());

  it('host never answers: marks failed, frees the replay mark, never waits on an apply Job', async () => {
    mockWaitReachable.mockResolvedValueOnce(false);
    const onSettled = vi.fn();
    await watchDirectPublishedReview({
      publishRequestId: PUBREQ,
      slug: SLUG,
      sha: SHA,
      baseDetail,
      onSettled,
    });
    expect(mockWaitReachable).toHaveBeenCalledWith(HOST, { sharedServer: true });
    expect(mockWaitApply).not.toHaveBeenCalled();
    expect(mockRedisDel).toHaveBeenCalledWith(
      `blocks:token-rate-limit:review-apply:${PUBREQ}:${SHA}`
    );
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({ error: DIRECT_UNREACHABLE_ERROR }),
      { requireActivePreview: true, expectedSha: SHA }
    );
    expect(onSettled.mock.calls).toEqual([[PUBREQ, false]]);
  });

  // No apply Job ran on this lane, so its probe failure is not an apply failure: it is not
  // counted under failed_step="apply" (the build itself was already counted as succeeded).
  it('host never answers: NOT counted as an apply failure', async () => {
    mockWaitReachable.mockResolvedValueOnce(false);
    const before = await reviewOutcomeCount('apply');
    await watchDirectPublishedReview({
      publishRequestId: PUBREQ,
      slug: SLUG,
      sha: SHA,
      baseDetail,
      onSettled: () => undefined,
    });
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.anything(),
      expect.anything()
    );
    expect((await reviewOutcomeCount('apply')) - before).toBe(0);
  });

  // POSITIVE CONTROL for the case above (green before and after): the same counter read DOES
  // move by one when the apply lane's probe fails, so the 0 above is not a dead instrument.
  it('control: the apply lane probe failure IS counted as an apply failure, with the DNS text', async () => {
    mockWaitApply.mockResolvedValueOnce('succeeded');
    mockWaitReachable.mockResolvedValueOnce(false);
    const before = await reviewOutcomeCount('apply');
    await watchReviewApplyJob({
      publishRequestId: PUBREQ,
      slug: SLUG,
      sha: SHA,
      jobName: 'review-apply-1',
      baseDetail,
      onSettled: () => undefined,
    });
    expect((await reviewOutcomeCount('apply')) - before).toBe(1);
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({ error: APPLY_UNREACHABLE_ERROR }),
      { requireActivePreview: true, expectedSha: SHA }
    );
  });

  it('live-mark matching no row (torn down while probing): unpublishes the orphan', async () => {
    mockWaitReachable.mockResolvedValueOnce(true);
    mockMarkPreview.mockImplementationOnce((async () => 0) as never);
    await watchDirectPublishedReview({
      publishRequestId: PUBREQ,
      slug: SLUG,
      sha: SHA,
      baseDetail,
      onSettled: () => undefined,
    });
    expect(mockReviewUnpublish).toHaveBeenCalledWith({
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
    });
  });
});

/**
 * BUILD-ONLY environments (APPS_REVIEW_BUILD_ONLY, PR previews): a passed review build is
 * recorded, and nothing is deployed — no apply Job (it would land in the production apps
 * namespace) and no slot held in `preview-deploying`. The row ends `preview-failed` with
 * `buildOnly: true` and the reason, so nothing reads it as a live preview.
 */
describe('POST review-build-callback — build-only environment', () => {
  beforeEach(() => {
    mockFlag.enabled = true;
    mockSetNx.mockResolvedValue(true);
    mockEnvStore.APPS_REVIEW_BUILD_ONLY = true;
  });
  afterEach(() => {
    delete mockEnvStore.APPS_REVIEW_BUILD_ONLY;
    vi.clearAllMocks();
  });

  const body = () =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Succeeded',
    });

  it('success: records the passed build, starts no apply Job and never marks deploying', async () => {
    const { req, res } = makeReqRes(body());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, applied: false, buildOnly: true });
    expect(mockTriggerApplyReview).not.toHaveBeenCalled();
    expect(mockReviewUnpublish).not.toHaveBeenCalled();
    const states = (mockMarkPreview.mock.calls as unknown[][]).map((c) => c[1]);
    expect(states).toEqual(['preview-failed']);
    expect(mockMarkPreview).toHaveBeenCalledWith(
      PUBREQ,
      'preview-failed',
      expect.objectContaining({
        buildOnly: true,
        error:
          'review build passed; this environment builds review previews but does not serve them',
      }),
      { requireActivePreview: true }
    );
    expect(mockRecordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'succeeded' })
    );
    // Nothing was published, and no apply Job exists for the replay mark to protect.
    expect((mockMarkPreview.mock.calls[0] as unknown[])[2]).toMatchObject({ sharedServer: false });
    expect(mockRedisDel).toHaveBeenCalledTimes(1);
  });

  it('failure: settled like anywhere else (an automatic retry), without buildOnly', async () => {
    const failed = JSON.stringify({ ...JSON.parse(body()), status: 'Failed' });
    const { req, res } = makeReqRes(failed);
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    const detail = (mockMarkPreview.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect((mockMarkPreview.mock.calls[0] as unknown[])[1]).toBe('preview-retrying');
    expect(detail.buildOnly).toBeUndefined();
  });

  it('off (unset): a success still applies (control for the cases above)', async () => {
    delete mockEnvStore.APPS_REVIEW_BUILD_ONLY;
    const { req, res } = makeReqRes(body());
    await handler(req, res);
    expect(mockTriggerApplyReview).toHaveBeenCalledTimes(1);
  });
});

/**
 * 🔴 THE REVIEW BOOT CHECK (flag `app-blocks-review-boot-check`). An HTTP 200 from the preview
 * proves its files are served, not that the app starts: the trigger case answered 200, was marked
 * `preview-live`, and never sent BLOCK_READY because its `.mjs` modules were served as
 * `application/octet-stream`. With the flag on, the watcher asks the checker before it writes
 * `preview-live`; only an ENFORCED `failed` fails the preview.
 *
 * Driven through the real watcher + the real boot-check service: only the checker's HTTP
 * endpoint (fetch) and the flag value are faked.
 */
describe('settlePublishedReview: the review boot check', () => {
  const HOST = 'review-abc123def4567890.civit.ai';
  const baseDetail = { sha: SHA, host: HOST, url: `https://${HOST}/${SLUG}` };
  const CHECKER = 'http://boot-checker.test';
  const MIME_ERROR =
    'Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "application/octet-stream".';
  const FAILED_BODY = {
    result: 'failed',
    ms: 10012,
    messagesSeen: ['BLOCK_HELLO'],
    consoleErrors: [MIME_ERROR],
    failedRequests: [],
    nonJsModuleResponses: 1,
    blockedScripts: [],
  };
  const PASSED_BODY = {
    result: 'passed',
    ms: 812,
    messagesSeen: ['BLOCK_HELLO', 'BLOCK_READY'],
    consoleErrors: [],
    failedRequests: [],
    nonJsModuleResponses: 0,
    blockedScripts: [],
  };
  // The moderator-facing summary of an enforced failure: no app output in it.
  const ENFORCED_FAILURE_SUMMARY =
    'Review build failed at the boot check (the app never finished loading): a problem in the app. The developer is shown the error.';
  // The author's excerpt: what the check saw.
  const ENFORCED_FAILURE_EXCERPT = [
    'The app loaded but never sent BLOCK_READY within 10s.',
    `First error: ${MIME_ERROR}`,
    'Messages the app sent: BLOCK_HELLO',
  ].join('\n');

  const fetchMock = vi.fn();
  const respond = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  beforeEach(async () => {
    mockEnvStore.APP_BLOCK_BOOT_CHECK_URL = CHECKER;
    // review-session reads the signing secret from process.env.
    vi.stubEnv('NEXTAUTH_SECRET', 'test-nextauth-secret');
    vi.stubGlobal('fetch', fetchMock);
    mockWaitReachable.mockResolvedValue(true);
    mockMarkPreview.mockImplementation((async () => 1) as never);
  });
  afterEach(() => {
    mockFlag.bootCheck = null;
    delete mockEnvStore.APP_BLOCK_BOOT_CHECK_URL;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    vi.clearAllMocks();
    mockMarkPreview.mockImplementation((async () => undefined) as never);
  });

  const run = (onSettled = vi.fn()) =>
    watchDirectPublishedReview({
      publishRequestId: PUBREQ,
      slug: SLUG,
      sha: SHA,
      baseDetail,
      onSettled,
    }).then(() => onSettled);

  /** The states the watcher wrote, in order. */
  const writtenStates = () => mockMarkPreview.mock.calls.map((c) => (c as unknown[])[1]);
  const writtenDetail = (state: string) =>
    (mockMarkPreview.mock.calls.find((c) => (c as unknown[])[1] === state) as unknown[])[2];

  it("🔴 enforce + failed: the app's own build failure (preview-build-failed), never preview-live", async () => {
    mockFlag.bootCheck = 'enforce';
    fetchMock.mockResolvedValue(respond(200, FAILED_BODY));
    const onSettled = await run();

    expect(writtenStates()).toEqual(['preview-build-failed']);
    expect(writtenDetail('preview-build-failed')).toEqual({
      ...baseDetail,
      sharedServer: undefined,
      bootCheck: {
        result: 'failed',
        ms: 10012,
        messagesSeen: ['BLOCK_HELLO'],
        firstError: MIME_ERROR,
        checkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        mode: 'enforce',
      },
      buildFailure: {
        cause: 'app',
        rule: 'boot-check',
        excerpt: ENFORCED_FAILURE_EXCERPT,
        attempt: 1,
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
      error: ENFORCED_FAILURE_SUMMARY,
      retryAt: undefined,
    });
    // No agent review is spent on a request moderators will not see.
    expect(onSettled.mock.calls).toEqual([[PUBREQ, false, { startAgentReview: false }]]);
    // A clean `failed` is a verdict and is never retried.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the checker is asked with the preview URL + a system entry token, the instance id and the review sandbox', async () => {
    mockFlag.bootCheck = 'enforce';
    fetchMock.mockResolvedValue(respond(200, PASSED_BODY));
    await run();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://boot-checker.test/v1/boot-check');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    expect(Object.keys(body).sort()).toEqual(
      ['blockId', 'blockInstanceId', 'sandbox', 'timeoutMs', 'url'].sort()
    );
    expect(body.blockId).toBe('my-app');
    expect(body.blockInstanceId).toBe('page_pubreq_0123456789ABCDEFGHJKMNPQRS');
    expect(body.sandbox).toBe('allow-scripts');
    expect(body.timeoutMs).toBe(10000);
    expect(body.url.startsWith(`https://${HOST}/${SLUG}?mr=`)).toBe(true);
    // The token is the system user's entry token for THIS host.
    const { verifyReviewAccessToken } = await import('~/server/services/blocks/review-session');
    const token = decodeURIComponent(body.url.split('?mr=')[1]);
    expect(verifyReviewAccessToken(token, HOST, { secret: 'test-nextauth-secret' })).toEqual({
      ok: true,
      modUserId: -1,
    });
  });

  it('🔴 shadow + failed: still preview-live, the failure only recorded (mode shadow)', async () => {
    mockFlag.bootCheck = 'shadow';
    fetchMock.mockResolvedValue(respond(200, FAILED_BODY));
    const onSettled = await run();

    expect(writtenStates()).toEqual(['preview-live']);
    expect(writtenDetail('preview-live')).toEqual({
      ...baseDetail,
      sharedServer: undefined,
      bootCheck: {
        result: 'failed',
        ms: 10012,
        messagesSeen: ['BLOCK_HELLO'],
        firstError: MIME_ERROR,
        checkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        mode: 'shadow',
      },
    });
    expect(onSettled.mock.calls).toEqual([[PUBREQ, true]]);
  });

  it('enforce + passed: preview-live with the passed result', async () => {
    mockFlag.bootCheck = 'enforce';
    fetchMock.mockResolvedValue(respond(200, PASSED_BODY));
    await run();
    expect(writtenStates()).toEqual(['preview-live']);
    expect((writtenDetail('preview-live') as { bootCheck: unknown }).bootCheck).toEqual({
      result: 'passed',
      ms: 812,
      messagesSeen: ['BLOCK_HELLO', 'BLOCK_READY'],
      firstError: null,
      checkedAt: expect.any(String),
      mode: 'enforce',
    });
  });

  it('🔴 enforce + checker down (5xx twice): retried once, then preview-live marked unavailable', async () => {
    mockFlag.bootCheck = 'enforce';
    fetchMock.mockResolvedValue(respond(503, { error: 'down' }));
    const onSettled = await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(writtenStates()).toEqual(['preview-live']);
    expect((writtenDetail('preview-live') as { bootCheck: unknown }).bootCheck).toEqual({
      result: 'unavailable',
      ms: null,
      messagesSeen: [],
      firstError: null,
      checkedAt: expect.any(String),
      mode: 'enforce',
    });
    expect(onSettled.mock.calls).toEqual([[PUBREQ, true]]);
  }, 15_000);

  it('enforce + no checker URL configured: no call, preview-live marked unavailable', async () => {
    mockFlag.bootCheck = 'enforce';
    delete mockEnvStore.APP_BLOCK_BOOT_CHECK_URL;
    await run();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writtenStates()).toEqual(['preview-live']);
    expect(
      (writtenDetail('preview-live') as { bootCheck: { result: string } }).bootCheck.result
    ).toBe('unavailable');
  });

  it('flag off (absent): no checker call and the live write is exactly the pre-check detail', async () => {
    mockFlag.bootCheck = null;
    await run();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writtenStates()).toEqual(['preview-live']);
    expect(writtenDetail('preview-live')).toEqual(baseDetail);
    expect('bootCheck' in (writtenDetail('preview-live') as object)).toBe(false);
  });

  it('host never answered: no boot check runs (the existing unreachable failure stands)', async () => {
    mockFlag.bootCheck = 'enforce';
    mockWaitReachable.mockResolvedValueOnce(false);
    await run();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writtenStates()).toEqual(['preview-failed']);
    expect((writtenDetail('preview-failed') as { error: string }).error).toBe(
      DIRECT_UNREACHABLE_ERROR
    );
  });
});

describe('artifact digest of a passed review build (record only, flag app-blocks-artifact-digest)', () => {
  const D1 = `sha256:${'1'.repeat(64)}`;
  const D2 = `sha256:${'2'.repeat(64)}`;
  const OTHER_SHA = 'b'.repeat(40);

  beforeEach(() => {
    mockFlag.enabled = true;
    mockFlag.artifactDigest = true;
    mockSetNx.mockResolvedValue(true);
    mockQueryRaw.mockReset();
    mockQueryRaw.mockResolvedValue([]);
  });
  afterEach(() => {
    mockFlag.artifactDigest = false;
    vi.clearAllMocks();
  });

  const body = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      mode: 'review',
      ts: nowTs(),
      slug: SLUG,
      sha: SHA,
      publishRequestId: PUBREQ,
      imageRef: expectedReviewImageRef(SLUG, SHA),
      status: 'Succeeded',
      artifactDigest: D1,
      ...over,
    });
  const run = async (raw: string) => {
    const { req, res } = makeReqRes(raw);
    await handler(req, res);
    return res;
  };
  const deployingDetail = () =>
    (mockMarkPreview.mock.calls as unknown as unknown[][]).find(
      (c) => c[1] === 'preview-deploying'
    )?.[2] as Record<string, unknown> | undefined;
  /** The digest-store statements: their SQL text and bound values. */
  const digestWrites = () =>
    (mockQueryRaw.mock.calls as unknown as [TemplateStringsArray, ...unknown[]][])
      .filter(([sql]) => sql.join('?').includes('reviewed_artifact_digest'))
      .map(([, ...values]) => values);

  it('stores the digest and the review commit, and starts the bounded history', async () => {
    const res = await run(body());
    expect(res.statusCode).toBe(200);
    // Bound to the request id AND the callback's own slug (a request of another app records nothing).
    expect(digestWrites()).toEqual([[PUBREQ, SLUG, D1, SHA]]);
    expect(deployingDetail()?.buildDigests).toEqual([
      { sha: SHA, digest: D1, at: expect.any(String) },
    ]);
    expect(deployingDetail()).not.toHaveProperty('nondeterministicBuild');
  });

  it('warns when the stored digest of the SAME commit differs (non-deterministic build)', async () => {
    mockQueryRaw.mockResolvedValueOnce([{ digest: D2, sha: SHA }]);
    await run(body());
    expect(deployingDetail()?.nondeterministicBuild).toBe(true);
  });

  it('does not warn when the stored digest belongs to a DIFFERENT commit', async () => {
    mockQueryRaw.mockResolvedValueOnce([{ digest: D2, sha: OTHER_SHA }]);
    await run(body());
    expect(deployingDetail()).not.toHaveProperty('nondeterministicBuild');
  });

  it('warns from the carried history even when nothing was stored before', async () => {
    mockFindUnique.mockResolvedValueOnce({
      deployDetail: JSON.stringify({
        url: 'https://x/y',
        buildDigests: [{ sha: SHA, digest: D2, at: '2026-12-10T00:00:00.000Z' }],
      }),
      status: 'pending',
      deployState: 'preview-building',
    });
    await run(body());
    expect(deployingDetail()?.nondeterministicBuild).toBe(true);
    expect((deployingDetail()?.buildDigests as unknown[]).length).toBe(2);
  });

  it('a malformed digest is ignored: no write, no history, the callback still succeeds', async () => {
    const res = await run(body({ artifactDigest: `sha256:${'Z'.repeat(64)}` }));
    expect(res.statusCode).toBe(200);
    expect(digestWrites()).toEqual([]);
    expect(deployingDetail()).not.toHaveProperty('buildDigests');
  });

  it('a FAILED build records nothing, whatever it sent', async () => {
    await run(body({ status: 'Failed' }));
    expect(digestWrites()).toEqual([]);
  });

  it('flag off: nothing is read or written and the detail is the one written without a digest', async () => {
    mockFlag.artifactDigest = false;
    // Both runs stamp `verifiedAt` from the clock: pin it so the two details are comparable.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T12:00:00.000Z') });
    await run(body());
    const withDigest = deployingDetail();
    expect(digestWrites()).toEqual([]);
    mockMarkPreview.mockClear();
    await run(body({ artifactDigest: undefined }));
    vi.useRealTimers();
    expect(withDigest).toEqual(deployingDetail());
    expect(withDigest).not.toHaveProperty('buildDigests');
  });

  it('columns not migrated yet (42703): the callback succeeds and the history is still kept', async () => {
    mockQueryRaw.mockRejectedValueOnce(
      Object.assign(new Error('column "reviewed_artifact_digest" does not exist'), {
        code: '42703',
      })
    );
    const res = await run(body());
    expect(res.statusCode).toBe(200);
    expect(mockTriggerApplyReview).toHaveBeenCalled();
    expect(deployingDetail()?.buildDigests).toHaveLength(1);
  });
});
