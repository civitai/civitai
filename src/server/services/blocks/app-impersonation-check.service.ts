import { BlocklistType } from '~/server/common/enums';
import type { TokenUsage } from '~/server/services/ai/openrouter';
import { constants } from '~/server/common/constants';
import type { AppReviewAgentReport, Prisma } from '@prisma/client';
import { agentSectionFailureMessage } from '~/shared/constants/agent-review-section.constants';
import {
  listingNameMatchFindings,
  impersonationFingerprint,
  mergeImpersonationIntoSecurityAudit,
  parseModelJudgement,
  protectedTermFindings,
  type ImpersonationCheckOutcome,
  type ImpersonationCheckRecord,
  type ImpersonationFinding,
  type ImpersonationSubject,
  type ModelJudgement,
  type ImpersonationOwner,
  type OtherListing,
} from './app-impersonation.logic';
import {
  IMPERSONATION_MODEL_ID,
  IMPERSONATION_SYSTEM_PROMPT,
  impersonationListingBlock,
} from './app-impersonation.prompt';
import { visionImageUrl, type FetchImageBytes } from './app-impersonation.media';

/**
 * The IMPERSONATION check of an App Block agent review — gathering, model call, persistence.
 * The rules live in `app-impersonation.logic.ts`.
 *
 * Runs once the review agent's report has landed (`agent-report-callback`), for every runner
 * outcome, and writes into that report's security audit: the findings (each carrying the
 * `check` that fired) plus `impersonationCheck`, the record the review queue reads. It never
 * throws and never decides anything: a submission whose check did not complete is simply not
 * in the fast lane.
 */

export const IMPERSONATION_MODEL: string = IMPERSONATION_MODEL_ID;
const MODEL_TIMEOUT_MS = 45_000;

export type ImpersonationInputs = {
  subject: ImpersonationSubject;
  iconUrl: string | null;
  coverUrl: string | null;
  others: OtherListing[];
  protectedTerms: string[];
  /** What the check looked at ({@link impersonationFingerprint}); recorded with the result. */
  fingerprint?: string;
  /** Set when the inputs themselves are incomplete (e.g. no store listing): the check fails. */
  incompleteReason?: string;
};

export type ModelCall = (args: {
  subject: ImpersonationSubject;
  iconUrl: string | null;
  coverUrl: string | null;
  deterministic: ImpersonationFinding[];
}) => Promise<{ judgement: ModelJudgement; costUsd: number | null }>;

export type ImpersonationResult = {
  findings: ImpersonationFinding[];
  record: ImpersonationCheckRecord;
  costUsd: number | null;
};

/**
 * Run the three checks over gathered inputs. The model reads the listing with the
 * deterministic hits in hand and can only ADD findings. A model failure leaves the deterministic
 * findings in place and marks the record `failed`.
 */
export async function runImpersonationChecks(
  inputs: ImpersonationInputs,
  callModel: ModelCall,
  now: Date = new Date()
): Promise<ImpersonationResult> {
  const { subject } = inputs;
  const nameFindings = listingNameMatchFindings(subject, inputs.others);
  const termFindings = protectedTermFindings(subject, inputs.protectedTerms);

  let judgement: unknown = null;
  let costUsd: number | null = null;
  let modelError: string | null = null;
  try {
    const res = await callModel({
      subject,
      iconUrl: inputs.iconUrl,
      coverUrl: inputs.coverUrl,
      deterministic: [...nameFindings, ...termFindings],
    });
    judgement = res.judgement;
    costUsd = res.costUsd;
  } catch (err) {
    modelError = err instanceof Error ? err.message.slice(0, 200) : 'model call failed';
  }

  // A malformed answer is a model ERROR (check incomplete), never "found nothing".
  const parsed = modelError ? null : parseModelJudgement(judgement, subject);
  if (parsed && !parsed.ok) modelError = parsed.error;
  const modelFindings = parsed && parsed.ok ? parsed.findings : [];

  const outcome = (fs: ImpersonationFinding[]): ImpersonationCheckOutcome =>
    fs.length > 0 ? 'fired' : 'clear';
  // An EMPTY term list cannot find anything, so it is a check that did not run, not a clear one:
  // the record fails and the submission stays out of the fast lane until the list is filled in.
  const noTerms = inputs.protectedTerms.every((t) => !t.trim());
  const errors = [
    ...(inputs.incompleteReason ? [inputs.incompleteReason] : []),
    ...(noTerms ? ['no protected brand terms are configured'] : []),
    ...(modelError ? [`model judgement: ${modelError}`] : []),
  ];
  const record: ImpersonationCheckRecord = {
    status: errors.length > 0 ? 'failed' : 'complete',
    ranAt: now.toISOString(),
    checks: {
      'listing-name-match': outcome(nameFindings),
      'protected-term': noTerms ? 'failed' : outcome(termFindings),
      'model-judgement': modelError ? 'failed' : outcome(modelFindings),
    },
    model: IMPERSONATION_MODEL,
    ...(inputs.fingerprint ? { fingerprint: inputs.fingerprint } : {}),
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
  return { findings: [...nameFindings, ...termFindings, ...modelFindings], record, costUsd };
}

// ---------------------------------------------------------------------------
// Model call
// ---------------------------------------------------------------------------

/** The production model call, through the shared OpenRouter client. */
export const callImpersonationModel: ModelCall = async ({
  subject,
  iconUrl,
  coverUrl,
  deterministic,
}) => {
  const { openrouter } = await import('~/server/services/ai/openrouter');
  if (!openrouter) throw new Error('no model client configured');
  // Transparent media is flattened before the model sees it (`app-impersonation.media.ts`).
  const images = await Promise.all(
    [iconUrl, coverUrl]
      .filter((u): u is string => !!u)
      .map((url) => visionImageUrl(url, fetchListingImageBytes))
  );
  const { content, usage } = await openrouter.getJsonCompletionWithUsage<ModelJudgement>({
    model: IMPERSONATION_MODEL,
    temperature: 0,
    maxTokens: 1024,
    timeoutMs: MODEL_TIMEOUT_MS,
    messages: [
      { role: 'system', content: IMPERSONATION_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: impersonationListingBlock(subject, deterministic) },
          ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
        ],
      },
    ],
  });
  return { judgement: content, costUsd: impersonationCallCostUsd(usage) };
};

