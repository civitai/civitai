import { poiWords } from '@civitai/mod-utils/prompt-audit/lists';
import { blockedForNamesCsam } from '@civitai/shared/csam-blocked-for';
import { LIFT_KEPT_ACTIVITY } from '@civitai/shared/account-deletion-grace';
import { LIFT_RULE_BLOCKED_ACTIVITY, RULE_BLOCK_STATE } from '@civitai/shared/rule-hold-review';
import { dbRead, dbWrite } from '~/server/db/client';
import { ownerIngestionSignalData } from '~/server/common/image-block-marker';
import type { TagType } from '~/shared/utils/prisma/enums';
import {
  ImageIngestionStatus,
  MediaType,
  ModerationRuleAction,
  NewOrderRankType,
  TagSource,
} from '~/shared/utils/prisma/enums';
import {
  BlockedReason,
  BlocklistType,
  NsfwLevel,
  SearchIndexUpdateQueueAction,
  SignalMessages,
} from '~/server/common/enums';
import { getBlocklistData, stripBenignPhrases } from '~/server/services/blocklist.service';
import type { SongRateOptions } from '~/server/services/audio-scan/song-rating';
import { rateSong, songOfCover } from '~/server/services/audio-scan/song-rating';
import {
  auditPostImageMeta,
  getTagsFromPrompt,
  includesInappropriate,
  includesMinorAge,
  includesNsfw,
  includesPoi,
} from '~/utils/metadata/audit';
import { readUsherInPrompt } from '~/server/utils/usher-prompt';
import { decideAgeRegexHit } from '~/server/services/age-prompt-shadow.service';
import {
  decideMinor,
  getComputedTags,
  getConditionalTagsForReview,
  isMinorRestrictedScanLevel,
  isMinorTagName,
  readRealisticFlagMatch,
  scanTagsNeedMinorReview,
  type AgeVerdict,
  type MinorAuditDecision,
  type MinorExplicitHit,
  type ScanFrameFlags,
} from '~/server/utils/tag-rules';
import { explicitMinorTagIds } from '@civitai/shared';
import { MINOR_REVIEW_QUEUE, standingMinorClearSql } from '@civitai/shared/minor-review-activity';
import { countScanMinorReview } from '~/server/metrics/scan-minor.metrics';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { getTagRules } from '~/server/services/system-cache';
import { Prisma } from '@prisma/client';
import { insertTagsOnImageNew } from '~/server/services/tagsOnImageNew.service';
import { isDefined } from '~/utils/type-guards';
import { normalizeText } from '~/utils/normalize-text';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { createImageTagsForReview } from '~/server/services/image-review.service';
import { holdSongsOfCovers } from '~/server/services/csam-image-review';
import { withRetries } from '~/utils/errorHandling';
import {
  queueArticlesAndComicsForImages,
  queueDocumentsForBlockedImages,
  queueDocumentsForImageMinorChanges,
} from '~/server/services/image-models-reindex.service';
import {
  tagIdsForImagesCache,
  tagCacheByName,
  thumbnailCache,
  userImageVideoCountCaches,
} from '~/server/redis/caches';
import type { RedisKeyTemplateSys } from '~/server/redis/client';
import { REDIS_SYS_KEYS, sysRedis } from '~/server/redis/client';
import { queueScanSampleForKnights } from '~/server/services/knights/sources';
import {
  classifyImageScanFailure,
  ImageScanFailureClass,
} from '~/server/services/image-scan-failure';
import type { MediaMetadata } from '~/server/schema/media.schema';
import {
  refreshProfilePicturesForImages,
  refreshProfilePicturesForUsers,
} from '~/server/services/user.service';
import { bustCachesForPosts, updatePostNsfwLevel } from '~/server/services/post.service';
import {
  queueComicsForPanelImage,
  updateComicNsfwLevelsForImage,
  updateModel3DNsfwLevelForThumbnailImage,
} from '~/server/services/nsfwLevels.service';
import { getImagesModRules, queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { getPendingAppealImageIds } from '~/server/services/image-appeal-flag';
import {
  graceBlockedSql,
  hasBlockMarker,
  hasBlockMarkerSql,
  ingestionAfterScanErrorSql,
  keepPermanentScanFailureSql,
  ingestionAfterVerdictSql,
  RESCAN_OF_SCANNED_KEY,
  RESTORED_SCAN_DROPPED_KEYS,
  scanKeepsRowSql,
  ingestionKeptAfterVerdict,
  reviewKeyAfterSql,
  csamBlockedSql,
  withoutGraceMarkersSql,
} from '~/server/common/image-visibility';
import { judgeRatingFloorSql } from '~/server/common/judge-rating';
import {
  nsfwAxesScanSet,
  writeWithNsfwAxes,
  type RatingAxes,
} from '~/server/services/image-nsfw-axes';
import { signalClient } from '~/utils/signal-client';
import { isV1KnightsLive } from '~/server/games/new-order/v1-gate';
import { addImageToQueue } from '~/server/services/games/new-order.service';
import { logToAxiom } from '~/server/logging/client';
import {
  moderatorWithheldLegSql,
  notWithheldTargetSql,
  type ModeratorWithheldLeg,
} from '@civitai/shared/retracted-media-tier';
import {
  logShadowSexualPromptError,
  submitShadowSexualPromptScan,
} from '~/server/services/shadow-sexual-prompt.service';
import { evaluateRules } from '~/server/utils/mod-rules';
import { notifyImageAutoBlocked } from '~/server/services/image-rule-block-notice';
import { decreaseDate } from '~/utils/date-helpers';
import { getIsImageBlocked } from '~/server/services/blocked-image-hash';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import {
  FEEDBACK_CAPTURE_OWNER_ID,
  isFeedbackCaptureOwner,
} from '@civitai/shared/feedback-capture';

// Ingestion stages shared by the legacy (wdTagging + mediaRating) and imageScanning result handlers.

type NormalizedTag = {
  name: string;
  confidence: number;
  source: TagSource;
};

type TagWithId = { id: number; name: string; nsfwLevel: number; type: TagType };
type ProcessedTag = {
  source: TagSource;
  confidence: number;
  id: number;
  name: string;
  nsfwLevel: number;
  type: TagType;
};

// TTL for a stashed job reason. Comfortably longer than the orchestrator's 10-min
// workflow expiry so the terminal workflow event can still read it.
const JOB_REASON_TTL_SECONDS = 15 * 60;

const jobReasonKey = (workflowId: string) =>
  `${REDIS_SYS_KEYS.WEBHOOKS.IMAGE_SCAN_JOB_REASON}:${workflowId}` as RedisKeyTemplateSys;

/** Orchestrator job-level event shape we care about (a subset of WorkflowStepJobEvent). */
export type OrchestratorJobEvent = {
  $type?: string;
  workflowId?: string;
  jobId?: string;
  reason?: string | null;
};

// Stash the job's failure `reason` keyed by workflowId. No DB/orchestrator round-trip:
// just a short-lived Redis write so the terminal workflow event can classify.
//
// Correlation contract: job events fire before the terminal workflow event, so the
// reason is stashed by the time the workflow event reads it. Across a workflow's
// several jobs this is last-write-wins (fine — image scans typically have one failing
// job; the reason strings we classify on are equivalent). If the reason is missing
// (race, or a job event that never arrived) the failure classifies as Unknown, which
// retries conservatively under the bounded cap — safe by construction. The TTL bounds
// a stash that never gets a following workflow event so it can't linger.
export async function captureJobFailureReason(event: OrchestratorJobEvent) {
  const workflowId = event.workflowId;
  const reason = typeof event.reason === 'string' ? event.reason.trim() : '';
  if (!workflowId || !reason) return;
  await sysRedis
    .set(jobReasonKey(workflowId), reason, { EX: JOB_REASON_TTL_SECONDS })
    .catch(() => null);
}

export async function readJobFailureReason(workflowId: string): Promise<string | null> {
  const reason = await sysRedis.get(jobReasonKey(workflowId)).catch(() => null);
  if (reason) sysRedis.del(jobReasonKey(workflowId)).catch(() => null);
  return reason ?? null;
}

/** Axiom `name`/`source` a pipeline's logs carry, so each pipeline can be queried alone. */
export type ScanLog = { name: string; source: string };
export const LEGACY_SCAN_LOG: ScanLog = {
  name: 'image-scan-result',
  source: 'image-scan-result.service',
};

/**
 * Push the resolved ingestion state to the uploader's open editor. The editor renders
 * Pending as an in-progress spinner, so any state that LEAVES Pending has to send —
 * Error included, retryable though it is — or the card goes on claiming to analyze
 * until the page is reloaded. The owner gets only an owner-actionable block reason
 * (`ownerIngestionSignalData`).
 */
export async function sendIngestionSignal({
  imageId,
  userId,
  ingestion,
  blockedFor,
  nsfwLevel,
  log = LEGACY_SCAN_LOG,
}: {
  imageId: number;
  userId: number | null;
  ingestion: ImageIngestionStatus;
  blockedFor?: string | null;
  nsfwLevel?: number;
  log?: ScanLog;
}) {
  if (!userId) return;
  await signalClient
    .send({
      target: SignalMessages.ImageIngestionStatus,
      data: ownerIngestionSignalData({ imageId, ingestion, blockedFor, nsfwLevel }),
      userId,
    })
    .catch((error) =>
      logToAxiom(
        {
          name: log.name,
          type: 'warning',
          message: `signal send failed: ${
            error instanceof Error ? error.message : 'Unknown error'
          }`,
          imageId,
          source: log.source,
        },
        'webhooks'
      )
    );
}

// Blocked-content detection
// --------------------------------------------------

export async function logPerceptualHashMatch({
  imageId,
  pHash,
  log = LEGACY_SCAN_LOG,
}: {
  imageId: number;
  pHash: bigint;
  log?: ScanLog;
}) {
  // Nothing branches on this result, so an exhausted retry must not fail the webhook and
  // discard a scan that already produced tags and a rating.
  const pHashBlocked = await getIsImageBlocked(pHash).catch((error) => {
    logToAxiom(
      {
        name: 'image-phash-match',
        type: 'warning',
        message: 'pHash blocklist check failed',
        imageId,
        error: error instanceof Error ? error.message : 'Unknown error',
        source: log.source,
      },
      'webhooks'
    );
    return false;
  });
  if (!pHashBlocked) return;

  // blockedReason = 'Similar to blocked content';
  logToAxiom(
    {
      name: 'image-phash-match',
      type: 'info',
      message: 'Image pHash matched a blocked image',
      imageId,
      source: log.source,
    },
    'webhooks'
  );
}

/**
 * Which orchestrator steps reported `failed`, by name (else `$type`). The workflow status
 * carries no reason, so this is the only way to tell a scan-step failure from a `hash` failure.
 */
export function extractFailedSteps(steps: unknown[]): string[] {
  return (steps as Array<{ name?: string; $type?: string; status?: string }>)
    .filter((step) => step?.status === 'failed')
    .map((step) => step.name ?? step.$type ?? 'unknown');
}

/**
 * Flip an image to `Error`, or keep the state `ingestionAfterScanErrorSql` keeps (a NotFound,
 * Blocked or held Rescan row; a rescan of a Scanned row still retrying, or put back to Scanned
 * once it fails for good). Increment its scan `retryCount`, and stamp a small `scanJobs.error =
 * { status, failureType, failedSteps, reason, failureClass, at }` so a plain Postgres query can
 * tell WHY a scan errored (and which step) without an orchestrator lookup — and so the
 * `ingest-images` cron can pick a retry ceiling from `failureClass`. retryCount increments on
 * every recorded failure: it's the absolute attempt count the per-class ceilings are applied
 * against. Returns the new retryCount, mediaType, userId, failureClass, and the stored ingestion
 * and blockedFor, which the owner signal reports; all but failureClass are `null` when no row
 * matched (e.g. the image was deleted between scan request and callback) or the failure was
 * `ignored`.
 *
 * A failure from a workflow other than the one stored on the row changes nothing and returns
 * `ignored`: it comes from an earlier send of the same image, whose successor is still running or
 * already decided. `recordsAnyWorkflow` failures are recorded regardless: a result we failed to
 * store may hold a block.
 */
export async function markImageScanError({
  workflowId,
  imageId,
  status,
  failureType,
  failedSteps,
  reason,
  middleware,
}: {
  workflowId: string;
  imageId: number;
  status: string;
  failureType: string;
  failedSteps: string[];
  /** Human failure reason from the job-level callback, if captured. */
  reason?: string | null;
  /** Orchestrator middleware locus, if known. Not exposed on the v2 job event today. */
  middleware?: string | null;
}): Promise<{
  ignored: boolean;
  retryCount: number | null;
  mediaType: string | null;
  userId: number | null;
  ingestion: ImageIngestionStatus | null;
  blockedFor: string | null;
  failureClass: string;
}> {
  const failureClass = classifyImageScanFailure({ reason, failureType, middleware, failedSteps });
  const ingestionAfter = ingestionAfterScanErrorSql({
    permanent: failureClass === ImageScanFailureClass.Permanent,
  });
  // undefined keys are dropped by JSON.stringify, so an absent middleware
  // simply doesn't appear in the stored blob.
  const errorJson = JSON.stringify({
    status,
    failureType,
    failedSteps,
    // Classified above from what the orchestrator sent; this only records that it sent nothing.
    reason:
      reason || `no reason from orchestrator (failed steps: ${failedSteps.join(', ') || 'none'})`,
    middleware: middleware ?? undefined,
    failureClass,
    at: new Date().toISOString(),
  });
  const rows = await dbWrite.$queryRaw<
    {
      retryCount: number | null;
      mediaType: string | null;
      userId: number | null;
      ingestion: ImageIngestionStatus;
      blockedFor: string | null;
    }[]
  >`
    UPDATE "Image"
    SET
      "ingestion" = ${ingestionAfter},
      "scanJobs" = (jsonb_set(
        jsonb_set(
          jsonb_set(
            COALESCE("scanJobs", '{}'),
            '{retryCount}',
            to_jsonb(COALESCE(("scanJobs"->>'retryCount')::int, 0) + 1)
          ),
          '{workflowId}',
          ${JSON.stringify(workflowId)}::jsonb
        ),
        '{error}',
        ${errorJson}::jsonb
      ) || ${keepPermanentScanFailureSql()}) - 'rescanSent'
        -- A rescan still retrying keeps its mark.
        - CASE WHEN ${ingestionAfter} = 'Rescan'::"ImageIngestionStatus" THEN ARRAY[]::text[]
          WHEN ${ingestionAfter} = 'Scanned'::"ImageIngestionStatus"
            THEN ${RESTORED_SCAN_DROPPED_KEYS}::text[]
          ELSE ARRAY[${RESCAN_OF_SCANNED_KEY}::text] END
    WHERE id = ${imageId}
      AND (${recordsAnyWorkflow({ failureType, reason })}::boolean
        OR "scanJobs"->>'workflowId' IS NULL
        OR "scanJobs"->>'workflowId' = ${workflowId})
      -- Scanned with no workflow: never scanned, or a failed rescan put back. No scan of it is
      -- running, so a failure is a late one from an earlier send and must not demote it.
      AND NOT ("ingestion" = 'Scanned'::"ImageIngestionStatus" AND "scanJobs"->>'workflowId' IS NULL)
    RETURNING ("scanJobs"->>'retryCount')::int as "retryCount", type as "mediaType",
      "userId", "ingestion", "blockedFor"
  `;
  if (!rows?.length) {
    const [exists] =
      (await dbWrite.$queryRaw<{ id: number }[]>`SELECT id FROM "Image" WHERE id = ${imageId}`) ??
      [];
    if (exists) {
      logToAxiom(
        {
          name: 'image-scan-result',
          type: 'info',
          message: 'failure from a workflow that is not the current one',
          ignoredCallback: true,
          imageId,
          workflowId,
          failureType,
          failureClass,
        },
        'webhooks'
      );
      return {
        ignored: true,
        retryCount: null,
        mediaType: null,
        userId: null,
        ingestion: null,
        blockedFor: null,
        failureClass,
      };
    }
  }
  await queueCdnAccessSyncWhen(
    imageId,
    Prisma.sql`"ingestion" = ${
      ImageIngestionStatus.Error
    }::"ImageIngestionStatus" AND ${scanKeepsRowSql('Image')}`,
    'scan-error-cdn-sync'
  );
  // A failed rescan put the row back to Scanned: the index may have dropped it while it waited.
  if (rows[0]?.ingestion === ImageIngestionStatus.Scanned)
    await queueImageSearchIndexUpdate({
      ids: [imageId],
      action: SearchIndexUpdateQueueAction.Update,
    });
  return {
    ignored: false,
    retryCount: rows[0]?.retryCount ?? null,
    mediaType: rows[0]?.mediaType ?? null,
    userId: rows[0]?.userId ?? null,
    ingestion: rows[0]?.ingestion ?? null,
    blockedFor: rows[0]?.blockedFor ?? null,
    failureClass,
  };
}

/**
 * A failure that is recorded whichever workflow sent it: a result we failed to store, which may
 * hold a block. Not a video that returned no frames, which holds no rating.
 */
function recordsAnyWorkflow({
  failureType,
  reason,
}: {
  failureType: string;
  reason?: string | null;
}) {
  if (failureType === 'processing-failed') return true;
  return failureType === 'unusable-result' && !reason?.startsWith('Unscannable video');
}

// Image loading
// --------------------------------------------------
export async function loadImageForScan(imageId: number) {
  const image = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: {
      id: true,
      createdAt: true,
      scannedAt: true,
      type: true,
      userId: true,
      meta: true,
      metadata: true,
      postId: true,
      nsfwLevelLocked: true,
      nsfwLevel: true,
      ingestion: true,
      blockedFor: true,
      needsReview: true,
      minor: true,
      poi: true,
      modelRestricted: true,
    },
  });

  if (!image) throw new Error(`image not found: ${imageId}`);
  return image;
}
export type ScanImage = Awaited<ReturnType<typeof loadImageForScan>>;

