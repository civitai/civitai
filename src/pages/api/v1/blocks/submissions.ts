import type { Logger } from '@civitai/next-axiom';
import { replacedByOf } from '~/shared/utils/publish-request-replaced';
import { withAxiom } from '@civitai/next-axiom';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { SessionUser } from '~/types/session';
import * as z from 'zod';
import { authenticateRequestBearer } from '~/server/auth/api-key-auth-throttle';
import { recordPersonalApiKeyAuthentication } from '~/server/auth/api-key-client-signals';
import { dbRead } from '~/server/db/client';
import type { ListingActionsRunSource } from '~/server/schema/blocks/app-listing-read.schema';
import {
  publicActionsRunSource,
  readActionsRunSourcesForRender,
} from '~/server/services/blocks/actions-run-source.service';
import { sysRedis, REDIS_SYS_KEYS } from '~/server/redis/client';
import {
  isAppBlocksArtifactDigestEnabled,
  isAppBlocksAuthorEnabled,
  isAppBlocksEnabled,
} from '~/server/services/app-blocks-flag';
import { readArtifactDigests } from '~/server/services/blocks/artifact-digest.service';
import { isApprovedAndServing } from '~/shared/constants/app-block-deploy.constants';
import { respondUnlessAppBlocksAuthorCredential } from '~/server/utils/require-full-scope-session';
import { APPS_RESTRICTED_MESSAGE } from '~/shared/constants/app-submit.constants';
import {
  appRateLimitMeta,
  retryAfterSecondsOf,
  sendAppRateLimited,
} from '~/server/utils/app-rate-limit';
import { resolveUserAppLimit } from '~/server/services/blocks/user-app-caps.service';
import { redactDeployDetailForAuthor } from '~/shared/utils/review-boot-check';
import { reviewBuildAuthorView } from '~/shared/utils/review-build-author-view';

type AxiomAPIRequest = NextApiRequest & { log: Logger };

/**
 * GET /api/v1/blocks/submissions
 *
 * TOKEN-AUTHENTICATED, SELF-SCOPED read of the caller's own App-Block publish
 * (submission) requests — review status + Phase-2 deploy lifecycle. This is the
 * server-side surface that unblocks a future `civitai app status` CLI command:
 * a developer who submitted via `civitai app submit`
 * (`POST /api/v1/blocks/submit-version`) can now poll the review/deploy state of
 * THEIR OWN submissions with the SAME token.
 *
 * Today that data lives ONLY behind `blocks.listMyPublishRequests`, a
 * `moderatorProcedure` reachable from a logged-in mod browser but NOT from a
 * headless CLI carrying only a bearer token. This route returns the SAME useful
 * fields, but as a CLI-friendly REST GET and HARD-FILTERED to the caller.
 *
 * ## Auth — mirrors `POST /api/v1/blocks/submit-version` EXACTLY, so the token
 *    that submitted can read status:
 *   - `Authorization: Bearer <token>` resolved via `getSessionFromBearerToken`
 *     (the same helper backing all `/api/v1/*` REST auth) — NO new key system.
 *   - ONLY the `civitai login` OAuth token (the first-party `civitai-cli` client,
 *     carrying `TokenScope.AppBlocksSubmit`) passes the credential gate
 *     (`appBlocksAuthorCredentialRefusal`, the same rule submit-version uses). A
 *     personal API key of any scope, Full included, and any other OAuth client's
 *     token → 403.
 *   - MOD-ONLY pre-GA (`isAppBlocksEnabled({ user })` + `user.isModerator`,
 *     not banned) — identical posture to submit-version + dev-token. RELAX in
 *     lockstep with the rest of App Blocks at GA, not unilaterally.
 *
 * ## Self-scoping — the security crux
 * Rows are filtered STRICTLY to `submittedByUserId === user.id` (the
 * authenticated caller). There is NO request input that can widen this: the
 * optional `id` / `blockId` query params only NARROW the already-self-scoped set
 * (and an `id` / `blockId` the caller doesn't own resolves to 404, never another
 * user's row). A developer can only ever see their own submissions.
 *
 * ## Why no CSRF / Origin guard (same reasoning as submit-version)
 * Bearer-authed: the credential rides an `Authorization` header a cross-site
 * form can't set and the browser never attaches automatically — no ambient
 * authority, so the Origin guard is intentionally omitted (it would also break
 * the headless CLI, which sends no Origin).
 */
