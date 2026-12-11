import {
  autoshipDecision,
  identityVerdict,
  parseAutoshipActors,
  type AutoshipApp,
  type AutoshipInputs,
  type AutoshipRow,
  type Refusal,
  type SubmitAuth,
} from './first-party-autoship.logic';
import type { PrismaClient } from '@prisma/client';
import type { ApproveRequestParams } from './publish-request.service';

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
  | { result: 'approved-no-deploy'; reason: string }
  | { result: 'held'; holdIds: number[] }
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

/** What the decision reads and does outside this module; tests pass their own. */
export type AutoshipDeps = {
  brakeOn(): Promise<boolean>;
  /** The decision's inputs, or a refusal found while reading them. */
  gather(publishRequestId: string): Promise<AutoshipInputs | Refusal>;
  claim(details: {
    publishRequestId: string;
    slug: string;
    version: string;
  }): Promise<'claimed' | 'capped'>;
  approve(params: ApproveRequestParams): Promise<{ lateHoldIds?: number[]; liveNote?: string }>;
  /** The request's status and reviewer, read from primary after a failed approve; null when it
   *  cannot be read. */
  statusAfterFailure(
    publishRequestId: string
  ): Promise<{ status: string; reviewedByUserId: number | null } | null>;
  alert(title: string, body: string): Promise<void>;
};

const defaultDeps: AutoshipDeps = {
  async brakeOn() {
    const { isFirstPartyAutoshipEnabled } = await import('~/server/services/app-blocks-flag');
    return isFirstPartyAutoshipEnabled();
  },
  gather: gatherAutoshipInputs,
  async claim(details) {
    const { dbWrite } = await import('~/server/db/client');
    return claimAutoshipSlot(dbWrite as unknown as ClaimClient, details);
  },
  async approve(params) {
    const { approveRequest } = await import('./publish-request.service');
    return approveRequest(params);
  },
  async statusAfterFailure(publishRequestId) {
    try {
      const { dbWrite } = await import('~/server/db/client');
      // primary: the approve that just failed may have committed.
      const row = await dbWrite.appBlockPublishRequest.findUnique({
        where: { id: publishRequestId },
        select: { status: true, reviewedByUserId: true },
      });
      return row ?? null;
    } catch {
      return null;
    }
  },
  alert,
};

/**
 * Approve a CivitaiOfficial upgrade without a moderator, when every rule in
 * `first-party-autoship.logic.ts` and the review queue's own fast-lane rule pass. Never throws.
 * A refusal, the hourly cap or an error before the approve commits leaves the request pending in
 * the human queue. A hold placed during the approve leaves it pending with the app suspended; an
 * approve that commits but cannot start its build stays approved, undeployed. Both are alerted.
 */
export async function maybeAutoApproveFirstParty(
  publishRequestId: string,
  deps: AutoshipDeps = defaultDeps
): Promise<AutoshipOutcome> {
  try {
    if (!(await deps.brakeOn())) return { result: 'off' };
    return await decideAndApprove(publishRequestId, deps);
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err);
    // eslint-disable-next-line no-console
    console.warn(`[first-party-autoship] error (id=${publishRequestId}): ${reason}`);
    return { result: 'error', reason };
  }
}

type SubjectDb = {
  appBlockPublishRequest: Pick<PrismaClient['appBlockPublishRequest'], 'findUnique' | 'findMany'>;
  appBlock: Pick<PrismaClient['appBlock'], 'findFirst'>;
};