// Tagging
// --------------------------------------------------
export async function buildAndInsertScanTags({
  imageId,
  wdTags,
  ratingLevel,
  prompt,
}: {
  imageId: number;
  wdTags: Record<string, number>;
  ratingLevel: string;
  prompt?: string;
}) {
  const tagsWithSource = {
    [TagSource.WD14]: wdTags,
    [TagSource.SpineRating]: { [ratingLevel]: 100 },
  };
  const normalizedTags: NormalizedTag[] = Object.entries(tagsWithSource).flatMap(
    ([source, tagMap]) =>
      Object.entries(tagMap).map(([name, confidence]) => {
        if (source === TagSource.WD14) name = name.replace(/_/g, ' ');
        return {
          name,
          confidence: Math.round(confidence * 100),
          source: source as TagSource,
        };
      })
  );

  const tags = await processTags({ tags: normalizedTags, prompt });

  await insertTagsOnImageNew(
    tags.map((tag) => ({
      imageId,
      tagId: tag.id,
      source: tag.source,
      confidence: tag.confidence,
      automated: true,
    }))
  );
}

async function processTags({
  tags: normalized,
  prompt,
  promptKeywords = false,
}: {
  tags: NormalizedTag[];
  prompt?: string;
  /** Also derive tags from prompt keywords. They feed safety checks only, never the stored tags. */
  promptKeywords?: boolean;
}): Promise<ProcessedTag[]> {
  if (prompt) {
    // Strip moderator-whitelisted phrases first, or a whitelisted proper noun is written as a
    // confidence-100 POI tag that reaches the image search index.
    const realPersonName = includesPoi(
      // Normalized first, as both audit paths do. Stripping the raw text while the audit that
      // runs next reads the normalized copy means two different alphabets decide what counts
      // as whitelisted for the same prompt.
      readUsherInPrompt(
        await stripBenignPhrases(normalizeText(prompt), BlocklistType.PromptBenignPhrase)
      ).prompt
    );
    if (realPersonName) {
      const tagName =
        typeof realPersonName === 'object' ? realPersonName.matchedText : realPersonName;
      normalized.push({
        name: tagName.toLowerCase(),
        confidence: 100,
        source: TagSource.Computed,
      });
    }

    const promptTags = promptKeywords && getTagsFromPrompt(prompt);
    if (promptTags)
      normalized.push(
        ...promptTags.map((name) => ({ name, confidence: 70, source: TagSource.Computed }))
      );
  }

  // add computed tags
  const computedTags = getComputedTags(
    normalized.map((x) => x.name),
    'WD14'
  );
  normalized.push(
    ...computedTags.map((name) => ({ name, confidence: 70, source: TagSource.Computed }))
  );

  // apply tag rules
  const tagRules = await getTagRules();
  for (const rule of tagRules) {
    const match = normalized.find((x) => x.name === rule.toTag);
    if (!match) continue;

    if (rule.type === 'Replace') {
      match.name = rule.fromTag;
    } else if (rule.type === 'Append') {
      normalized.push({ name: rule.fromTag, confidence: 70, source: TagSource.Computed });
    }
  }

  // De-dupe incoming tags and keep tag with highest confidence
  const tagMap: Record<string, NormalizedTag> = {};
  for (const tag of normalized) {
    if (!tagMap[tag.name] || tagMap[tag.name].confidence < tag.confidence) tagMap[tag.name] = tag;
  }
  const deduped: NormalizedTag[] = Object.values(tagMap);

  const { found, missing } = await tagCacheByName.fetch(deduped.map((x) => x.name));
  let queriedTags: TagWithId[] = [];
  if (missing.length > 0) {
    queriedTags = await dbWrite.tag.findMany({
      where: { name: { in: missing } },
      select: { id: true, name: true, nsfwLevel: true, type: true },
    });
    await tagCacheByName.setMany(queriedTags.map((data) => ({ key: data.name, data })));
  }
  const queriedNames = new Set(queriedTags.map((t) => t.name));
  const tagsToCreate = missing.filter((name) => !queriedNames.has(name));

  let createdTags: TagWithId[] = [];
  if (tagsToCreate.length > 0) {
    const tagsToInsert = deduped.filter((x) => tagsToCreate.includes(x.name));

    // Raw SQL bypasses Prisma's @updatedAt stamp, and neither column has a DB
    // default — both are NOT NULL, so omitting either raises 23502.
    const now = new Date();
    const values = tagsToInsert.map(
      (tag) => Prisma.sql`(${tag.name}, ${now}, ARRAY['Image']::"TagTarget"[])`
    );

    createdTags = await dbWrite.$queryRaw<TagWithId[]>`
      INSERT INTO "Tag" (name, "updatedAt", target)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
      RETURNING id, name, "nsfwLevel", type
    `;
    await tagCacheByName.setMany(createdTags.map((data) => ({ key: data.name, data })));
  }

  const allTags = [...found.values(), ...queriedTags, ...createdTags]
    .map((tag) => {
      const match = normalized.find((x) => x.name === tag.name);
      if (!match) return null;
      return { ...tag, source: match.source, confidence: match.confidence };
    })
    .filter(isDefined);

  return allTags;
}