export const config = {
  api: {
    // No request body is read (GET); cap small anyway so a determined caller
    // can't push parse pressure on a stray body.
    bodyParser: { sizeLimit: '8kb' },
  },
};

// A read is cheap; allow generous polling for `civitai app status` while still
// bounding abuse. Per-user fixed window, fail-closed on a malformed limiter.
// The window; the limit is the registry's `apps.listing-submissions`, resolved per user (its code default is 60).
const RATE_LIMIT = { windowSeconds: 60 } as const;

// Mirror listMyPublishRequests' page size.
const MAX_ROWS = 100;

const APPS_DOMAIN_FALLBACK = 'civit.ai';

const querySchema = z.object({
  // OPTIONAL single-submission filter by publish-request id (`pubreq_<ULID>`).
  // NARROWS the already-self-scoped set — never widens it. Not-found / not-owned
  // → 404 (no ownership oracle), exactly like dev-token.
  id: z.string().min(1).max(128).optional(),
  // OPTIONAL filter to a single app's submissions by its slug (block_id). Also
  // strictly within the caller's own rows.
  blockId: z.string().min(1).max(128).optional(),
});

function clientIp(req: NextApiRequest): string {
  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : xff?.split(',')[0];
  return (first ?? req.socket?.remoteAddress ?? 'unknown').trim();
}

/** Single query-param value (Next gives `string | string[] | undefined`). */
function firstQuery(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

type SubmissionRow = {
  id: string;
  appBlockId: string | null;
  slug: string;
  version: string;
  status: string;
  rejectionReason: string | null;
  approvalNotes: string | null;
  deployState: string | null;
  deployDetail: string | null;
  deployUpdatedAt: Date | null;
  sourceCommit: string | null;
  sourceDirty: boolean | null;
  submittedAt: Date;
  reviewedAt: Date | null;
  updatedAt: Date;
  /** Read for its replaced marker only (`replacedByOf`); never returned. */
  fileSummary: unknown;
};

/**
 * The recorded Actions run of each row, filtered by `publicActionsRunSource`, the SAME rule the
 * public store page uses: public repositories only, tag refs only, shape-checked. One predicate
 * for "may this run be shown", so the CLI can never print a run the store page would hide.
 * Never throws (the read degrades to "none recorded").
 */
async function readActionsRunSources(
  ids: readonly string[]
): Promise<Map<string, ListingActionsRunSource>> {
  const out = new Map<string, ListingActionsRunSource>();
  const runs = await readActionsRunSourcesForRender(dbRead, ids);
  for (const [id, run] of runs) {
    const shown = publicActionsRunSource(run);
    if (shown) out.set(id, shown);
  }
  return out;
}

/**
 * The approved-digest shadow of each APPROVED row (flag `app-blocks-artifact-digest`): the reviewed
 * digest approve saw, non-binding. id → digest, only for rows that have one. Empty when the flag is off; never throws (the read degrades to "none").
 */
async function readApprovedArtifactDigests(ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    if (ids.length === 0 || !(await isAppBlocksArtifactDigestEnabled())) return out;
    for (const [id, d] of await readArtifactDigests(dbRead, ids)) {
      if (d.approvedShadow) out.set(id, d.approvedShadow);
    }
  } catch {
    // a digest never takes the status read down
  }
  return out;
}

