import {
  findingsVerdict,
  growthVerdict,
  identityVerdict,
  type AutoshipApp,
  type AutoshipRow,
  type SubmitAuth,
} from './first-party-autoship.logic';

/**
 * Approve a CivitaiOfficial upgrade without a moderator, when every rule in
 * `first-party-autoship.logic.ts` and the review queue's own fast-lane rule pass. Runs after the
 * agent report and its post-report checks are written (`agent-report-callback`). Never throws:
 * any refusal or error leaves the request pending in the human queue.
 */

export const AUTOSHIP_CLAIM_ACTIVITY = 'publishRequestFirstPartyAutoshipClaim';
export const AUTOSHIP_HOURLY_CAP = 5;
/** One bigint key: the two-int form fails on Postgres when Prisma binds JS numbers as int8. */
const AUTOSHIP_LOCK_KEY = 7_426_100_931;
const SYSTEM_REVIEWER = -1;
export const AUTOSHIP_APPROVAL_NOTES = 'auto:first-party';

export type AutoshipOutcome =
  | { result: 'off' }
  | { result: 'refused'; reason: string }
  | { result: 'capped' }
  | { result: 'approved' }
  | { result: 'error'; reason: string };

type ClaimClient = {
  $transaction<T>(fn: (tx: ClaimTx) => Promise<T>): Promise<T>;
};
type ClaimTx = {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
};

/**
 * The hourly cap, as a claim on Postgres: under one advisory transaction lock, count this hour's
 * claims and insert ours below the cap. A claim counts even if the approve then fails.
 */