// Outcome resolution (audit + moderation rules + persist)
// --------------------------------------------------
export type ScanOutcome = {
  ingestion: ImageIngestionStatus;
  /** The level the row was written with; absent when the short-circuit left the row's level alone. */
  nsfwLevel?: number;
  blockedFor: string | null;
  reviewKey: string | null;
  /** Present only when the image was audited (i.e. not the `blocked` short-circuit). */
  audit?: Awaited<ReturnType<typeof auditScanResults>>;
  /** The withheld leg that refused this verdict's lift (`unknown` when it could not be read): the
   *  row is reported as stored, with only the flags and a higher level the verdict adds (none on
   *  `unknown`). */
  refused?: ModeratorWithheldLeg | 'unknown';
  /** A refused verdict changed the row's level or flags; `minor` when it set the minor flag. */
  tightened?: { minor: boolean };
};

/** The `needsReview` a skipped verdict leaves: it fills only an empty one. */
export const reviewKeyAfterSkipSql = (
  reviewKey: string | null
) => Prisma.sql`COALESCE("needsReview", CASE
  WHEN COALESCE("ingestion" = 'Blocked'::"ImageIngestionStatus" OR lower("blockedFor") = ${BlockedReason.Moderated}, false)
    AND ${reviewKey}::text NOT IN ('csam', 'appeal') THEN NULL
  ELSE ${reviewKey}::text END)`;

/**
 * Queues a CDN access sync for the image when `condition` holds on its row. A failure is logged and
 * never thrown: the caller's write has landed, and a retried callback would count twice.
 */
export async function queueCdnAccessSyncWhen(imageId: number, condition: Prisma.Sql, name: string) {
  await dbWrite.$queryRaw`
    SELECT queue_cdn_access_sync(id, 'Image', NULL)::text AS queued
    FROM "Image" WHERE id = ${imageId} AND ${condition}
  `.catch((error: Error) => {
    logToAxiom({ type: 'error', name, imageId, message: error.message });
  });
}

/**
 * A block a scan must not lift: the owner is banned. The fresh read and the write's WHERE share it,
 * since a ban can land between the two.
 */
export const blockKeptByBanSql = (alias: string) => {
  const t = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(${hasBlockMarkerSql(alias)} AND
    EXISTS (SELECT 1 FROM "User" u WHERE u.id = ${t}."userId" AND u."bannedAt" IS NOT NULL))`;
};

/** Whether `blockKeptByBanSql` holds for the image. A read that fails counts as kept. */
async function isBlockKeptByBan(imageId: number) {
  const rows = await dbWrite.$queryRaw<{ kept: unknown }[]>`
    SELECT ${blockKeptByBanSql('m')} AS kept FROM "Image" m WHERE m.id = ${imageId}
  `.catch((e: unknown) => {
    logToAxiom({
      type: 'error',
      name: 'scan-block-kept-check-failed',
      message: (e as Error).message,
    });
    return null;
  });
  if (!rows) return true;
  return rows.some((r) => r.kept !== false);
}

/** One image in this many is logged without a prior review, so the line's volume shows it runs. */
const SCAN_AFTER_REVIEW_SAMPLE = 100;

/**
 * Counts only: what this scan newly set on an image a moderator reviewed earlier, against a fixed
 * sample of unreviewed images. Never throws: the outcome is already written.
 */
async function logScanAfterReview(image: ScanImage, toUpdate: Prisma.ImageUpdateInput) {
  // Read now, before the caller's later mappings change `toUpdate`.
  const newlySet = {
    newlyBlocked:
      toUpdate.ingestion === ImageIngestionStatus.Blocked &&
      image.ingestion !== ImageIngestionStatus.Blocked,
    newlyMinor: toUpdate.minor === true && !image.minor,
    newlyPoi: toUpdate.poi === true && !image.poi,
    newlyNeedsReview: !!toUpdate.needsReview && !image.needsReview,
  };
  try {
    const sampled = image.id % SCAN_AFTER_REVIEW_SAMPLE === 0;
    const [row] = await dbRead.$queryRaw<{ reviewed: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM "ModActivity"
        -- A lift kept blocked, for a deleted owner or under its rule's Block, is a moderator review too.
        WHERE "entityType" = 'image' AND "entityId" = ${image.id}
          AND activity = ANY(${['review', LIFT_KEPT_ACTIVITY, LIFT_RULE_BLOCKED_ACTIVITY]}::text[])
      ) AS reviewed
    `;
    const priorReview = !!row?.reviewed;
    if (!priorReview && !sampled) return;
    logToAxiom({
      name: 'scan-outcome-after-review',
      type: 'info',
      payload: { priorReview, sampled, ...newlySet },
    });
  } catch {
    /* empty */
  }
}

/**
 * The withheld leg that kept a lifting verdict off the row, with the row as stored.
 * - undefined: no row, `skippedOtherwise` (SQL over "Image") skipped it, or it is not withheld.
 * - null: the read failed.
 */
async function withheldLegOfSkippedLift(imageId: number, skippedOtherwise: Prisma.Sql) {
  const row = await dbWrite.$queryRaw<
    {
      leg: ModeratorWithheldLeg | null;
      ingestion: ImageIngestionStatus;
      blockedFor: string | null;
      nsfwLevel: number;
      needsReview: string | null;
      minor: boolean;
      poi: boolean;
    }[]
  >`
    SELECT CASE WHEN ${skippedOtherwise} THEN NULL ELSE (
        SELECT ${Prisma.raw(moderatorWithheldLegSql('i', { csamReview: false }))}
        FROM (SELECT "Image".*) i
      ) END AS leg,
      ingestion, "blockedFor", "nsfwLevel", "needsReview", minor, poi
    FROM "Image" WHERE id = ${imageId}
  `.catch(() => null);
  if (row === null) return null;
  return row?.[0]?.leg ? { ...row[0], leg: row[0].leg } : undefined;
}

