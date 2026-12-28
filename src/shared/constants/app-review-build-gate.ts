/**
 * THE BUILD GATE for a PENDING app publish request: whether its review build has passed, and so
 * whether a moderator may see it in the queue and approve it.
 *
 * 🔴 ONE PREDICATE, TWO SPELLINGS, BOTH HERE. {@link reviewBuildGateOf} is the rule; the queue's
 * database filter ({@link MODERATOR_VISIBLE_PENDING_WHERE}) is the same rule written as a query,
 * and `review-build-gate.rules.test.ts` checks they agree on every state (the SQL form below too). Every approve path
 * calls `approveRequest`, which refuses unless {@link isReviewBuildVerified}. Nothing else
 * decides it.
 *
 * NO NEW REQUEST STATUS AND NO MIGRATION. The request stays `status='pending'` (so the
 * one-pending-per-slug index, withdraw and the draft listing behave exactly as before) and the
 * gate is read from the two columns the review preview already uses: `deploy_state` (a text
 * column with no constraint, so the two new `preview-*` values need no schema change) and the JSON
 * `deploy_detail`.
 *
 * VERIFIED survives what a moderator does to the preview afterwards. A request's source is fixed
 * (its bundle, or its pushed commit), so once a review build of it has passed, that stays true:
 * the build callback writes `verifiedSha` (the commit the review build built) into the detail,
 * and the writers a verified request can meet carry it (a rebuild claim, a teardown, a slot
 * release, a failed deploy, the preview expiring). A reset-to-pending clone of a version whose
 * production build went live starts verified by that build. The writers of the automatic path
 * (queue hand-back, deferral) only ever see unverified requests.
 */

/** The `deploy_detail` fragment of a request whose review build passed. */
export const REVIEW_BUILD_VERIFIED_DETAIL_MARK = '"verifiedSha":"';

/**
 * The `deploy_detail` fragment a build-only environment (PR previews) writes for a PASSED review
 * build that it records but does not serve. Also proof the build passed.
 */
export const REVIEW_BUILD_ONLY_DETAIL_MARK = '"buildOnly":true';

/**
 * The `deploy_detail` fragment of a request whose automatic review build is waiting for the
 * author's daily automatic-build allowance (or for the counter to be readable again).
 */
export const REVIEW_BUILD_DEFERRED_DETAIL_MARK = '"deferredUntil":"';

/**
 * Where a pending request stands:
 * - `verified`: its review build passed. Reviewable and approvable.
 * - `verifying`: its review build is queued, running, waiting for an automatic retry, or waiting
 *   for the author's daily allowance. Hidden from the moderator queue; nobody is alerted.
 * - `build-failed`: the APP's own build failed. The author is shown the error; the request is
 *   not in the moderator queue and is not a rejection.
 * - `needs-attention`: the build could not be checked for a reason that is not the author's
 *   (platform trouble after the automatic retries, or a failure recorded before this gate
 *   existed). In the moderator queue so it is not stranded; approve stays refused until a
 *   moderator rebuilds it and the build passes.
 * - `awaiting-build`: no review build has run and none will start on its own (automatic builds
 *   are switched off, or a moderator dismissed the preview before it passed). In the moderator
 *   queue; approve stays refused until a moderator starts a build and it passes.
 */
export type ReviewBuildGate =
  | 'verified'
  | 'verifying'
  | 'build-failed'
  | 'needs-attention'
  | 'awaiting-build';

/** The gates a moderator's default queue shows. The rest are only behind its filter. */
export const MODERATOR_VISIBLE_GATES: readonly ReviewBuildGate[] = [
  'verified',
  'needs-attention',
  'awaiting-build',
];

/** States only ever written after a review build passed (see review-build-callback). */
const BUILD_PASSED_STATES = ['preview-deploying', 'preview-live'] as const;

/** States in which the review build is still on its way. */
const VERIFYING_STATES = ['preview-queued', 'preview-building', 'preview-retrying'] as const;

/** The fields of a parsed preview detail the gate reads. */
export type ReviewBuildGateDetail = {
  verifiedSha?: unknown;
  buildOnly?: unknown;
  deferredUntil?: unknown;
};

const SHA_RE = /^[0-9a-f]{40}$/;

/** Parse a stored `deploy_detail`, tolerating anything (a legacy plain string reads as `{}`). */
export function parseGateDetail(raw: string | null | undefined): ReviewBuildGateDetail {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ReviewBuildGateDetail)
      : {};
  } catch {
    return {};
  }
}

/**
 * THE RULE. `deployState` and the parsed `detail` of a PENDING request → its gate. (A request
 * that is not pending has been decided; this is not asked of it.)
 */
export function reviewBuildGateOf(
  deployState: string | null | undefined,
  detail: ReviewBuildGateDetail | null | undefined
): ReviewBuildGate {
  const d = detail ?? {};
  // A passed build, whatever happened to the preview since.
  if (typeof d.verifiedSha === 'string' && SHA_RE.test(d.verifiedSha)) return 'verified';
  if (d.buildOnly === true) return 'verified';
  if ((BUILD_PASSED_STATES as readonly string[]).includes(deployState ?? '')) return 'verified';
  if ((VERIFYING_STATES as readonly string[]).includes(deployState ?? '')) return 'verifying';
  if (deployState === 'preview-build-failed') return 'build-failed';
  if (deployState == null) {
    return typeof d.deferredUntil === 'string' ? 'verifying' : 'awaiting-build';
  }
  // `preview-failed` without a recorded pass, and any value this build does not know: never
  // hidden (fail toward a moderator seeing it), never approvable.
  return 'needs-attention';
}