/** Listing media bytes for {@link visionImageUrl}, through the SSRF-hardened fetch. */
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const fetchListingImageBytes: FetchImageBytes = async (url) => {
  const { safeFetch } = await import('@civitai/shared/safe-fetch');
  const { bytes } = await safeFetch(url, {
    timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
    maxBytes: IMAGE_MAX_BYTES,
    allowedContentTypes: ['image/'],
  });
  return bytes;
};

/**
 * List price of {@link IMPERSONATION_MODEL}, USD per million tokens. The daily-challenge
 * `MODEL_BUZZ_RATES` carries the same model's rate: change both together. Image inputs are billed
 * as prompt tokens, so they are inside `promptTokens`.
 */
export const IMPERSONATION_MODEL_USD_PER_MTOK = { prompt: 0.1, completion: 0.5 } as const;

/**
 * What one model call cost: the vendor-reported `usage.cost` when the call carried one, else the
 * token counts at the pinned list price. Always a number, so the check's spend is always metered.
 */
export function impersonationCallCostUsd(usage: TokenUsage): number {
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    return usage.costUsd;
  }
  const tokens = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  return (
    (tokens(usage.promptTokens) * IMPERSONATION_MODEL_USD_PER_MTOK.prompt +
      tokens(usage.completionTokens) * IMPERSONATION_MODEL_USD_PER_MTOK.completion) /
    1_000_000
  );
}

// ---------------------------------------------------------------------------
// Gather + persist
// ---------------------------------------------------------------------------

type ReportForCheck = Pick<AppReviewAgentReport, 'id' | 'status' | 'securityAudit' | 'costUsd'>;

export type ImpersonationCheckDeps = {
  callModel: ModelCall;
};

/**
 * Run the impersonation check for the latest agent report of a publish request and merge the
 * result into that report's security audit. Returns what happened; never throws.
 */