/**
 * Shape one DB row into the safe, CLI-friendly response. NO internal-only
 * columns (bundleKey/bundleSha256/forgejoCommitSha/manifest/file diffs/reviewer
 * id), and never another user's data (rows are self-scoped at the query).
 *
 * `liveUrl` is the `https://<slug>.civit.ai/` surface, surfaced ONLY once the app
 * is actually serving — `isApprovedAndServing`, the SHARED predicate (and shared
 * staleness/epoch constants) the owner-facing UI reasons with.
 *
 * 🔴 It is NOT "approved && deployState != 'failed'". A STRANDED approval (the
 * build never fired, so deploy_state stayed null) would otherwise hand
 * `civitai app status` a working-looking `liveUrl` for an app that 404s — the
 * exact invisible failure this feature exists to remove, re-created on the CLI
 * surface. The predicate still returns true for a LEGACY null state (approved
 * before deploy-state tracking existed, or carrying a recorded transition), so
 * pre-feature rows that genuinely deployed keep their URL.
 */
function shapeRow(
  row: SubmissionRow,
  appsDomain: string,
  actionsRunSource: ListingActionsRunSource | null,
  approvedArtifactDigests: Map<string, string> | null = null
) {
  const isLive = isApprovedAndServing(row);
  const approvedArtifactDigest = approvedArtifactDigests?.get(row.id);
  return {
    // The digest of the built output approved for this version (the non-binding shadow:
    // `~/shared/utils/app-artifact-digest`). Present only while the `app-blocks-artifact-digest`
    // flag is on and one was recorded, so the response is otherwise exactly what it was. It lets an
    // author check that what is serving is what was reviewed; nothing is enforced on it yet.
    ...(approvedArtifactDigest ? { approvedArtifactDigest } : {}),
    id: row.id,
    blockId: row.slug, // the app slug == `block_id` that builds <slug>.civit.ai
    appBlockId: row.appBlockId,
    version: row.version,
    status: row.status, // 'pending' | 'approved' | 'rejected' | 'withdrawn'
    // A `withdrawn` version its author replaced by submitting a newer one while it waited for
    // review: `{ publishRequestId, version }` of that newer one. Null otherwise.
    replacedBy: row.status === 'withdrawn' ? replacedByOf(row.fileSummary) : null,
    rejectionReason: row.rejectionReason,
    approvalNotes: row.approvalNotes,
    // Approved rows: null | 'building' | 'deploying' | 'live' | 'failed'. A PENDING row carries its
    // review preview instead: 'preview-building' | 'preview-deploying' | 'preview-live' |
    // 'preview-failed', with `deployDetail` the preview's JSON detail: on 'preview-failed' its
    // `error` is the reason, and `bootCheck` is present when a review boot check ran.
    // 🔴 `bootCheck` is the AUTHOR VIEW (a fixed reason, never the app's own output), through
    // the one author-facing redaction (`redactDeployDetailForAuthor`).
    deployState: row.deployState,
    deployDetail: redactDeployDetailForAuthor(row.deployDetail),
    deployUpdatedAt: row.deployUpdatedAt ? row.deployUpdatedAt.toISOString() : null,
    // A PENDING row's build check (the build gate), as the author is told it everywhere:
    // `state` checking | passed | failed, a headline and guidance, and — only when the app's own
    // build failed — the failed step and the redacted build-log excerpt. Null when not pending.
    reviewBuild: reviewBuildAuthorView(row),
    // #4059 build provenance — the submitting CLIENT'S OWN CLAIM about the tree
    // the bundle was built from, echoed back unverified. The server never
    // confirmed the bundle was built from `sourceCommit`, so a consumer must not
    // render either of these as an attestation.
    //
    // 🔴 NULL IS NOT FALSE, and both are passed through raw for exactly that
    // reason. `sourceDirty: null` means UNKNOWN (a pre-#4059 row, or a client
    // that sent nothing); `sourceDirty: false` means the client asserted the tree
    // was CLEAN. Coercing null to false would turn "nobody looked" into "someone
    // looked and it was clean" — the opposite of what this feature is for. Do not
    // add a `?? false` here or in any consumer.
    //
    // Deliberately NOT `forgejoCommitSha`, which stays off this projection with
    // the rest of the internal-only columns: that is a server-side sha in the
    // platform's own repo, not the author's.
    sourceCommit: row.sourceCommit,
    sourceDirty: row.sourceDirty,
    // The GitHub Actions run that sent this submit, from a token GitHub signed: a DIFFERENT
    // trust level from the client claim above, so never aliased with it or defaulted from it.
    // It says which RUN submitted, not what the bundle was built from, so a consumer may only
    // word it "Submitted by a GitHub Actions run of <repository> @ <tag> (<sha>)", never
    // "verified". Null when no run was recorded, the repository was not public at the time of
    // the run, the stored ref is not a tag, or the columns are not readable here (see
    // `actions-run-source.service.ts`).
    actionsRunSource,
    submittedAt: row.submittedAt.toISOString(),
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.submittedAt.toISOString(),
    liveUrl: isLive ? `https://${row.slug}.${appsDomain}/` : null,
  };
}