/** The request and the live app it upgrades, read from `db`. */
export async function readAutoshipSubject(
  db: SubjectDb,
  publishRequestId: string
): Promise<{ row: AutoshipRow; app: AutoshipApp | null } | null> {
  const row = (await db.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: {
      status: true,
      slug: true,
      version: true,
      bundleKey: true,
      submittedByUserId: true,
      manifest: true,
      fileSummary: true,
      appBlockId: true,
    },
  })) as (Omit<AutoshipRow, 'manifestDiffSummary'> & { appBlockId: string | null }) | null;
  if (!row) return null;

  const block = await db.appBlock.findFirst({
    where: row.appBlockId ? { id: row.appBlockId } : { blockId: row.slug },
    select: {
      status: true,
      approvedScopes: true,
      contentRating: true,
      manifest: true,
      app: { select: { userId: true } },
    },
  });
  const approved = await db.appBlockPublishRequest.findMany({
    where: { slug: row.slug, status: 'approved' },
    select: { version: true, manifest: true },
  });
  const { highestApproved } = await import('./app-platform-update-submit.plan');
  const highest = highestApproved(approved.map((r) => r.version)) ?? null;
  const baseline = approved.find((r) => r.version === highest)?.manifest;
  // Diffed now, not the summary stored at submit: that one was taken from a replica against
  // whatever was approved then, and a later approve may have removed a field this re-adds. The
  // live manifest is diffed too: a moderator can approve a lower version than the highest.
  const { computeManifestDiff } = await import('./publish-request.service');
  const diffAgainst = (base: unknown) =>
    isObject(row.manifest) && isObject(base) ? computeManifestDiff(row.manifest, base) : null;
  const manifestDiffSummary = diffAgainst(baseline);
  const app: AutoshipApp | null = block
    ? {
        status: block.status,
        ownerUserId: block.app?.userId ?? null,
        approvedScopes: block.approvedScopes,
        contentRating: block.contentRating,
        highestApprovedVersion: highest,
        liveManifestDiff: diffAgainst(block.manifest),
      }
    : null;
  return { row: { ...row, manifestDiffSummary }, app };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function gatherAutoshipInputs(publishRequestId: string): Promise<AutoshipInputs | Refusal> {
  const { dbWrite } = await import('~/server/db/client');
  // primary: the report and its checks were written moments ago, and this guards an unattended approve.
  const subject = await readAutoshipSubject(dbWrite, publishRequestId);
  if (!subject) return { ok: false, reason: 'no such request' };
  const { row, app } = subject;
  const { env } = await import('~/env/server');
  const actors = parseAutoshipActors(env.FIRST_PARTY_AUTOSHIP_ACTORS);
  if (actors.error)
    // eslint-disable-next-line no-console
    console.error(`[first-party-autoship] FIRST_PARTY_AUTOSHIP_ACTORS ignored: ${actors.error}`);
  // Most callbacks are not official upgrades: refuse before the remaining reads.
  const identity = identityVerdict(row, app, actors.ids);
  if (!identity.ok) return identity;
  const { impersonatedBy } = (row.fileSummary as { submitAuth: { impersonatedBy: number } })
    .submitAuth;
  const { isStaffActAsStillAllowed } = await import('./staff-act-as.service');
  const actAsStillAllowed = await isStaffActAsStillAllowed(impersonatedBy, row.submittedByUserId);

  // primary: a guard on an unattended approve.
  const pendingListingEdit = await dbWrite.appListingPublishRequest.findFirst({
    where: { slug: row.slug, status: 'pending' },
    select: { id: true },
  });
  const { readPendingReviewSignalsFromPrimary, reviewRepoHoldsRequestBundle } = await import(
    './publish-request.service'
  );
  const [signals, reviewTreeMatchesBundle] = await Promise.all([
    readPendingReviewSignalsFromPrimary(publishRequestId),
    reviewRepoHoldsRequestBundle(row),
  ]);
  // primary: a guard on an unattended approve.
  const listing = await dbWrite.appListing.findFirst({
    where: { slug: row.slug, kind: 'onsite', revisionOfId: null },
    select: { id: true },
  });
  const { readListingMediaSplitState } = await import('./listing-media-split.service');
  const mediaSplit = listing ? await readListingMediaSplitState(dbWrite, listing.id) : 'no-listing';

  return {
    row,
    app,
    actors: actors.ids,
    actAsStillAllowed,
    reviewTreeMatchesBundle,
    pendingListingRevision: !!pendingListingEdit,
    signals: signals && 'agentReview' in signals ? signals : null,
    mediaSplit,
  };
}

async function decideAndApprove(
  publishRequestId: string,
  deps: AutoshipDeps
): Promise<AutoshipOutcome> {
  const input = await deps.gather(publishRequestId);
  if ('ok' in input) return { result: 'refused', reason: input.reason };
  const decision = autoshipDecision(input);
  if (!decision.ok) return { result: 'refused', reason: decision.reason };
  const { row } = input;

  const what = `${row.slug} ${row.version}`;
  let claim: 'claimed' | 'capped';
  try {
    claim = await deps.claim({ publishRequestId, slug: row.slug, version: row.version });
  } catch (err) {
    await deps.alert(
      'Official app auto-approve: queued (claim failed)',
      `${what} (${publishRequestId}) waits for a moderator.`
    );
    throw err;
  }
  if (claim === 'capped') {
    await deps.alert(
      'Official app auto-approve: queued (hourly cap)',
      `${what} (${publishRequestId}) waits for a moderator.`
    );
    return { result: 'capped' };
  }

  const impersonatedBy = (row.fileSummary as { submitAuth: SubmitAuth }).submitAuth
    .impersonatedBy as number;
  await deps.alert(
    'Official app auto-approve: starting',
    `${what} (${publishRequestId}), submitted by moderator ${impersonatedBy} as CivitaiOfficial. If no "done", "held" or failure alert follows, the approve stopped part-way.`
  );
  let result: Awaited<ReturnType<AutoshipDeps['approve']>>;
  try {
    // As the system reviewer, with the agent-review gate on.
    result = await deps.approve({
      publishRequestId,
      mediaSplit: decision.mediaSplit,
      firstPartyAutoship: { impersonatedBy, version: row.version },
      reviewerUserId: SYSTEM_REVIEWER,
      approvalNotes: AUTOSHIP_APPROVAL_NOTES,
      agentReviewRequired: true,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err);
    // The approve can throw after its commit (the build trigger), so the status says which.
    const after = await deps.statusAfterFailure(publishRequestId);
    if (after?.status === 'approved' && after.reviewedByUserId !== SYSTEM_REVIEWER) {
      await deps.alert(
        'Official app auto-approve: approved by a moderator meanwhile',
        `${what} (${publishRequestId}) was approved by moderator ${after.reviewedByUserId}; nothing to do.`
      );
      return { result: 'refused', reason: 'approved by a moderator meanwhile' };
    }
    if (after?.status === 'approved') {
      await deps.alert(
        'Official app auto-approve: approved, deploy did not start',
        `${what} (${publishRequestId}) is approved but will not go live until the build is re-triggered: ${reason}`
      );
      return { result: 'approved-no-deploy', reason };
    }
    await deps.alert(
      after
        ? 'Official app auto-approve: refused at approve'
        : 'Official app auto-approve: failed, status unknown',
      `${what} (${publishRequestId}): ${reason}${
        after ? '' : ' Check whether the request is still pending.'
      }`
    );
    throw err;
  }
  if (result.lateHoldIds?.length) {
    await deps.alert(
      'Official app auto-approve: held',
      `${what} (${publishRequestId}) was held during the approve and did not deploy; a moderator clears the hold.${
        result.liveNote ? ` ${result.liveNote}` : ''
      }`
    );
    return { result: 'held', holdIds: result.lateHoldIds };
  }
  await deps.alert('Official app auto-approve: done', `${what} (${publishRequestId}) is approved.`);
  return { result: 'approved' };
}