export async function runImpersonationCheckForRequest(
  publishRequestId: string,
  deps: Partial<ImpersonationCheckDeps> = {}
): Promise<'checked' | 'no-report' | 'no-request' | 'error'> {
  try {
    const callModel = deps.callModel ?? callImpersonationModel;
    // PRIMARY: this runs right after the agent's callback wrote the report.
    const { dbWrite } = await import('~/server/db/client');
    const report = (await dbWrite.appReviewAgentReport.findFirst({
      where: { publishRequestId },
      orderBy: { startedAt: 'desc' },
      select: { id: true, status: true, securityAudit: true, costUsd: true },
    })) as ReportForCheck | null;
    if (!report || report.status === 'running' || report.status === 'torn-down') return 'no-report';

    const inputs = await gatherImpersonationInputs(publishRequestId);
    if (!inputs) return 'no-request';

    const result = await runImpersonationChecks(inputs, callModel);
    const securityAudit = mergeImpersonationIntoSecurityAudit(
      report.securityAudit,
      result.findings,
      result.record,
      agentSectionFailureMessage
    );
    // The check's own model spend joins the report's, so the daily agent-review budget sees it.
    // A report with no recorded cost is already counted at its cap; it stays that way.
    const costUsd =
      report.costUsd != null && result.costUsd != null
        ? Number(report.costUsd) + result.costUsd
        : undefined;
    await dbWrite.appReviewAgentReport.updateMany({
      where: { id: report.id, status: { in: ['complete', 'failed', 'cost-capped'] } },
      data: {
        securityAudit: securityAudit as Prisma.InputJsonValue,
        ...(costUsd !== undefined ? { costUsd } : {}),
      },
    });
    return 'checked';
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[impersonation-check] failed (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return 'error';
  }
}

/**
 * The submission as the store would show it, plus everything it is compared against. Read from
 * the PRIMARY (this runs right after the agent's callback). The listing is the APP's — found by
 * its slug, whoever submitted the version (a collaborator's submission is checked against the
 * owner's listing). No listing → the check is incomplete, never complete.
 */
export async function gatherImpersonationInputs(
  publishRequestId: string
): Promise<ImpersonationInputs | null> {
  const [{ dbWrite }, { appDisplayName }, { listingIconUrl, listingCoverUrl }] = await Promise.all([
    import('~/server/db/client'),
    import('~/shared/utils/app-display-name'),
    import('./listing-media-url'),
  ]);
  const request = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: { slug: true, appBlockId: true, manifest: true, submittedByUserId: true },
  });
  if (!request) return null;

  const found = await dbWrite.appListing.findFirst({
    where: { slug: request.slug, kind: 'onsite', revisionOfId: null },
    select: {
      id: true,
      name: true,
      slug: true,
      tagline: true,
      description: true,
      iconId: true,
      coverId: true,
      userId: true,
      appBlockId: true,
      icon: { select: { url: true } },
      cover: { select: { url: true, type: true } },
    },
  });
  // A listing keyed to a different app is not this app's listing.
  const listing =
    found && !(found.appBlockId && request.appBlockId && found.appBlockId !== request.appBlockId)
      ? found
      : null;

  // The fork columns are not on the generated client types (`@no-type`), so they are read raw,
  // as the fork service does.
  const [reqFork, listingFork] = (await Promise.all([
    dbWrite.$queryRaw`SELECT "fork_of_app_block_id" AS "v" FROM "app_block_publish_requests" WHERE "id" = ${publishRequestId}`,
    listing
      ? dbWrite.$queryRaw`SELECT "fork_of_listing_id" AS "v" FROM "app_listings" WHERE "id" = ${listing.id}`
      : Promise.resolve([]),
  ])) as Array<Array<{ v: string | null }> | undefined>;
  const firstValue = (rows: Array<{ v: string | null }> | undefined) =>
    Array.isArray(rows) && typeof rows[0]?.v === 'string' && rows[0].v ? rows[0].v : null;

  // The listing OWNER; without a listing, the submitter. Read from the account, never from the
  // listing text.
  const ownerUserId = listing?.userId ?? request.submittedByUserId;
  const subject: ImpersonationSubject = {
    name: listing?.name || appDisplayName(request.manifest, request.slug),
    slug: request.slug,
    tagline: listing?.tagline ?? null,
    description: listing?.description ?? null,
    forkOfAppBlockId: firstValue(reqFork),
    forkOfListingId: firstValue(listingFork),
    owner: await loadImpersonationOwner(ownerUserId),
  };

  return {
    subject,
    iconUrl: listingIconUrl(listing?.icon ?? null),
    coverUrl: listingCoverUrl(listing?.cover ?? null, null),
    // The listing OWNER's other apps are theirs; without a listing, the submitter's.
    ...(await loadComparisonSet(ownerUserId)),
    ...(listing
      ? { fingerprint: impersonationFingerprint(listing) }
      : { incompleteReason: 'no store listing was found for this app' }),
  };
}

/** The official Civitai account's user id: the only account whose Civitai branding is its own. */
export function isOfficialCivitaiUserId(userId: number): boolean {
  return userId === constants.system.officialUserId;
}

/**
 * The listing owner as the model judgement sees it: the account's username and whether it is
 * Civitai's own account. From the replica: the account long predates any listing it owns.
 */
export async function loadImpersonationOwner(userId: number): Promise<ImpersonationOwner> {
  const { dbRead } = await import('~/server/db/client');
  const user = await dbRead.user.findUnique({ where: { id: userId }, select: { username: true } });
  return { username: user?.username ?? null, isOfficialCivitai: isOfficialCivitaiUserId(userId) };
}

/**
 * What every impersonation check compares against: other authors' approved store listings, and
 * the protected brand terms. An author's own apps are never compared with each other: a family
 * of apps sharing a name is the author's own branding.
 */
export async function loadComparisonSet(
  authorUserId: number
): Promise<Pick<ImpersonationInputs, 'others' | 'protectedTerms'>> {
  const [{ dbRead }, { getBlocklistData }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/services/blocklist.service'),
  ]);
  const [others, protectedTerms] = await Promise.all([
    dbRead.appListing.findMany({
      where: { status: 'approved', revisionOfId: null, NOT: { userId: authorUserId } },
      select: { id: true, name: true, slug: true, appBlockId: true },
    }),
    getBlocklistData(BlocklistType.AppProtectedBrandTerm),
  ]);
  return { others: others as OtherListing[], protectedTerms: protectedTerms ?? [] };
}