/** Never throws: the block has landed, and a failure leaves the song as it was. */
async function holdSongOfCsamBlockedCover(imageId: number) {
  // One immediate retry before logging.
  await withRetries(() => dbWrite.$transaction((tx) => holdSongsOfCovers(tx, [imageId])), 1).catch(
    (error: Error) =>
      logToAxiom({ type: 'error', name: 'song-csam-hold', imageId, message: error.message })
  );
}

/**
 * Resolve and persist the final state of the image row, returning the bits the
 * post-update side effects need. Three terminal shapes:
 *  - `blocked` (legacy mediaRating hard block, already written by the caller): only
 *    stamp provenance — re-auditing would recompute nsfwLevel/ingestion and silently
 *    un-block the image. A *prior* block is decided again by the verdict, within the
 *    conditions on the write below.
 *    imageScanning never passes `blocked`, so on that path only `audit.blockedFor` and
 *    moderation rules re-block.
 *  - `audit.blockedFor` (prompt TOS/CSAM): block.
 *  - otherwise: Scanned, with moderation rules applied last so a rule Block/Hold
 *    takes precedence over the audit decision.
 */
export async function resolveScanOutcome({
  image,
  blocked,
  pHash,
  workflowId,
  prompt,
  negativePrompt,
  fixed,
  axes,
  ageFrames,
  flagFrames,
  log = LEGACY_SCAN_LOG,
}: {
  image: ScanImage;
  blocked?: { reason: string | null };
  pHash?: bigint;
  workflowId: string;
  prompt?: string;
  negativePrompt?: string;
  /**
   * For media with nothing to audit (a song has no tags): the level to store, and the reason when the
   * scan blocked it, and the metadata to store with the verdict. Replaces the tag audit; every guard
   * below still runs.
   */
  fixed?: {
    nsfwLevel: number;
    blockedFor?: string;
    metadata?: Record<string, unknown>;
    /** The scan found a minor involved, which the image row records as `minor`. */
    minor?: boolean;
  };
  /** Rating axes, written with the verdict while `image-axis-shadow-write` is on. */
  axes?: RatingAxes;
  /** The age classifier's verdict per frame; none reads as unknown. */
  ageFrames?: AgeVerdict[];
  /** The flags the scan set, per frame. */
  flagFrames?: ScanFrameFlags[];
  log?: ScanLog;
}): Promise<ScanOutcome> {
  const updatedAt = new Date();
  const axesSet = await nsfwAxesScanSet({ imageId: image.id, axes, workflowId });
  const axesTarget = { imageId: image.id, workflowId };

  if (blocked) {
    await writeWithNsfwAxes(
      (axesTerm) => dbWrite.$executeRaw`
      UPDATE "Image"
      SET
        "updatedAt" = ${updatedAt},
        "pHash" = COALESCE(${pHash ?? null}, "pHash"),
        "scanJobs" = jsonb_set(COALESCE("scanJobs", '{}'), '{workflowId}', ${JSON.stringify(
          workflowId
        )}::jsonb) - 'rescanSent' - ${RESCAN_OF_SCANNED_KEY}::text${axesTerm}
      WHERE id = ${image.id}
    `,
      axesSet,
      axesTarget
    );
    // The caller's block write keeps a stored CSAM reason. Read the row as stored now, not as
    // loaded: a moderator can lift that block while the scan runs. A failed read falls back to the
    // loaded copy, so a CSAM reason is never dropped for want of a read.
    const stored = await dbWrite.$queryRaw<{ blockedFor: string | null }[]>`
      SELECT i."blockedFor" FROM "Image" i WHERE i.id = ${image.id}
    `.then(
      ([row]) => row?.blockedFor ?? null,
      () => image.blockedFor
    );
    const blockedFor = stored && blockedForNamesCsam(stored) ? stored : blocked.reason;
    if (blockedForNamesCsam(blockedFor)) await holdSongOfCsamBlockedCover(image.id);
    return { ingestion: ImageIngestionStatus.Blocked, blockedFor, reviewKey: null };
  }

  // A collection judge's floor, read before the audit so its checks run at the level the image
  // will be written at, not only the level its tags carry.
  const floorLevel = fixed
    ? 0
    : await dbWrite.$queryRaw<{ judgeFloor: number }[]>`
        SELECT ${judgeRatingFloorSql()} AS "judgeFloor" FROM "Image" WHERE id = ${image.id}
      `.then(([row]) => (typeof row?.judgeFloor === 'number' ? row.judgeFloor : 0));
  const ratingLocked = image.nsfwLevelLocked && image.nsfwLevel !== 0;
  const audit = fixed
    ? fixedAudit(fixed)
    : await auditScanResults({
        imageId: image.id,
        userId: image.userId,
        prompt,
        negativePrompt,
        floorLevel,
        ageFrames: ageFrames ?? [],
        flagFrames: flagFrames ?? [],
        lockedLevel: ratingLocked ? image.nsfwLevel : undefined,
        isVideo: image.type === MediaType.video,
      });
  let reviewKey = audit.reviewKey ?? null;

  const toUpdate: Prisma.ImageUpdateInput = { updatedAt, pHash };
  // Set before the verdict: a block that dropped minor/poi would leave a later-unblocked image unflagged.
  toUpdate.minor = audit.minor;
  toUpdate.poi = audit.poi;

  const now = new Date();
  if (!image.scannedAt) toUpdate.scannedAt = now;
  else if (
    !(image.metadata as any)?.skipScannedAtReassignment &&
    image.ingestion !== 'Rescan' &&
    new Date(image.createdAt).getTime() >= decreaseDate(now, 7, 'days').getTime()
  )
    toUpdate.scannedAt = now;
  else toUpdate.scannedAt = image.scannedAt;

  if (audit.blockedFor) {
    // A block outranks a locked rating: it is a ToS decision, not a rating.
    toUpdate.ingestion = ImageIngestionStatus.Blocked;
    toUpdate.blockedFor = audit.blockedFor;
    toUpdate.nsfwLevel = NsfwLevel.Blocked;
  } else {
    toUpdate.ingestion = ImageIngestionStatus.Scanned;
    toUpdate.needsReview = reviewKey;
    toUpdate.blockedFor = null;
    // Respect a manually-locked nsfw level — never overwrite it from the scan. A lock on no rating
    // (level 0) is not a rating, so the scan's level stands and the lock is dropped in the write.
    toUpdate.nsfwLevel = ratingLocked ? image.nsfwLevel : audit.nsfwLevel;
  }

  // Moderation rules can block the image, hold it for review, or annotate its
  // metadata with the matched rule. Applied after the scan audit so a Block/Hold
  // takes precedence over the audit's own decision.
  const modRule = await evaluateImageModRules(image, audit.tags);
  let ruleBlocked = false;
  let metadataUpdate: Record<string, any> | undefined = fixed?.metadata;
  if (modRule) {
    metadataUpdate = modRule.metadata;
    if (modRule.ingestion) toUpdate.ingestion = modRule.ingestion;
    if (modRule.nsfwLevel != null) toUpdate.nsfwLevel = modRule.nsfwLevel;
    if (modRule.blockedFor) toUpdate.blockedFor = modRule.blockedFor;
    if (modRule.needsReview !== undefined) {
      toUpdate.needsReview = modRule.needsReview;
      if (typeof modRule.needsReview === 'string') reviewKey = modRule.needsReview;
    }
    // The owner is told only of a rule block (not a Hold), after the write below.
    ruleBlocked = modRule.ingestion === ImageIngestionStatus.Blocked;
  }

  // Decided by this verdict (audit or rule). The appeal and hold branches below only keep a block
  // the row already has, which must not turn a grace block into a permanent one.
  const blocking = toUpdate.ingestion === ImageIngestionStatus.Blocked;

  // Read fresh, not from `image`: a moderator can lift or set a block while the scan runs. Only a
  // verdict that does not block reads it, as both checks below keep a block only then.
  const [current] = blocking
    ? []
    : await dbWrite.$queryRaw<
        { ingestion: ImageIngestionStatus; blockedFor: string | null; nsfwLevel: number }[]
      >`
        SELECT i.ingestion, i."blockedFor", i."nsfwLevel" FROM "Image" i WHERE i.id = ${image.id}
      `;

  // The appeal is the open decision on this image's block: a scan may tighten it, never lift it.
  // A rescan request may already have cleared `ingestion` and `blockedFor`; it leaves the Blocked level.
  if ((await getPendingAppealImageIds([image.id])).size) {
    toUpdate.needsReview = 'appeal';
    reviewKey = 'appeal';
    if (current && hasBlockMarker(current) && toUpdate.ingestion !== ImageIngestionStatus.Blocked) {
      toUpdate.ingestion = ImageIngestionStatus.Blocked;
      toUpdate.blockedFor = current.blockedFor ?? BlockedReason.Moderated;
      toUpdate.nsfwLevel = NsfwLevel.Blocked;
    }
  }

  // This review flag outranks an appeal and is only ever lifted by a moderator, never by a scan. The
  // SET re-checks the stored value for a flag that lands after the image was loaded.
  if (image.needsReview === 'csam') {
    toUpdate.needsReview = 'csam';
    reviewKey = 'csam';
  }

  // A block on a banned owner's image is that decision, not a stale automated one, so a scan never
  // lifts it. Uses `current`: the ban can block the row after this scan loaded it.
  if (toUpdate.ingestion !== ImageIngestionStatus.Blocked) {
    if (current && hasBlockMarker(current) && (await isBlockKeptByBan(image.id))) {
      toUpdate.ingestion = ImageIngestionStatus.Blocked;
      toUpdate.blockedFor = current.blockedFor ?? BlockedReason.Moderated;
      toUpdate.nsfwLevel = NsfwLevel.Blocked;
    }
  }

  let scanLevel = toUpdate.nsfwLevel as number;
  // The rule's keys, merged over the stored row so no other key is replaced.
  const metadataJson = metadataUpdate ? JSON.stringify(metadataUpdate) : null;
  // Decided on the row, so a stored CSAM block holds whatever this scan loaded or decided.
  const csamBlocked = csamBlockedSql();
  // The CSAM block the row holds once this write lands: the stored one, or one this verdict writes.
  const csamAfterWrite = Prisma.sql`(${csamBlocked} OR ${blockedForNamesCsam(
    toUpdate.blockedFor as string | undefined
  )})`;
  // A block outlives an account restore (every write that lands drops the breadcrumbs); anything
  // else leaves a grace-blocked row as it is.
  const metadataSet = Prisma.sql`CASE WHEN ${metadataJson}::jsonb IS NULL OR ${csamBlocked} THEN "metadata"
        ELSE COALESCE("metadata", '{}'::jsonb) || ${metadataJson}::jsonb END`;
  const lifting = toUpdate.ingestion !== ImageIngestionStatus.Blocked;
  // Blocked/Error/NotFound rows a block marker keeps: the verdict skips them (CSAM is left to csamBlocked below).
  const keptFromScan = Prisma.sql`(COALESCE("ingestion" IN ('Blocked'::"ImageIngestionStatus", 'Error'::"ImageIngestionStatus", 'NotFound'::"ImageIngestionStatus"), false)
    AND ${scanKeepsRowSql('Image')} AND NOT ${csamBlocked})`;
  // Only a moderator with the CSAM grant lifts what is withheld from moderators without it. A
  // stored CSAM block is not lifted by this write (csamBlocked above), so it still lands.
  const notWithheld = Prisma.sql`(${csamBlocked} OR ${Prisma.raw(
    notWithheldTargetSql({ csamReview: false })
  )})`;
  // A missing hash is filled first, so the fence below reads the one this scan found; a stored
  // hash is never replaced on a row the fence may refuse.
  if (lifting && pHash != null)
    await dbWrite.$executeRaw`
      UPDATE "Image" SET "pHash" = COALESCE("pHash", ${pHash}) WHERE id = ${image.id} AND "pHash" IS NULL
    `.catch((error: Error) => {
      logToAxiom({
        type: 'error',
        name: 'scan-fill-phash',
        imageId: image.id,
        message: error.message,
      });
      return 0;
    });
  let rowsWritten: number | undefined;
  await writeWithNsfwAxes(
    async (axesTerm) =>
      (rowsWritten = await dbWrite.$executeRaw`
    UPDATE "Image"
    SET
      "updatedAt" = ${toUpdate.updatedAt},
      "pHash" = ${pHash ?? null},
      "ingestion" = CASE WHEN ${csamBlocked} THEN 'Blocked'::"ImageIngestionStatus"
        ELSE ${ingestionAfterVerdictSql(toUpdate.ingestion as string)} END,
      "blockedFor" = CASE WHEN ${csamBlocked} THEN "blockedFor"
        ELSE ${(toUpdate.blockedFor as string) ?? null} END,
      "nsfwLevel" = CASE WHEN ${csamBlocked} THEN ${Prisma.raw(String(NsfwLevel.Blocked))}
        -- A rating locked since the image was loaded stands over a rating, never over a block; a
        -- lock that holds no level does not stand.
        WHEN "nsfwLevelLocked" AND "nsfwLevel" <> 0
          AND ${scanLevel}::int <> ${Prisma.raw(String(NsfwLevel.Blocked))} THEN "nsfwLevel"
        ELSE ${scanLevel}::int END,
      -- Every way the row ends Blocked, a stored CSAM block included, settles its review as any block does.
      "needsReview" = CASE WHEN ${csamBlocked} THEN ${reviewKeyAfterSql(
        'block',
        (toUpdate.needsReview as string) ?? null
      )} ELSE ${reviewKeyAfterSql(
        lifting ? 'verdict' : 'block',
        (toUpdate.needsReview as string) ?? null,
        csamAfterWrite
      )} END,
      "nsfwLevelLocked" = "nsfwLevelLocked" AND "nsfwLevel" <> 0,
      -- Only a moderator clears these.
      "minor" = "minor" OR ${(toUpdate.minor as boolean) ?? false},
      "poi" = "poi" OR ${(toUpdate.poi as boolean) ?? false},
      "scannedAt" = ${(toUpdate.scannedAt as Date) ?? null},
      "metadata" = ${withoutGraceMarkersSql(metadataSet)},
      "scanJobs" = jsonb_set(COALESCE("scanJobs", '{}'), '{workflowId}', ${JSON.stringify(
        workflowId
      )}::jsonb) - 'rescanSent' - ${RESCAN_OF_SCANNED_KEY}::text${axesTerm}
    WHERE id = ${image.id}${blocking ? Prisma.empty : Prisma.sql` AND NOT ${graceBlockedSql}`}${
        lifting
          ? Prisma.sql` AND NOT ${blockKeptByBanSql(
              'Image'
            )} AND NOT ${keptFromScan} AND ${notWithheld}`
          : Prisma.empty
      }
  `),
    axesSet,
    axesTarget
  );
  const refusal =
    lifting && rowsWritten === 0
      ? await withheldLegOfSkippedLift(
          image.id,
          Prisma.sql`(${graceBlockedSql} OR ${blockKeptByBanSql('Image')} OR ${keptFromScan})`
        )
      : undefined;
  if (refusal !== undefined)
    logToAxiom(
      {
        type: 'warning',
        name: 'scan-lift-withheld',
        imageId: image.id,
        leg: refusal?.leg ?? 'unknown',
        webhook: log.name,
      },
      'webhooks'
    );
  if (refusal) {
    // A refused verdict still takes what only tightens: the flags, and a higher level on a rated,
    // unlocked row (an unrated row stays out of every feed until it is rated).
    const [tightened] = await dbWrite.$queryRaw<
      {
        ingestion: ImageIngestionStatus;
        blockedFor: string | null;
        nsfwLevel: number;
        minor: boolean;
        poi: boolean;
      }[]
    >`
      UPDATE "Image" SET
        "minor" = "minor" OR ${(toUpdate.minor as boolean) ?? false},
        "poi" = "poi" OR ${(toUpdate.poi as boolean) ?? false},
        "nsfwLevel" = CASE WHEN "nsfwLevelLocked" OR "nsfwLevel" = 0 THEN "nsfwLevel"
          ELSE GREATEST("nsfwLevel", ${scanLevel}::int) END
      WHERE id = ${image.id}
      RETURNING ingestion, "blockedFor", "nsfwLevel", minor, poi
    `.catch((error: Error) => {
      logToAxiom({
        type: 'error',
        name: 'scan-refused-tighten',
        imageId: image.id,
        message: error.message,
      });
      return [];
    });
    const row = tightened ?? refusal;
    const changed =
      row.nsfwLevel !== refusal.nsfwLevel || row.minor !== refusal.minor || row.poi !== refusal.poi;
    return {
      ingestion: row.ingestion,
      nsfwLevel: row.nsfwLevel,
      blockedFor: row.blockedFor,
      reviewKey: refusal.needsReview,
      refused: refusal.leg,
      ...(changed && { tightened: { minor: row.minor && !refusal.minor } }),
    };
  }
  if (!blocking && rowsWritten === 0) {
    // Skipped as grace-blocked, kept from the scan, or blocked by a ban or hold since the read: the hash is still kept (a later block reads it), and the outcome is
    // the row as it stands, so no Scanned effects run.
    await dbWrite.$executeRaw`
      UPDATE "Image" SET "pHash" = ${
        refusal === null
          ? Prisma.sql`COALESCE("pHash", ${pHash ?? null})`
          : Prisma.sql`COALESCE(${pHash ?? null}, "pHash")`
      } WHERE id = ${image.id}
    `.catch((error: Error) => {
      logToAxiom({
        type: 'error',
        name: 'scan-skipped-phash',
        imageId: image.id,
        message: error.message,
      });
      return 0;
    });
    // A skipped row still takes what the scan adds; nothing is cleared.
    await dbWrite.$executeRaw`
      UPDATE "Image" SET
        "minor" = "minor" OR ${(toUpdate.minor as boolean) ?? false},
        "poi" = "poi" OR ${(toUpdate.poi as boolean) ?? false},
        "needsReview" = ${reviewKeyAfterSkipSql(reviewKey)}
      WHERE id = ${image.id} AND ${keptFromScan} AND NOT ${graceBlockedSql}
    `.catch((error: Error) => {
      logToAxiom({
        type: 'error',
        name: 'scan-skipped-flags',
        imageId: image.id,
        message: error.message,
      });
      return 0;
    });
    await queueCdnAccessSyncWhen(image.id, keptFromScan, 'scan-skip-cdn-sync');
    const rows = await dbWrite.$queryRaw<
      { ingestion: ImageIngestionStatus; blockedFor: string | null; nsfwLevel: number }[]
    >`
      SELECT ingestion, "blockedFor", "nsfwLevel" FROM "Image" WHERE id = ${image.id}
    `.catch(() => null);
    // A failed read is reported blocked, the stricter outcome; no row at all means the image is
    // gone, and the verdict is reported as before.
    const kept =
      rows === null
        ? {
            ingestion: ImageIngestionStatus.Blocked,
            blockedFor: BlockedReason.Moderated,
            nsfwLevel: NsfwLevel.Blocked,
          }
        : rows?.[0];
    if (kept) {
      toUpdate.ingestion = kept.ingestion;
      toUpdate.blockedFor = kept.blockedFor;
      toUpdate.nsfwLevel = scanLevel = kept.nsfwLevel;
    }
    // The row may be withheld: it is reported as it stands, and nothing that follows a lift runs.
    if (refusal === null)
      return {
        ingestion: toUpdate.ingestion as ImageIngestionStatus,
        nsfwLevel: toUpdate.nsfwLevel as number,
        blockedFor: (toUpdate.blockedFor as string | null) ?? null,
        reviewKey: image.needsReview,
        refused: 'unknown',
      };
  }
  if (!blocking && rowsWritten && hasBlockMarker(image))
    await queueCdnAccessSyncWhen(
      image.id,
      Prisma.sql`"ingestion" = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"`,
      'scan-lift-cdn-sync'
    );
  // The side effects follow the row as written, not the verdict above: a Scanned outcome queues the
  // image for Knights review and signals its owner, though the guard kept the row CSAM-blocked. The
  // verdict has landed, so a failed read must not turn it into a scan error.
  const [written] = await dbWrite.$queryRaw<{ blockedFor: string | null }[]>`
    SELECT "blockedFor" FROM "Image" WHERE id = ${image.id}
  `.catch((error: Error) => {
    logToAxiom({
      type: 'error',
      name: 'scan-outcome-read-back',
      imageId: image.id,
      message: error.message,
    });
    return [];
  });
  // Not awaited: a slow replica must not hold up the outcome.
  void logScanAfterReview(image, toUpdate).catch(() => undefined);
  if (written?.blockedFor && blockedForNamesCsam(written.blockedFor)) {
    toUpdate.ingestion = ImageIngestionStatus.Blocked;
    toUpdate.blockedFor = written.blockedFor;
    toUpdate.nsfwLevel = scanLevel = NsfwLevel.Blocked;
  }
  // A CSAM block is decided only in a moderator's CSAM review, so its owner gets no rule notice.
  if (ruleBlocked && !blockedForNamesCsam(toUpdate.blockedFor as string | undefined))
    await notifyImageAutoBlocked({
      imageId: image.id,
      userId: image.userId,
      reason: modRule?.ruleReason,
      logName: log.name,
      type: image.type,
    });

  // A collection judge's rating is a floor under an unlocked, unblocked level. Read from the row
  // after the write above, so a rating that landed after this scan loaded the image still holds; the
  // judge write takes the greater level too, so either order ends at the higher of the two. A floor
  // above the level the audit ran at sends the image back for a rescan, so its checks run there.
  let nsfwLevel = scanLevel;
  // What the guarded assignment above left. A row loaded as NotFound is read back, because a
  // rescan request may have moved it before the write and the Scanned effects must then run.
  // shortcut: a row that turned NotFound after the load is still reported Scanned.
  let ingestion = ingestionKeptAfterVerdict(
    image.ingestion,
    toUpdate.ingestion as ImageIngestionStatus
  );
  if (ingestion === ImageIngestionStatus.NotFound) {
    const [row] = await dbWrite.$queryRaw<{ ingestion?: ImageIngestionStatus }[]>`
      SELECT "ingestion" FROM "Image" WHERE id = ${image.id}
    `.catch(() => []); // the verdict has landed: a failed read-back must not turn it into a scan error
    ingestion = row?.ingestion ?? ingestion;
  }
  if (scanLevel !== NsfwLevel.Blocked && !ratingLocked) {
    const floor = judgeRatingFloorSql();
    const rescan = Prisma.sql`(${floor} > ${audit.checkedLevel}::int AND ${floor} > ${sfwBrowsingLevelsFlag}::int)`;
    const minorAtFloor = Prisma.sql`(COALESCE(("scanJobs"->'hasMinor')::boolean, false)
      AND ${floor} > 1 AND ${floor} < ${NsfwLevel.Blocked})`;
    try {
      const [raised] = await dbWrite.$queryRaw<
        { nsfwLevel: number; ingestion: ImageIngestionStatus }[]
      >`
        UPDATE "Image" SET
          -- A rescan keeps the level until its checks have run at the floor; it applies it then.
          "nsfwLevel" = CASE WHEN ${rescan} THEN "nsfwLevel" ELSE ${floor} END,
          ingestion = CASE WHEN ${rescan} THEN ${
        ImageIngestionStatus.Rescan
      }::"ImageIngestionStatus"
            ELSE ingestion END,
          "needsReview" = ${reviewKeyAfterSql(
            'verdict',
            Prisma.sql`CASE WHEN ${minorAtFloor} THEN 'minor' END`
          )},
          "minor" = "minor" OR ${minorAtFloor}
        WHERE id = ${image.id}
          AND NOT "nsfwLevelLocked"
          AND ingestion NOT IN (
            ${ImageIngestionStatus.Blocked}::"ImageIngestionStatus",
            ${ImageIngestionStatus.NotFound}::"ImageIngestionStatus"
          )
          AND "blockedFor" IS NULL
          AND "nsfwLevel" != ${NsfwLevel.Blocked}
          AND ${floor} > "nsfwLevel"
        RETURNING "nsfwLevel", ingestion
      `;
      if (typeof raised?.nsfwLevel === 'number') {
        nsfwLevel = raised.nsfwLevel;
        ingestion = raised.ingestion;
      }
    } catch (error) {
      // The verdict above has landed; a failure here must not turn it into a scan error. Where the
      // floor sits above the level the checks ran at, the image is still sent back for a rescan (a
      // queue row alone is pruned for a Scanned image; the Rescan state queues it).
      logToAxiom({
        type: 'error',
        name: 'scan-judge-floor',
        imageId: image.id,
        message: (error as Error).message,
      });
      await dbWrite.$executeRaw`
        UPDATE "Image" SET ingestion = ${ImageIngestionStatus.Rescan}::"ImageIngestionStatus"
        WHERE id = ${image.id}
          AND ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
          AND NOT "nsfwLevelLocked"
          AND "blockedFor" IS NULL
          AND "needsReview" IS NULL
          AND ${rescan}
      `.catch(() => null);
      await dbWrite.$executeRaw`
        INSERT INTO "JobQueue" (type, "entityType", "entityId")
        VALUES ('ImageScan'::"JobQueueType", 'Image'::"EntityType", ${image.id})
        ON CONFLICT DO NOTHING
      `.catch(() => null);
    }
  }

  if (blockedForNamesCsam(toUpdate.blockedFor as string | null | undefined))
    await holdSongOfCsamBlockedCover(image.id);
  return {
    ingestion,
    nsfwLevel,
    blockedFor: (toUpdate.blockedFor as string) ?? null,
    reviewKey,
    audit,
  };
}