// Safe, self-scoped projection — submitter id is the filter, NOT a returned
// column (so we never echo it back / leak it).
const SELECT = {
  id: true,
  appBlockId: true,
  slug: true,
  version: true,
  status: true,
  rejectionReason: true,
  approvalNotes: true,
  deployState: true,
  deployDetail: true,
  deployUpdatedAt: true,
  // #4059 — client-claimed build provenance. Safe to project: it is the caller's
  // OWN submission and the value came from that caller in the first place.
  sourceCommit: true,
  sourceDirty: true,
  submittedAt: true,
  reviewedAt: true,
  updatedAt: true,
  // Only its replaced marker is projected (`replacedBy`), never the file list.
  fileSummary: true,
} as const;

export default withAxiom(async (req: AxiomAPIRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ message: 'Method not allowed' });
    return;
  }

  // 1. Auth — Bearer API key → Civitai user via the existing API-key
  // infrastructure (same helper as the public REST API / submit-version).
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    res.status(401).json({ message: 'Missing or malformed Bearer token' });
    return;
  }
  const apiKey = authHeader.slice('bearer '.length).trim();
  if (!apiKey) {
    res.status(401).json({ message: 'Missing or malformed Bearer token' });
    return;
  }
  const session = await authenticateRequestBearer(req, apiKey);
  recordPersonalApiKeyAuthentication(req, session, { token: apiKey, transport: 'header' });
  if (!session?.user) {
    res.status(401).json({ message: 'Invalid API key' });
    return;
  }
  const user = session.user as SessionUser;

  // 1b. Credential gate (`appBlocksAuthorCredentialRefusal`).
  if (!respondUnlessAppBlocksAuthorCredential(res, session)) return;

  // 2. Author gate — App Blocks AUTHORING is mod OR the app-dev-testers cohort
  // (parity with submit-version + withdraw + dev-token). AUTHZ; the
  // isAppBlocksEnabled kill-switch below is separate.
  if (user.bannedAt) {
    res.status(403).json({ message: APPS_RESTRICTED_MESSAGE });
    return;
  }
  if (!(await isAppBlocksAuthorEnabled({ user }))) {
    res.status(403).json({ message: APPS_RESTRICTED_MESSAGE });
    return;
  }

  // 3. Feature flag for THIS user (mirrors submit-version + the prod mint).
  // 503 (dark) when off.
  if (!(await isAppBlocksEnabled({ user }))) {
    res.status(503).json({ message: 'Apps are not enabled' });
    return;
  }

  // 4. Validate query (optional single-item narrowing).
  const parsed = querySchema.safeParse({
    id: firstQuery(req.query.id),
    blockId: firstQuery(req.query.blockId),
  });
  if (!parsed.success) {
    res.status(422).json({ message: 'Invalid query', details: parsed.error.flatten() });
    return;
  }
  const { id, blockId } = parsed.data;

  // 5. Rate limit — per-user (the stable authenticated identity), client-IP
  // fallback. Same atomic SET NX EX + INCR MULTI as submit-version/dev-token;
  // fail CLOSED on a malformed limiter result or a Redis incident.
  const rateSubject = user.id ? `u:${user.id}` : `ip:${clientIp(req)}`;
  const rateMax = await resolveUserAppLimit('apps.listing-submissions', user.id ? user : null);
  const rateKey = `${REDIS_SYS_KEYS.BLOCKS.SUBMISSIONS_RATE_LIMIT}:${rateSubject}` as const;
  let count: number;
  try {
    const multiResult = await sysRedis
      .multi()
      .set(rateKey, '0', { NX: true, EX: RATE_LIMIT.windowSeconds })
      .incr(rateKey)
      .exec();
    count = Number(multiResult?.[1]);
  } catch (err) {
    req.log?.warn('blocks/submissions: rate limiter threw; failing closed', { rateSubject });
    res.status(503).json({ message: 'Rate limiter unavailable; please retry' });
    return;
  }
  if (!Number.isFinite(count)) {
    req.log?.warn('blocks/submissions: rate-limit counter malformed; failing closed', {
      rateSubject,
    });
    res.status(503).json({ message: 'Rate limiter unavailable; please retry' });
    return;
  }
  // Self-heal a TTL-less key (re-arm only when the TTL is actually missing, so
  // an active window is never extended) — same footgun guard as dev-token.
  if (count > 1) {
    const ttl = await sysRedis.ttl(rateKey).catch(() => -1);
    if (ttl < 0) await sysRedis.expire(rateKey, RATE_LIMIT.windowSeconds).catch(() => undefined);
  }
  if (count > rateMax) {
    const retryAfter = await sysRedis.ttl(rateKey);
    sendAppRateLimited(
      res,
      appRateLimitMeta(
        'apps.listing-submissions',
        retryAfterSecondsOf(retryAfter, RATE_LIMIT.windowSeconds)
      ),
      'Rate limit exceeded',
      { retryAfterSeconds: retryAfter }
    );
    return;
  }

  const { env } = await import('~/env/server');
  const appsDomain = env.APPS_DOMAIN || APPS_DOMAIN_FALLBACK;

  // The response carries the caller's own private review/deploy state — never
  // let an intermediary cache it.
  res.setHeader('Cache-Control', 'no-store');

  // 6. SELF-SCOPED read. `submittedByUserId === user.id` is ALWAYS the first
  // (and only ownership-deciding) clause — the request can NEVER widen it. The
  // optional id/blockId only further narrow within the caller's own rows.
  const where: {
    submittedByUserId: number;
    id?: string;
    slug?: string;
  } = { submittedByUserId: user.id };
  if (id) where.id = id;
  if (blockId) where.slug = blockId;

  // Single-item lookup by id: a not-found / not-owned id → 404 (NOT 403), so the
  // existence of another user's submission id isn't an ownership oracle — exactly
  // like dev-token's not-owned → 404.
  if (id) {
    const row = (await dbRead.appBlockPublishRequest.findFirst({
      where,
      select: SELECT,
    })) as SubmissionRow | null;
    if (!row) {
      res.status(404).json({ message: 'Submission not found' });
      return;
    }
    const [runs, digests] = await Promise.all([
      readActionsRunSources([row.id]),
      readApprovedArtifactDigests([row.id]),
    ]);
    res.status(200).json({
      submission: shapeRow(row, appsDomain, runs.get(row.id) ?? null, digests),
    });
    return;
  }

  // List the caller's submissions, newest first.
  const rows = (await dbRead.appBlockPublishRequest.findMany({
    where,
    orderBy: { submittedAt: 'desc' },
    take: MAX_ROWS,
    select: SELECT,
  })) as SubmissionRow[];

  const [runs, digests] = await Promise.all([
    readActionsRunSources(rows.map((r) => r.id)),
    readApprovedArtifactDigests(rows.map((r) => r.id)),
  ]);
  res.status(200).json({
    submissions: rows.map((r) => shapeRow(r, appsDomain, runs.get(r.id) ?? null, digests)),
  });
});