/** The gate from the two stored columns. */
export function reviewBuildGateOfRow(row: {
  deployState: string | null | undefined;
  deployDetail: string | null | undefined;
}): ReviewBuildGate {
  return reviewBuildGateOf(row.deployState, parseGateDetail(row.deployDetail));
}

/** May this pending request be approved? Only once its review build passed. */
export function isReviewBuildVerified(row: {
  deployState: string | null | undefined;
  deployDetail: string | null | undefined;
}): boolean {
  return reviewBuildGateOfRow(row) === 'verified';
}

/**
 * {@link MODERATOR_VISIBLE_GATES} as a query on `app_block_publish_requests` (AND it with
 * `status: 'pending'`). Reads only the two columns and the detail marks above; the detail is a
 * JSON string, and a JSON string value can never contain an unescaped `"`, so no text the app
 * controls (a build-log excerpt) can spell a mark.
 */
export const MODERATOR_VISIBLE_PENDING_WHERE = {
  OR: [
    { deployDetail: { contains: REVIEW_BUILD_VERIFIED_DETAIL_MARK } },
    { deployDetail: { contains: REVIEW_BUILD_ONLY_DETAIL_MARK } },
    { deployState: { in: [...BUILD_PASSED_STATES, 'preview-failed'] } },
    // An unknown stored value reads as needs-attention, so it is shown too.
    {
      deployState: {
        notIn: [
          ...BUILD_PASSED_STATES,
          'preview-failed',
          ...VERIFYING_STATES,
          'preview-build-failed',
        ],
      },
    },
    {
      deployState: null,
      OR: [
        { deployDetail: null },
        { NOT: { deployDetail: { contains: REVIEW_BUILD_DEFERRED_DETAIL_MARK } } },
      ],
    },
  ],
};

/**
 * The complement: what the moderator queue's "still checking or failed" filter lists. Spelled out
 * rather than `NOT` of the above: SQL's NOT of a clause that reads a NULL detail is NULL, not true,
 * so a negated OR would silently drop rows. Every clause here names the NULL case itself.
 */
export const MODERATOR_HIDDEN_PENDING_WHERE = {
  AND: [
    {
      OR: [
        { deployDetail: null },
        { NOT: { deployDetail: { contains: REVIEW_BUILD_VERIFIED_DETAIL_MARK } } },
      ],
    },
    {
      OR: [
        { deployDetail: null },
        { NOT: { deployDetail: { contains: REVIEW_BUILD_ONLY_DETAIL_MARK } } },
      ],
    },
    {
      OR: [
        { deployState: { in: [...VERIFYING_STATES, 'preview-build-failed'] } },
        { deployState: null, deployDetail: { contains: REVIEW_BUILD_DEFERRED_DETAIL_MARK } },
      ],
    },
  ],
};

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/**
 * {@link MODERATOR_VISIBLE_PENDING_WHERE} as raw SQL over `app_block_publish_requests`, for the
 * readers that do not go through Prisma (the publish-queue metric behind the "nobody is working
 * the queue" alert). AND it with `status = 'pending'`. Every NULL case is named, as in the Prisma
 * form; the rules test runs both against the same rows. The marks and states are constants with no
 * `'`, `%` or `_`, so they embed safely in LIKE.
 */
export const MODERATOR_VISIBLE_PENDING_SQL = `(
  deploy_detail LIKE '%${REVIEW_BUILD_VERIFIED_DETAIL_MARK}%'
  OR deploy_detail LIKE '%${REVIEW_BUILD_ONLY_DETAIL_MARK}%'
  OR deploy_state IN (${sqlList([...BUILD_PASSED_STATES, 'preview-failed'])})
  OR deploy_state NOT IN (${sqlList([
    ...BUILD_PASSED_STATES,
    'preview-failed',
    ...VERIFYING_STATES,
    'preview-build-failed',
  ])})
  OR (deploy_state IS NULL
      AND (deploy_detail IS NULL OR deploy_detail NOT LIKE '%${REVIEW_BUILD_DEFERRED_DETAIL_MARK}%'))
)`;

/** Words for each gate, as a moderator reads them. */
export const REVIEW_BUILD_GATE_LABELS: Record<ReviewBuildGate, string> = {
  verified: 'Build passed',
  verifying: 'Checking build',
  'build-failed': 'Build failed (app)',
  'needs-attention': 'Build not checked',
  'awaiting-build': 'Not built yet',
};

/** Why Approve is refused, shown on the review page and returned by the server. */
export function reviewBuildApproveRefusal(gate: ReviewBuildGate): string {
  switch (gate) {
    case 'verified':
      return '';
    case 'verifying':
      return "Cannot approve yet: this version's build check is still running. It appears in the queue once it passes.";
    case 'build-failed':
      return "Cannot approve: this version's build failed because of a problem in the app. The developer has been shown the error and needs to submit a fixed version.";
    case 'needs-attention':
      return "Cannot approve yet: this version's build could not be checked (a build problem on our side, or a failure from before build checks). Rebuild the preview; approve is available once the build passes.";
    case 'awaiting-build':
      return 'Cannot approve yet: this version has not been built. Start the preview; approve is available once the build passes.';
  }
}