type AuditTag = {
  id: number;
  name: string;
  type?: TagType;
  nsfwLevel: number;
  confidence: number;
  source: TagSource;
};

async function withPromptKeywordTags(tags: AuditTag[], prompt?: string): Promise<AuditTag[]> {
  if (!prompt) return tags;
  const derived = await processTags({
    tags: tags
      .filter((tag) => tag.source !== TagSource.Computed)
      .map(({ name, confidence, source }) => ({ name, confidence, source })),
    prompt,
    promptKeywords: true,
  });
  const present = new Set(tags.map((tag) => tag.id));
  return [
    ...tags,
    ...derived
      .filter((tag) => !present.has(tag.id))
      .map(({ id, name, type, nsfwLevel, confidence, source }) => ({
        id,
        name,
        type,
        nsfwLevel,
        confidence,
        source,
      })),
  ];
}

/** The audit of media that has nothing to audit: no tags, no review, the level it was given. */
function fixedAudit({
  nsfwLevel,
  blockedFor,
  minor = false,
}: {
  nsfwLevel: number;
  blockedFor?: string;
  minor?: boolean;
}): Awaited<ReturnType<typeof auditScanResults>> {
  return {
    tags: [],
    nsfwLevel,
    checkedLevel: nsfwLevel,
    nsfw: false,
    minorTags: [],
    poiTags: [],
    reviewTags: [],
    tagReview: false,
    poiReview: false,
    minorReview: false,
    newUserReview: false,
    minor,
    poi: false,
    reviewKey: undefined,
    blockedFor,
    minorDecision: undefined,
  };
}