export async function claimAutoshipSlot(
  db: ClaimClient,
  details: { publishRequestId: string; slug: string; version: string }
): Promise<'claimed' | 'capped'> {
  const { trackModActivity } = await import('~/server/services/moderator.service');
  return db.$transaction(async (tx) => {
    // $executeRaw: the function returns `void`, which $queryRaw cannot deserialize.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${AUTOSHIP_LOCK_KEY}::bigint)`;
    const rows = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM "ModActivity"
      WHERE activity = ${AUTOSHIP_CLAIM_ACTIVITY} AND "createdAt" > now() - interval '1 hour'`;
    if ((rows[0]?.n ?? AUTOSHIP_HOURLY_CAP) >= AUTOSHIP_HOURLY_CAP) return 'capped';
    await trackModActivity(
      SYSTEM_REVIEWER,
      { entityType: 'publishRequest', activity: AUTOSHIP_CLAIM_ACTIVITY, details },
      tx as never
    );
    return 'claimed';
  });
}

async function alert(title: string, body: string) {
  try {
    const { notifyModAlert } = await import('~/server/common/mod-alert');
    await notifyModAlert(title, body, { noMentions: true });
  } catch {
    // The queue still shows the request; an alert failure changes nothing.
  }
}

export async function maybeAutoApproveFirstParty(
  publishRequestId: string
): Promise<AutoshipOutcome> {
  try {
    const { isFirstPartyAutoshipEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isFirstPartyAutoshipEnabled())) return { result: 'off' };
    return await decideAndApprove(publishRequestId);
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err);
    // eslint-disable-next-line no-console
    console.warn(`[first-party-autoship] error (id=${publishRequestId}): ${reason}`);
    return { result: 'error', reason };
  }
}

async function decideAndApprove(publishRequestId: string): Promise<AutoshipOutcome> {
  const { dbWrite } = await import('~/server/db/client');
  // primary: the report and its checks were written moments ago.
  const row = (await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: {
      status: true,
      slug: true,
      version: true,
      bundleKey: true,
      submittedByUserId: true,
      manifest: true,
      fileSummary: true,
      manifestDiffSummary: true,
      appBlockId: true,
    },
  })) as (AutoshipRow & { appBlockId: string | null }) | null;
  if (!row) return { result: 'refused', reason: 'no such request' };

  // primary: the approve decision reads one consistent state.
  const block = await dbWrite.appBlock.findFirst({
    where: row.appBlockId ? { id: row.appBlockId } : { blockId: row.slug },
    select: {
      status: true,
      approvedScopes: true,
      contentRating: true,
      app: { select: { userId: true } },
    },
  });
  // primary: the live version guards an unattended approve.
  const live = await dbWrite.appBlockPublishRequest.findFirst({
    where: { slug: row.slug, status: 'approved' },
    orderBy: { reviewedAt: 'desc' },
    select: { version: true },
  });
  const app: AutoshipApp | null = block
    ? {
        status: block.status,
        ownerUserId: block.app?.userId ?? null,
        approvedScopes: block.approvedScopes,
        contentRating: block.contentRating,
        liveVersion: live?.version ?? null,
      }
    : null;

  const identity = identityVerdict(row, app);
  if (!identity.ok) return { result: 'refused', reason: identity.reason };

  // primary: a guard on an unattended approve.
  const pendingListingEdit = await dbWrite.appListingPublishRequest.findFirst({
    where: { slug: row.slug, status: 'pending' },
    select: { id: true },
  });
  if (pendingListingEdit) return { result: 'refused', reason: 'a listing revision is pending' };

  const [{ readPendingReviewSignalsFromPrimary }, { reviewRowLane }, { agentReviewDisplay }] =
    await Promise.all([
      import('./publish-request.service'),
      import('~/components/Apps/unifiedReviewRow'),
      import('~/shared/utils/agent-review-findings'),
    ]);
  const signals = await readPendingReviewSignalsFromPrimary(publishRequestId);
  if (!signals || !('agentReview' in signals))
    return { result: 'refused', reason: 'review signals unreadable' };
  const lane = reviewRowLane({
    signals: {
      previewState: signals.previewState,
      previewBootCheck: signals.previewBootCheck,
      agentReview: signals.agentReview,
      sensitiveCount: 0,
    },
    listingEditCheck: null,
    openHoldCount: signals.openHoldCount,
  });
  if (lane.lane !== 'agent-clean')
    return { result: 'refused', reason: `lane ${lane.lane}: ${lane.reasons.join('; ')}` };
  if (signals.buildGate !== 'verified')
    return { result: 'refused', reason: 'review build not verified' };
  const display = agentReviewDisplay(signals.agentReview ?? null);
  const findings = findingsVerdict(display.counts ?? null, display.scopeFlags);
  if (!findings.ok) return { result: 'refused', reason: findings.reason };

  const growth = growthVerdict(row, app as AutoshipApp);
  if (!growth.ok) return { result: 'refused', reason: growth.reason };

  // The live listing's media split, carried forward as it is; unreadable → a moderator decides.
  // primary: a guard on an unattended approve.
  const listing = await dbWrite.appListing.findFirst({
    where: { slug: row.slug, kind: 'onsite', revisionOfId: null },
    select: { id: true },
  });
  if (!listing) return { result: 'refused', reason: 'no on-site listing' };
  const { readListingMediaSplitState } = await import('./listing-media-split.service');
  const split = await readListingMediaSplitState(dbWrite, listing.id);
  if (split === null) return { result: 'refused', reason: 'media split unreadable' };

  const what = `${row.slug} ${row.version}`;
  let claim: 'claimed' | 'capped';
  try {
    claim = await claimAutoshipSlot(dbWrite as unknown as ClaimClient, {
      publishRequestId,
      slug: row.slug,
      version: row.version,
    });
  } catch (err) {
    await alert(
      'Official app auto-approve: queued (claim failed)',
      `${what} (${publishRequestId}) waits for a moderator.`
    );
    throw err;
  }
  if (claim === 'capped') {
    await alert(
      'Official app auto-approve: queued (hourly cap)',
      `${what} (${publishRequestId}) waits for a moderator.`
    );
    return { result: 'capped' };
  }

  const impersonatedBy = (row.fileSummary as { submitAuth: SubmitAuth }).submitAuth
    .impersonatedBy as number;
  await alert(
    'Official app auto-approve: starting',
    `${what} (${publishRequestId}), submitted by moderator ${impersonatedBy} as CivitaiOfficial. A missing "done" alert means the approve stopped part-way.`
  );
  const { approveRequest } = await import('./publish-request.service');
  try {
    await approveRequest({
      publishRequestId,
      reviewerUserId: SYSTEM_REVIEWER,
      approvalNotes: AUTOSHIP_APPROVAL_NOTES,
      mediaSplit: split ? 'split' : 'rate-mature',
      agentReviewRequired: true,
      firstPartyAutoship: { impersonatedBy, version: row.version },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err);
    await alert(
      'Official app auto-approve: refused at approve',
      `${what} (${publishRequestId}): ${reason}`
    );
    throw err;
  }
  await alert('Official app auto-approve: done', `${what} (${publishRequestId}) is approved.`);
  return { result: 'approved' };
}