async function hasStandingMinorClear(imageId: number) {
  // primary: a replica can lag a ruling made moments before a rescan, and that ruling must hold.
  const [row] = await dbWrite.$queryRaw<{ stands: boolean }[]>`
    SELECT ${Prisma.raw(standingMinorClearSql('img.id'))} AS stands
    FROM (SELECT ${imageId}::int AS id) img
  `;
  return !!row?.stands;
}

async function readScanMinorReviewTags(): Promise<string[] | null> {
  try {
    return await getBlocklistData(BlocklistType.ScanMinorReviewTag);
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'scan-minor-review-tags-unreadable',
      message: (e as Error).message,
    });
    return null;
  }
}

async function auditScanResults(args: {
  imageId: number;
  userId: number;
  prompt?: string;
  negativePrompt?: string;
  /** A collection judge's level: every check below runs at no less than it, except that the
   *  realistic-flag rule reads a locked rating as it is. */
  floorLevel?: number;
  ageFrames: AgeVerdict[];
  flagFrames: ScanFrameFlags[];
  /** The image's locked rating, which this scan does not replace. */
  lockedLevel?: number;
  isVideo: boolean;
}) {
  // Moderator-managed benign phrases (proper nouns / technical terms that coincidentally
  // contain a detection token) are blanked up front so every downstream check — minor,
  // poi, blockedFor — sees the same cleaned text. A benign phrase is innocent content, so
  // it shouldn't feed any detector.
  const [prompt, negativePrompt] = await Promise.all([
    stripBenignPhrases(normalizeText(args.prompt), BlocklistType.PromptBenignPhrase),
    stripBenignPhrases(normalizeText(args.negativePrompt), BlocklistType.NegativeBenignPhrase),
  ]);
  const imageTags = await dbWrite.$queryRaw<AuditTag[]>`
    SELECT t.id, t.name, t."nsfwLevel", toi.confidence, toi.source
    FROM "TagsOnImageDetails" toi
    JOIN "Tag" t ON t.id = toi."tagId"
    WHERE toi."imageId" = ${args.imageId} AND toi.automated AND NOT toi.disabled
  `;
  const ratingLevel = Math.max(...[...imageTags.map((x) => x.nsfwLevel), 0]);
  // Prompt keywords no longer rate the image, but the checks below still read them, so no image is
  // checked less than when they did. The realistic-flag rule does not read them.
  const tags = await withPromptKeywordTags(imageTags, args.prompt);
  const nsfwLevel = Math.max(...[...tags.map((x) => x.nsfwLevel), 0], args.floorLevel ?? 0);
  const nsfw = nsfwLevel > sfwBrowsingLevelsFlag;
  const minorTags = tags.filter((tag) => isMinorTagName(tag.name));
  const usher = prompt ? readUsherInPrompt(prompt) : undefined;
  const promptPoi = includesPoi(usher?.prompt);
  const poiTags = tags.filter((tag) => {
    const name = tag.name.toLowerCase();
    // The prompt's own tag may be stored from a scan that read the word differently.
    if (name === 'usher' && tag.source === TagSource.Computed && usher) return promptPoi === name;
    return poiWords.includes(name);
  });
  const reviewTags = [
    ...tags.filter((tag) => tag.nsfwLevel === NsfwLevel.Blocked),
    ...getConditionalTagsForReview(tags, nsfwLevel),
  ];
  const minorRestrictedScan = isMinorRestrictedScanLevel(nsfwLevel);

  const tagReview = reviewTags.length > 0;
  let poiReview = poiTags.length > 0 || !!usher?.review;
  const imageTagIds = new Set(imageTags.map((tag) => tag.id));
  const tagRule = {
    minor: minorTags.length > 0,
    review: scanTagsNeedMinorReview({
      imageTags,
      promptTags: tags.filter((tag) => !imageTagIds.has(tag.id)),
      checkedLevel: nsfwLevel,
      signalTags:
        minorTags.length > 0 && !minorRestrictedScan ? await readScanMinorReviewTags() : null,
    }),
  };
  const ageVerdictOn = await isFlipt(FLIPT_FEATURE_FLAGS.SCAN_AGE_VERDICT, String(args.imageId));
  const explicitIds = new Set(explicitMinorTagIds);
  const explicitTags = tags.filter((tag) => explicitIds.has(tag.id));
  const explicit: MinorExplicitHit | undefined = explicitTags.length
    ? {
        stored: explicitTags.some((tag) => imageTagIds.has(tag.id)),
        prompt: explicitTags.some((tag) => !imageTagIds.has(tag.id)),
        newOnly: !explicitTags.some((tag) => isMinorTagName(tag.name)),
      }
    : undefined;
  const standingClearRuling = ageVerdictOn && (await hasStandingMinorClear(args.imageId));
  const minorDecision = decideMinor({
    on: ageVerdictOn,
    ageFrames: args.ageFrames,
    explicitTagHit: !!explicit,
    tagRule,
    checkedLevel: nsfwLevel,
    isVideo: args.isVideo,
    standingClearRuling,
  });
  let minorReview = minorDecision.review;

  // Read at the rating the image ends up with, which prompt keywords do not raise.
  const realisticMatch = readRealisticFlagMatch({
    frames: args.flagFrames,
    level: args.lockedLevel ?? Math.max(ratingLevel, args.floorLevel ?? 0),
  });
  const realisticApplied =
    !!realisticMatch?.flags.length &&
    (await isFlipt(FLIPT_FEATURE_FLAGS.SCAN_REALISTIC_FLAG_REVIEW, String(args.imageId))) &&
    !(ageVerdictOn ? standingClearRuling : await hasStandingMinorClear(args.imageId));
  if (realisticApplied) minorReview = true;
  let newUserReview = false;

  const inappropriate = includesInappropriate(
    { prompt, negativePrompt },
    nsfw || !!includesNsfw(normalizeText(args.prompt))
  );
  if (inappropriate === 'minor') minorReview = true;
  if (inappropriate === 'poi') poiReview = true;

  const associatedEntities = await getAssociatedEntities(args.imageId);
  // Associated poi/minor resources only escalate to review when the image is
  // nsfw — a sfw image with a poi/minor resource is still flagged (below) but
  // not queued for moderator review.
  if (associatedEntities.poi && nsfw) poiReview = true;
  if (associatedEntities.minor && minorRestrictedScan) minorReview = true;

  // The capture account is no one's new account: its captures get only the content keys.
  if (!minorReview && !poiReview && !tagReview && nsfw && !isFeedbackCaptureOwner(args.userId)) {
    newUserReview = await getIsNewUser(args.userId);
  }

  const minor = minorDecision.minor || !!associatedEntities.minor;
  const poi = poiTags.length > 0 || !!associatedEntities.poi || !!promptPoi;

  let reviewKey: string | undefined;
  if (poiReview) reviewKey = 'poi';
  else if (minorReview) reviewKey = 'minor';
  else if (tagReview) reviewKey = 'tag';
  else if (newUserReview) reviewKey = 'newUser';

  let blockedFor: string | undefined;
  if (nsfw && prompt) {
    // The post editor's own verdict, so the scan never blocks what the editor let through.
    let auditResult = auditPostImageMeta({ prompt }, nsfw);
    const ageHit = auditResult.success ? undefined : includesMinorAge(normalizeText(prompt));
    if (ageHit?.found && ageHit.age != null) {
      const decision = await decideAgeRegexHit({
        surface: 'post-scan',
        age: ageHit.age,
        prompt,
        source: 'other',
      });
      if (!decision.block) auditResult = auditPostImageMeta({ prompt: decision.withoutAge }, nsfw);
    }
    if (!auditResult.success)
      blockedFor = auditResult.blockedFor.join(',') ?? 'Failed audit, no explanation';
    else if (auditResult.softBlockedFor?.length)
      logToAxiom({
        name: 'image-prompt-soft-block-pass',
        type: 'info',
        userId: args.userId,
        imageId: args.imageId,
        details: {
          triggers: auditResult.softBlockedFor.map((word) => ({
            category: 'nsfw_blocklist',
            matchedWord: word,
          })),
        },
      });
  }

  return {
    tags,
    nsfwLevel: ratingLevel,
    /** The level the checks above ran at, the realistic-flag rule aside. */
    checkedLevel: nsfwLevel,
    nsfw,
    minorTags,
    poiTags,
    reviewTags,
    tagReview,
    poiReview,
    minorReview,
    newUserReview,
    minor,
    poi,
    reviewKey,
    blockedFor,
    minorDecision: {
      record: minorDecision.record,
      tagRuleMinor: tagRule.minor,
      explicit,
      realisticFlags: realisticMatch && { ...realisticMatch, applied: realisticApplied },
    } as MinorAuditDecision | undefined,
  };
}

export async function getAssociatedEntities(imageId: number) {
  const [result] = await dbWrite.$queryRaw<
    { poi: boolean; minor: boolean; hasResource: boolean }[]
  >`
    WITH to_check AS (
      -- Check based on associated resources
      SELECT
        SUM(IIF(m.poi, 1, 0)) > 0 "poi",
        SUM(IIF(m.minor, 1, 0)) > 0 "minor",
        true "hasResource"
      FROM "ImageResourceNew" ir
      JOIN "ModelVersion" mv ON ir."modelVersionId" = mv.id
      JOIN "Model" m ON m.id = mv."modelId"
      WHERE ir."imageId" = ${imageId}
      UNION
      -- Check based on associated bounties
      SELECT
        SUM(IIF(b.poi, 1, 0)) > 0 "poi",
        false "minor",
        false "hasResource"
      FROM "Image" i
      JOIN "ImageConnection" ic ON ic."imageId" = i.id
      JOIN "Bounty" b ON ic."entityType" = 'Bounty' AND b.id = ic."entityId"
      WHERE ic."imageId" = ${imageId}
      UNION
      -- Check based on associated bounty entries
      SELECT
        SUM(IIF(b.poi, 1, 0)) > 0 "poi",
        false "minor",
        false "hasResource"
      FROM "Image" i
      JOIN "ImageConnection" ic ON ic."imageId" = i.id
      JOIN "BountyEntry" be ON ic."entityType" = 'BountyEntry' AND be.id = ic."entityId"
      JOIN "Bounty" b ON b.id = be."bountyId"
      WHERE ic."imageId" = ${imageId}
      UNION
      -- Check based on the model whose description holds the image
      SELECT
        SUM(IIF(m.poi, 1, 0)) > 0 "poi",
        SUM(IIF(m.minor, 1, 0)) > 0 "minor",
        false "hasResource"
      FROM "ImageConnection" ic
      JOIN "Model" m ON ic."entityType" IN ('Model', 'ModelSfw') AND m.id = ic."entityId"
      WHERE ic."imageId" = ${imageId}
    )
    SELECT bool_or(poi) "poi", bool_or(minor) "minor", bool_or("hasResource") "hasResource" FROM to_check;
  `;

  return result;
}

async function getIsNewUser(userId: number) {
  const [{ isNewUser }] =
    (await dbWrite.$queryRaw<{ isNewUser: boolean }[]>`
        SELECT is_new_user(CAST(${userId} AS INT)) "isNewUser";
      `) ?? [];
  return isNewUser;
}

// Moderation rules
// --------------------------------------------------
/**
 * Evaluate the image moderation rules and return the row changes they imply
 * (block / hold / metadata annotation). Pure of side effects — the caller is
 * responsible for persisting the changes and, on a Block, calling
 * `notifyImageAutoBlocked`.
 */
async function evaluateImageModRules(
  image: { meta: Prisma.JsonValue; metadata: Prisma.JsonValue },
  tags: { name: string }[]
) {
  const imageModRules = await getImagesModRules();
  if (!imageModRules.length) return;

  const tagNames = tags.map((x) => x.name);
  const meta = (image.meta ?? {}) as Prisma.JsonObject;
  const appliedRule = evaluateRules(imageModRules, { ...meta, tags: tagNames });
  if (!appliedRule || appliedRule.action === ModerationRuleAction.Approve) return;

  const result: {
    metadata: Record<string, any>;
    ruleReason?: string | null;
    ingestion?: ImageIngestionStatus;
    nsfwLevel?: NsfwLevel;
    blockedFor?: string;
    needsReview?: string | null;
  } = {
    // Only the rule's keys: the write merges them over the stored row.
    metadata: {
      ruleId: appliedRule.id,
      ruleReason: appliedRule.reason,
    },
    ruleReason: appliedRule.reason,
  };

  if (appliedRule.action === ModerationRuleAction.Block) {
    result.ingestion = RULE_BLOCK_STATE.ingestion;
    result.nsfwLevel = RULE_BLOCK_STATE.nsfwLevel;
    result.blockedFor = RULE_BLOCK_STATE.blockedFor;
    result.needsReview = RULE_BLOCK_STATE.needsReview;
  } else if (appliedRule.action === ModerationRuleAction.Hold) {
    result.needsReview = 'modRule';
  }

  return result;
}

// Post-update side effects
// --------------------------------------------------
const SONG_RATING_LOG: ScanLog = { name: 'song-rating', source: 'image-scan-pipeline' };

/**
 * Re-rates a decided song after one of its inputs changed (its cover, a lyrics verdict), with the
 * effects a scan verdict's level has.
 */
export async function rerateSong(songId: number, options?: SongRateOptions) {
  await rateSong(
    songId,
    async (nsfwLevel) => {
      const image = await loadImageForScan(songId);
      const outcome: ScanOutcome = {
        ingestion: ImageIngestionStatus.Scanned,
        nsfwLevel,
        blockedFor: null,
        reviewKey: image.needsReview,
      };
      await sendIngestionSignal({
        imageId: songId,
        userId: image.userId,
        ingestion: outcome.ingestion,
        nsfwLevel,
        log: SONG_RATING_LOG,
      });
      await applyIngestionSideEffects({ image, outcome });
    },
    options
  );
}

/** Never throws: the cover's own verdict has landed. */
async function rerateSongOfCover(coverId: number) {
  try {
    const songId = await songOfCover(coverId);
    if (songId !== null) await rerateSong(songId);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: SONG_RATING_LOG.name,
      message: (error as Error).message,
      payload: { coverId },
    });
  }
}

export async function applyIngestionSideEffects({
  image,
  outcome,
}: {
  image: ScanImage;
  outcome: ScanOutcome;
}) {
  if (outcome.refused) {
    if (outcome.tightened) await followRefusedTightening(image, outcome.tightened);
    return;
  }
  if (outcome.reviewKey === MINOR_REVIEW_QUEUE) countScanMinorReview();
  if (image.type === MediaType.image && image.postId == null) await rerateSongOfCover(image.id);

  // handle blocked image updates
  if (outcome.ingestion === ImageIngestionStatus.Blocked) {
    await queueImageSearchIndexUpdate({
      ids: [image.id],
      action: SearchIndexUpdateQueueAction.Delete,
    });
    // A previously-cached Blocked image can still satisfy the showcase query
    // filters (needsReview IS NULL, nsfwLevel != 0) so drop it from the showcase.
    if (image.postId) await bustCachesForPosts(image.postId);
    await updateModel3DNsfwLevelForThumbnailImage({ imageId: image.id, postId: image.postId });
    // If this image belongs to a comic panel, the parent project may
    // have been search-indexed under the old (unblocked) state. Re-queue
    // it so the next index pass re-evaluates visibility against the
    // moderation gates in `comics.search-index.ts:WHERE`.
    await queueComicsForPanelImage(image.id);
    await refreshProfilePicturesForImages([image.id]);
    // No trigger watches a block, so the documents showing the image are queued here.
    await queueDocumentsForBlockedImages([image.id]);
    await evictHomeBlocksForImages({ imageIds: [image.id] });
    return;
  }

  // handle scanned image updates
  if (outcome.ingestion === ImageIngestionStatus.Scanned) {
    // Scanning is what makes an already-published image countable. Bust rather
    // than refresh: this fires once per image, so a re-query here would be N
    // identical counts for an N-image post.
    await userImageVideoCountCaches.bust(image.userId);
    await tagIdsForImagesCache.refresh(image.id);
    // A custom video thumbnail is cached under its video with this scan's level. The refresh in
    // insertTagsOnImageNew runs before the final nsfwLevel write, so it can cache the old one.
    const thumbnailParentId = (image.metadata as { parentId?: number } | null)?.parentId;
    if (thumbnailParentId) await thumbnailCache.refresh(thumbnailParentId);
    if (
      typeof image.metadata === 'object' &&
      (image.metadata as MediaMetadata | undefined)?.profilePicture
    ) {
      await refreshProfilePicturesForUsers([image.userId]);
    } else {
      // A rescan of an image picked as an avatar after its upload can change its rating too.
      await refreshProfilePicturesForImages([image.id]);
    }

    if (image.postId) {
      await updatePostNsfwLevel(image.postId);
      // Without this, the showcase cache stays empty until its 24h TTL for any model version whose images hadn't scanned yet on first read.
      await bustCachesForPosts(image.postId);
    }
    await updateModel3DNsfwLevelForThumbnailImage({ imageId: image.id, postId: image.postId });
    await updateComicNsfwLevelsForImage(image.id);
    // Refresh the comic project in the search index — even on a clean
    // Scanned, `needsReview` may have been set, which the index treats
    // as a visibility gate.
    await queueComicsForPanelImage(image.id);

    await queueImageSearchIndexUpdate({
      ids: [image.id],
      action: SearchIndexUpdateQueueAction.Update,
    });
    // The scan writes "minor", which no trigger watches. A changed flag requeues the articles and
    // comics through minorImageIds; otherwise they are queued here.
    const minorChanged = !!outcome.audit && !!outcome.audit.minor !== !!image.minor;
    if (!minorChanged) await queueArticlesAndComicsForImages([image.id]);
    await queueDocumentsForImageMinorChanges({
      levelImageIds: [image.id],
      ...(minorChanged && { minorImageIds: [image.id] }),
    });

    // Not awaited, and never allowed to throw: the shadow must not fail or slow ingestion.
    try {
      submitShadowSexualPromptScan({
        ...image,
        nsfwLevel: outcome.nsfwLevel ?? image.nsfwLevel,
      }).catch((e) => logShadowSexualPromptError(e, image.id));
    } catch (e) {
      logShadowSexualPromptError(e, image.id);
    }

    const { audit, reviewKey } = outcome;
    if (audit) {
      const tagsForReview = [...audit.poiTags, ...audit.minorTags, ...audit.reviewTags];
      // Only persist review-tags when the image is actually queued for review
      // (matches the legacy `if (reviewKey)` gate).
      if (reviewKey && tagsForReview.length > 0) {
        await createImageTagsForReview({
          imageId: image.id,
          tagIds: tagsForReview.map((x) => x.id),
        });
      }

      if (!reviewKey && image.type === 'image' && image.userId !== FEEDBACK_CAPTURE_OWNER_ID) {
        if (await isV1KnightsLive())
          await addToNewOrderQueue({ imageId: image.id, nsfw: audit.nsfw });
        await queueScanSampleForKnights({
          imageId: image.id,
          nsfw: audit.nsfw,
          modelRestricted: image.modelRestricted,
        });
      }
    }
  }
}

async function followRefusedTightening(image: ScanImage, { minor }: { minor: boolean }) {
  await queueImageSearchIndexUpdate({
    ids: [image.id],
    action: SearchIndexUpdateQueueAction.Update,
  });
  if (image.postId) {
    await updatePostNsfwLevel(image.postId);
    await bustCachesForPosts(image.postId);
  }
  if (!minor) await queueArticlesAndComicsForImages([image.id]);
  await queueDocumentsForImageMinorChanges({
    levelImageIds: [image.id],
    ...(minor && { minorImageIds: [image.id] }),
  });
}

const KONO_NSFW_SAMPLING_RATE = 0.3; // 30%
async function addToNewOrderQueue({ imageId, nsfw }: { imageId: number; nsfw: boolean }) {
  let shouldAddToQueue = true;
  let priority: 1 | 2 | 3 = 1;
  const rankType = NewOrderRankType.Knight;
  if (nsfw) {
    priority = 2;
    shouldAddToQueue = Math.random() < KONO_NSFW_SAMPLING_RATE;
  }
  if (shouldAddToQueue) {
    await addImageToQueue({
      imageIds: [imageId],
      rankType,
      priority,
    });
  }
}
