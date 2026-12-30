import { sql } from '@civitai/db/kysely';
import { isAgentReporter, type AgentReportWhere } from './agent-reporters';
import { dbRead } from './db';
import { listWithheldIds, withheldRow } from './retracted-media';
import { secondReviewIdsSql } from './second-review';
import { getClickhouse } from './clickhouse';
import { takePage } from './keyset-page';
import { getFlagClearHolds, type FlagClearHoldLeg } from './csam-flag-clear';
import {
  imagesVersion,
  imageVersion,
  removedNotDismissed,
  setAsideCounts,
  setAsideState,
  type SetAsideState,
} from './csam-queue-set-aside';
import { outOfCsamQueuePending as outOfPending } from '@civitai/db-queries/csam-queue';
import { pendingDeleteQueued } from '@civitai/db-queries/pending-deletes';
import {
  ownerAskedMinorReviewSql,
  ownerSelfFlagUnruledSql,
} from '@civitai/shared/minor-review-activity';
import type { MediaType } from '$lib/media/edge-url';
import { FLAG_KEPT_THROUGH_BLOCK, type ImageReviewType } from '$lib/image-review';
import { DEFAULT_REPORT_REASONS } from '$lib/reports';
import { onHeldTabText, songAppealImages } from './audio-review-count';
import { REPORT_ENTITIES } from './report-entities';
import {
  FEEDBACK_CAPTURE_METADATA_KEY,
  FEEDBACK_CAPTURE_OWNER_ID,
  isFeedbackCaptureOwner,
} from '@civitai/shared/feedback-capture';

export type ReviewTag = { id: number; name: string; nsfwLevel: number };

export type ImageReviewItem = {
  id: number;
  url: string;
  nsfwLevel: number;
  width: number | null;
  height: number | null;
  type: MediaType;
  needsReview: string | null;
  blockedFor: string | null;
  ingestion: string;
  minor: boolean;
  poi: boolean;
  modelRestricted: boolean;
  acceptableMinor: boolean;
  ruleReason: string | null;
  ruleId: number | null;
  profilePicture: boolean | null;
  /** The owner asked for a review of the minor flag, or set it themselves, since a moderator last ruled on it. */
  ownerAskedReview: boolean;
  /** Plain accept is refused: see `ownerSelfFlagUnruledSql`. */
  ownerSelfFlagged: boolean;
  prompt: string | null;
  negativePrompt: string | null;
  createdAt: Date;
  userId: number;
  username: string | null;
  postId: number | null;
  postTitle: string | null;
  entityType: string | null;
  entityId: number | null;
  mimeType: string | null;
  /** Raw `metadata` text, for the placeholder of a file that cannot be shown. */
  size: string | null;
  duration: string | null;
  /** `imageVersion`: what a dismissal from the CSAM queue is taken against. */
  version: string;
  reviewTags: ReviewTag[];
  /** Set on a feedback page capture: the report it came with and its reporter, never its subject. */
  capture: FeedbackCaptureStamp | null;
};

export type FeedbackCaptureStamp = {
  feedbackId: number | null;
  reporterId: number | null;
  reporterUsername: string | null;
};

const captureOwner = sql.lit(FEEDBACK_CAPTURE_OWNER_ID);
/** A stamp field of a capture row aliased `i`; null on any other image. */
const captureStampInt = (field: 'feedbackId' | 'reporterId') =>
  sql<number | null>`case when i."userId" = ${captureOwner}
    and (i.metadata -> ${FEEDBACK_CAPTURE_METADATA_KEY} ->> ${field}) ~ '^[1-9][0-9]{0,8}$'
    then (i.metadata -> ${FEEDBACK_CAPTURE_METADATA_KEY} ->> ${field})::int end`;

export async function getImageReviewQueue({
  needsReview,
  tagIds,
  excludedTagIds,
  browsingLevel,
  userId,
  modelId,
  capturesOnly,
  secondReview,
  cursor,
  limit,
}: {
  needsReview: ImageReviewType;
  tagIds?: number[];
  excludedTagIds?: number[];
  browsingLevel: number;
  /** One owner's images only. */
  userId?: number;
  /** Images made with any version of this model only; `'none'`, images with no model resource. */
  modelId?: number | 'none';
  /** Feedback page captures only. */
  capturesOnly?: boolean;
  /** Only the images marked for a second reviewer, or none of them; left out, both. */
  secondReview?: 'only' | 'none';
  cursor?: number;
  limit: number;
}): Promise<{ items: ImageReviewItem[]; nextCursor?: number }> {
  const setAside = needsReview === FLAG_KEPT_THROUGH_BLOCK ? await setAsideState(dbRead) : null;
  const fetched = await dbRead
    .selectFrom('Image as i')
    .innerJoin('User as u', 'u.id', 'i.userId')
    .leftJoin('Post as p', 'p.id', 'i.postId')
    // One ImageConnection per image (a multiply-connected image would otherwise duplicate rows + break
    // cursor paging). LATERAL … LIMIT 1 keeps it a correlated per-image lookup — a plain distinctOn
    // subquery would DISTINCT the whole (580k-row) table first (~370ms vs ~8ms).
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('ImageConnection as c')
          .select(['c.entityType', 'c.entityId'])
          .whereRef('c.imageId', '=', 'i.id')
          .limit(1)
          .as('ic'),
      (join) => join.onTrue()
    )
    .leftJoin('User as cr', (join) =>
      join.on(sql<boolean>`cr.id = ${captureStampInt('reporterId')}`)
    )
    .select([
      'i.id',
      'i.url',
      'i.nsfwLevel',
      'i.width',
      'i.height',
      'i.type',
      'i.needsReview',
      'i.blockedFor',
      'i.ingestion',
      'i.minor',
      'i.poi',
      'i.modelRestricted',
      'i.acceptableMinor',
      sql<string | null>`i.metadata ->> 'ruleReason'`.as('ruleReason'),
      sql<number | null>`(i.metadata ->> 'ruleId')::int`.as('ruleId'),
      sql<boolean | null>`(i.metadata ->> 'profilePicture')::boolean`.as('profilePicture'),
      // A minor-queue accept always logs a ruling, so an owner's request or own flag newer than every
      // ruling is one no moderator has ruled on yet. Only the minor queue takes these.
      (needsReview === 'minor'
        ? sql<boolean>`${sql.raw(ownerAskedMinorReviewSql('i.id'))}`
        : sql<boolean>`false`
      ).as('ownerAskedReview'),
      (needsReview === 'minor'
        ? sql<boolean>`${sql.raw(ownerSelfFlagUnruledSql('i'))}`
        : sql<boolean>`false`
      ).as('ownerSelfFlagged'),
      sql<string | null>`i.meta ->> 'prompt'`.as('prompt'),
      sql<string | null>`i.meta ->> 'negativePrompt'`.as('negativePrompt'),
      'i.createdAt',
      'i.userId',
      'u.username',
      'i.postId',
      'p.title as postTitle',
      'ic.entityType',
      'ic.entityId',
      'i.mimeType',
      sql<string | null>`i.metadata ->> 'size'`.as('size'),
      sql<string | null>`i.metadata ->> 'duration'`.as('duration'),
      imageVersion('i').as('version'),
      captureStampInt('feedbackId').as('captureFeedbackId'),
      captureStampInt('reporterId').as('captureReporterId'),
      'cr.username as captureReporterUsername',
    ])
    .where(inReviewQueue(needsReview, browsingLevel))
    .$if(!!tagIds?.length, (qb) =>
      qb.where(
        sql<boolean>`EXISTS (SELECT 1 FROM "TagsOnImageDetails" toi WHERE toi."imageId" = i.id AND toi."tagId" IN (${sql.join(
          tagIds!
        )}))`
      )
    )
    .$if(!!excludedTagIds?.length, (qb) =>
      qb.where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM "ImageTagForReview" toi WHERE toi."imageId" = i.id AND toi."tagId" IN (${sql.join(
          excludedTagIds!
        )}))`
      )
    )
    .$if(userId != null, (qb) => qb.where('i.userId', '=', userId!))
    .$if(modelId != null, (qb) =>
      qb.where(modelId === 'none' ? NO_MODEL_RESOURCE : madeWithModel(modelId!))
    )
    .$if(!!capturesOnly, (qb) => qb.where('i.userId', '=', FEEDBACK_CAPTURE_OWNER_ID))
    .$if(!!secondReview, (qb) =>
      qb.where(
        secondReview === 'only'
          ? sql<boolean>`i.id IN ${secondReviewIdsSql}`
          : sql<boolean>`i.id NOT IN ${secondReviewIdsSql}`
      )
    )
    .$if(setAside != null, (qb) => qb.where(sql<boolean>`not ${setAsideCounts('i', setAside!)}`))
    .$if(cursor != null, (qb) => qb.where('i.id', '<', cursor!))
    .orderBy('i.id', 'desc')
    .limit(limit + 1)
    .execute();

  const { items: rows, nextCursor } = takePage(fetched, limit, (r) => r.id);

  const ids = rows.map((r) => r.id);
  const tagsByImage = new Map<number, ReviewTag[]>();
  if (ids.length) {
    const tags = await dbRead
      .selectFrom('ImageTagForReview as itr')
      .innerJoin('Tag as t', 't.id', 'itr.tagId')
      .select(['itr.imageId', 't.id', 't.name', 't.nsfwLevel'])
      .where('itr.imageId', 'in', ids)
      .execute();
    for (const { imageId, ...tag } of tags) {
      const arr = tagsByImage.get(imageId) ?? [];
      arr.push(tag);
      tagsByImage.set(imageId, arr);
    }
  }

  return {
    items: rows.map(({ captureFeedbackId, captureReporterId, captureReporterUsername, ...r }) => ({
      ...r,
      reviewTags: tagsByImage.get(r.id) ?? [],
      capture: isFeedbackCaptureOwner(r.userId)
        ? {
            feedbackId: captureFeedbackId,
            reporterId: captureReporterId,
            reporterUsername: captureReporterUsername,
          }
        : null,
    })),
    nextCursor,
  };
}

/** Which images a review queue lists, for an `Image as i`: one fragment, so the by-model counts
 *  cannot drift from the grid they link to. needsReview + ingestion drive `Image_needsReview_index`. */
function inReviewQueue(needsReview: ImageReviewType, browsingLevel: number) {
  return sql<boolean>`(i."nsfwLevel" = 0 OR (i."nsfwLevel" & ${browsingLevel}) != 0)
    AND i."needsReview" = ${needsReview}
    AND i.ingestion IN (${sql.join(reviewQueueIngestion(needsReview))})
    ${
      // Audio review's Held tab decides these; the CSAM flag is not one it decides.
      needsReview === FLAG_KEPT_THROUGH_BLOCK ? sql`` : sql`AND NOT ${sql.raw(onHeldTabText('i'))}`
    }`;
}

const madeWithModel = (modelId: number) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "ImageResourceNew" ir JOIN "ModelVersion" mv ON mv.id = ir."modelVersionId"
    WHERE ir."imageId" = i.id AND mv."modelId" = ${modelId})`;
const NO_MODEL_RESOURCE = sql<boolean>`NOT EXISTS (SELECT 1 FROM "ImageResourceNew" ir WHERE ir."imageId" = i.id)`;

export const REVIEW_QUEUE_MODEL_LIMIT = 500;

export type ReviewQueueModel = {
  modelId: number;
  name: string;
  type: string;
  /** The model itself is flagged as depicting a real person. */
  poi: boolean;
  images: number;
  latestImageId: number;
};

/**
 * One review queue as one row per model its images were made with, PoI-flagged models first. An image
 * made with several models counts under each. `unlinked` is the images with no model resource at all
 * (flagged by their prompt, tags or a bounty). The filters are `getImageReviewQueue`'s, so a row's
 * count is what its `modelId` view lists.
 */
export async function getReviewQueueByModel({
  needsReview,
  browsingLevel,
}: {
  needsReview: ImageReviewType;
  browsingLevel: number;
}): Promise<{ models: ReviewQueueModel[]; unlinked: number; truncated: boolean }> {
  const inQueue = dbRead.selectFrom('Image as i').where(inReviewQueue(needsReview, browsingLevel));
  const [rows, unlinked] = await Promise.all([
    inQueue
      .innerJoin('ImageResourceNew as ir', 'ir.imageId', 'i.id')
      .innerJoin('ModelVersion as mv', 'mv.id', 'ir.modelVersionId')
      .innerJoin('Model as m', 'm.id', 'mv.modelId')
      .select([
        'm.id as modelId',
        'm.name',
        'm.type',
        'm.poi',
        sql<number>`count(DISTINCT i.id)::int`.as('images'),
        sql<number>`max(i.id)`.as('latestImageId'),
      ])
      .groupBy('m.id')
      .orderBy('m.poi', 'desc')
      .orderBy('images', 'desc')
      .orderBy('m.id')
      .limit(REVIEW_QUEUE_MODEL_LIMIT + 1)
      .execute(),
    inQueue
      .where(NO_MODEL_RESOURCE)
      .select(sql<number>`count(*)::int`.as('count'))
      .executeTakeFirstOrThrow(),
  ]);
  return {
    models: rows.slice(0, REVIEW_QUEUE_MODEL_LIMIT),
    unlinked: unlinked.count,
    truncated: rows.length > REVIEW_QUEUE_MODEL_LIMIT,
  };
}

/** The name of the model a `modelId` view is filtered to; null when there is no such model. */
export async function getModelName(modelId: number): Promise<string | null> {
  const row = await dbRead
    .selectFrom('Model')
    .select('name')
    .where('id', '=', modelId)
    .executeTakeFirst();
  return row?.name ?? null;
}

export async function getModerationRuleDefinitions(
  ruleIds: number[]
): Promise<Record<number, unknown>> {
  const ids = [...new Set(ruleIds)];
  if (!ids.length) return {};
  const rows = await dbRead
    .selectFrom('ModerationRule')
    .select(['id', 'definition'])
    .where('id', 'in', ids)
    .execute();
  return Object.fromEntries(rows.map((r) => [r.id, r.definition]));
}

export async function getReviewQueueTags(
  needsReview: ImageReviewType
): Promise<{ id: number; name: string }[]> {
  return dbRead
    .selectFrom('ImageTagForReview as itr')
    .innerJoin('Tag as t', 't.id', 'itr.tagId')
    .innerJoin('Image as i', 'i.id', 'itr.imageId')
    .where('i.needsReview', '=', needsReview)
    .select(['t.id', 't.name'])
    .distinct()
    .orderBy('t.name')
    .limit(100)
    .execute();
}

// A block keeps that flag, so its queue (and its count) must also list Blocked images, or they would
// be held with no way to reach them.
function reviewQueueIngestion(needsReview: ImageReviewType): ('Scanned' | 'Blocked')[] {
  return needsReview === FLAG_KEPT_THROUGH_BLOCK ? ['Scanned', 'Blocked'] : ['Scanned'];
}

export const CSAM_QUEUE_USER_LIMIT = 500;

export type CsamQueueHoldReason = FlagClearHoldLeg;

export type CsamQueueUser = {
  userId: number;
  username: string | null;
  flagged: number;
  /** Flagged and neither covered by a sent CSAM report nor set aside: the user's share of the badge. */
  pending: number;
  /** Flagged, removed and not yet dismissed, at any browsing level: what a bulk dismiss would take. */
  removed: number;
  /** `imagesVersion` of those images, which a bulk dismiss is taken against; null when none. */
  removedVersion: string | null;
  latestImageId: number;
  /** Newest `reportSentAt` of the user's CSAM reports; null when none was sent. */
  reportSentAt: Date | null;
  /** The user's newest sent image report, which a supplemental report refers to. */
  latestSentImageReportId: number | null;
  /** Any CSAM report row for the user, sent or not. */
  reported: boolean;
  /** The holds on the user's account; empty when there are none. */
  heldBy: CsamQueueHoldReason[];
  /** A feedback page capture is a row of its own, never grouped under the capture account. */
  capture: { imageId: number; feedbackId: number | null; removed: boolean } | null;
};

/** The CSAM review queue as one row per owning user, most pending first, at the browsing level of
 *  `getImageReviewQueue`. */
export async function getCsamQueueByUser({
  browsingLevel,
}: {
  browsingLevel: number;
}): Promise<{ users: CsamQueueUser[]; truncated: boolean }> {
  const setAside = await setAsideState(dbRead);
  // A capture shows someone else's content, so each is a group of its own, keyed by image.
  const groupKey = sql`case when i."userId" = ${captureOwner} then 'c' || i.id::text else i."userId"::text end`;
  const groups = await dbRead
    .selectFrom('Image as i')
    .select([
      sql<number>`min(i."userId")`.as('userId'),
      sql<number | null>`max(${captureStampInt('feedbackId')})`.as('captureFeedbackId'),
      // A report on a capture names whatever subject the moderator picked, so a capture is reported
      // when any report lists it. One image per capture group.
      sql<Date | null>`max(case when i."userId" = ${captureOwner} then (
        select max(r."reportSentAt") from "CsamReport" r
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(r.images) = 'array' then r.images else '[]'::jsonb end
        ) e
        where e ->> 'id' = i.id::text
      ) end)`.as('captureReportSentAt'),
      sql<boolean>`coalesce(bool_or(i."userId" = ${captureOwner} and exists (
        select 1 from "CsamReport" r
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(r.images) = 'array' then r.images else '[]'::jsonb end
        ) e
        where e ->> 'id' = i.id::text
      )), false)`.as('captureReported'),
      sql<boolean>`bool_or(i.ingestion = 'Blocked' and not ${setAsideCounts('i', setAside)})`.as(
        'removedNotDismissed'
      ),
      sql<number>`count(*)::int`.as('flagged'),
      sql<number>`(count(*) filter (where not ${outOfPending('i', setAside)}))::int`.as('pending'),
      sql<number>`max(i.id)`.as('latestImageId'),
    ])
    .where(sql<boolean>`(i."nsfwLevel" = 0 OR (i."nsfwLevel" & ${browsingLevel}) != 0)`)
    .where('i.needsReview', '=', FLAG_KEPT_THROUGH_BLOCK)
    .where('i.ingestion', 'in', reviewQueueIngestion(FLAG_KEPT_THROUGH_BLOCK))
    .groupBy(groupKey)
    .orderBy('pending', 'desc')
    .orderBy(sql`count(*)`, 'desc')
    .orderBy(groupKey)
    .limit(CSAM_QUEUE_USER_LIMIT + 1)
    .execute();

  const truncated = groups.length > CSAM_QUEUE_USER_LIMIT;
  const page = groups.slice(0, CSAM_QUEUE_USER_LIMIT);
  if (!page.length) return { users: [], truncated };
  // Account-level lookups never cover the capture account: it is no one's account.
  const userIds = [...new Set(page.map((g) => g.userId))].filter(
    (id) => !isFeedbackCaptureOwner(id)
  );
  const capture = (g: (typeof page)[number]) =>
    isFeedbackCaptureOwner(g.userId)
      ? {
          imageId: Number(g.latestImageId),
          feedbackId: g.captureFeedbackId,
          removed: g.removedNotDismissed,
        }
      : null;

  const none = userIds.length === 0;
  const [users, reports, removed, holds] = await Promise.all([
    none
      ? []
      : dbRead.selectFrom('User').select(['id', 'username']).where('id', 'in', userIds).execute(),
    none
      ? []
      : dbRead
          .selectFrom('CsamReport')
          .select([
            'userId',
            sql<Date | null>`max("reportSentAt")`.as('reportSentAt'),
            sql<number | null>`(array_agg(id order by "reportSentAt" desc) filter (
          where type = 'Image' and "reportSentAt" is not null and "reportId" is not null
        ))[1]`.as('latestSentImageReportId'),
          ])
          .where('userId', 'in', userIds)
          .groupBy('userId')
          .execute(),
    none
      ? []
      : removedNotDismissed(dbRead, setAside)
          .select([
            'i.userId',
            sql<number>`count(*)::int`.as('count'),
            imagesVersion('i').as('version'),
          ])
          .where('i.userId', 'in', userIds)
          .groupBy('i.userId')
          .execute(),
    getFlagClearHolds(userIds),
  ]);
  const removedByUser = new Map(removed.map((r) => [r.userId, r]));
  const usernames = new Map(users.map((u) => [u.id, u.username]));
  const reportsByUser = new Map(reports.map((r) => [r.userId, r]));

  return {
    users: page.map((g) => ({
      userId: g.userId,
      username: usernames.get(g.userId) ?? null,
      flagged: Number(g.flagged),
      pending: Number(g.pending),
      removed: Number(removedByUser.get(g.userId)?.count ?? 0),
      removedVersion: removedByUser.get(g.userId)?.version ?? null,
      latestImageId: Number(g.latestImageId),
      reportSentAt: isFeedbackCaptureOwner(g.userId)
        ? g.captureReportSentAt
        : reportsByUser.get(g.userId)?.reportSentAt ?? null,
      latestSentImageReportId: reportsByUser.get(g.userId)?.latestSentImageReportId ?? null,
      reported: isFeedbackCaptureOwner(g.userId) ? g.captureReported : reportsByUser.has(g.userId),
      heldBy: holds.get(g.userId) ?? [],
      capture: capture(g),
    })),
    truncated,
  };
}

// Excludes the `reported`/`appeal` buckets (own pages now) — UNIONing them seq-scans Report (~445ms vs ~2ms).
export async function getImageReviewCounts(): Promise<Record<string, number>> {
  const covered = outOfPending('Image', await setAsideState(dbRead));
  const rows = await dbRead
    .selectFrom('Image')
    .select('needsReview')
    // The CSAM queue counts only what is still pending, as its by-user page does.
    .select(
      sql<number>`count(*) filter (where "needsReview" <> ${FLAG_KEPT_THROUGH_BLOCK} or not ${covered})`.as(
        'count'
      )
    )
    .where('needsReview', 'is not', null)
    .where('needsReview', '!=', 'appeal')
    // Songs and own covers are left out: they are Audio review's Held tab's. The minor count includes
    // images marked "Second reviewer only", which that queue's default view leaves out.
    .where(
      sql<boolean>`("needsReview" = ${FLAG_KEPT_THROUGH_BLOCK} OR NOT ${sql.raw(
        onHeldTabText('"Image"')
      )})`
    )
    .where((eb) =>
      eb.or([
        eb('ingestion', '=', 'Scanned'),
        eb.and([eb('needsReview', '=', FLAG_KEPT_THROUGH_BLOCK), eb('ingestion', '=', 'Blocked')]),
      ])
    )
    .groupBy('needsReview')
    .execute();
  return Object.fromEntries(rows.map((r) => [r.needsReview!, Number(r.count)]));
}

export type ReportedImageItem = {
  id: number;
  url: string;
  nsfwLevel: number;
  width: number | null;
  height: number | null;
  type: MediaType;
  needsReview: string | null;
  minor: boolean;
  poi: boolean;
  modelRestricted: boolean;
  /** Removed already (`ingestion` Blocked): its report can only be closed, not acted on again. Not
   *  `ingestion` itself, which the queue page reads as a review-queue card's. */
  removed: boolean;
  blockedFor: string | null;
  /** Blocked by an automated moderation rule, which a report verdict may still lift. */
  ruleBlocked: boolean;
  userId: number;
  username: string | null;
  /** Its owner deleted it while a child-safety case held it; it goes once every such case closes. */
  deleteRequested: boolean;
  report: {
    id: number;
    reason: string;
    status: string;
    details: unknown;
    count: number;
    createdAt: Date;
    username: string | null;
    userId: number;
    agentFiled: boolean;
  };
};

/** Image `alias` was blocked by an automated moderation rule (one that blocks, or is gone), which a
 *  report verdict may still lift. Not for a row the account deletion parked. */
export const ruleBlockedSql = (alias: string) =>
  sql<boolean>`(${sql.ref(
    `${alias}.metadata`
  )} -> 'ruleId') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ModerationRule" mr WHERE mr.id::text = ${sql.ref(
    `${alias}.metadata`
  )}->>'ruleId' AND mr.action <> 'Block' AND NOT EXISTS (SELECT 1 FROM "ModerationRuleVersion" v WHERE v."ruleId" = mr.id AND v.action = 'Block')) AND (${sql.ref(
    `${alias}.metadata`
  )} -> 'accountDeletionPriorIngestion') IS NULL`;

// One row PER report (an image with N pending reports appears N times). Ordered by report.id ASC needs the
// `Report_pending_id_idx` partial index, or it seq-scans ~400k pending rows.
export async function getReportedImageQueue({
  browsingLevel,
  cursor,
  limit,
  reportId,
  agents,
}: {
  browsingLevel: number;
  cursor?: number;
  limit: number;
  /** Only, or all but, the reports agent accounts filed. Applied before the limit, so the cursor holds. */
  agents?: AgentReportWhere;
  /** One report, whatever its status or rating — what `reportActionPath` links to from User Lookup and
   *  the hand-off panels. Without it a link to a ruled report landed on an unrelated Pending list. */
  reportId?: number;
}): Promise<{ items: ReportedImageItem[]; nextCursor?: number }> {
  const deleteRequested = pendingDeleteQueued('Image', sql.ref('i.id'), { ownerAsked: true });
  const base = () =>
    dbRead
      .selectFrom('Image as i')
      .innerJoin('User as u', 'u.id', 'i.userId')
      .innerJoin('ImageReport as imgr', 'imgr.imageId', 'i.id')
      .innerJoin('Report as r', 'r.id', 'imgr.reportId')
      .innerJoin('User as ru', 'ru.id', 'r.userId')
      .select([
        'i.id',
        'i.url',
        'i.nsfwLevel',
        'i.width',
        'i.height',
        'i.type',
        'i.needsReview',
        'i.minor',
        'i.poi',
        'i.modelRestricted',
        'i.ingestion',
        'i.blockedFor',
        ruleBlockedSql('i').as('ruleBlocked'),
        'i.userId',
        'u.username',
        'r.id as reportId',
        'r.reason as reportReason',
        'r.status as reportStatus',
        'r.details as reportDetails',
        'r.createdAt as reportCreatedAt',
        sql<number>`coalesce(array_length(r."alsoReportedBy", 1), 0)`.as('reportCount'),
        'ru.username as reportUsername',
        'ru.id as reportUserId',
        deleteRequested.as('deleteRequested'),
      ])
      .$if(reportId != null, (qb) => qb.where('r.id', '=', reportId!))
      .$if(reportId == null, (qb) =>
        qb
          .where(sql<boolean>`(i."nsfwLevel" = 0 OR (i."nsfwLevel" & ${browsingLevel}) != 0)`)
          .where('r.status', '=', 'Pending')
          // The reasons the Reports badge counts (`report:image`), so the badge and this grid are one
          // number. Today it removes nothing: Automated reports are filed for other entity types.
          .where('r.reason', 'in', DEFAULT_REPORT_REASONS)
          // Songs are judged in Audio review (`/audio-review`). Before the limit, so the cursor holds.
          // A `?report=` deep link is not narrowed: it opens the one report it names, a song's too.
          .where('i.type', '<>', 'audio')
      )
      .$if(agents != null, (qb) =>
        qb.where('r.userId', agents!.mode === 'only' ? 'in' : 'not in', agents!.ids)
      )
      .orderBy('r.id', 'asc');

  // Reports on an image its owner deleted come first: it is kept only until its review is done. Up
  // to `limit` of them head page one and are left out of every page, so the cursor still runs on
  // report id alone and any beyond them stay in report order.
  const first = reportId == null ? await base().where(deleteRequested).limit(limit).execute() : [];
  const firstIds = first.map((r) => r.reportId);
  const fetched = await base()
    .$if(firstIds.length > 0, (qb) => qb.where('r.id', 'not in', firstIds))
    .$if(cursor != null, (qb) => qb.where('r.id', '>', cursor!))
    .limit(limit + 1)
    .execute();

  const { items: page, nextCursor } = takePage(fetched, limit, (r) => r.reportId);
  const rows = cursor == null ? [...first, ...page] : page;

  const items: ReportedImageItem[] = rows.map((r) => ({
    id: r.id,
    url: r.url,
    nsfwLevel: r.nsfwLevel,
    width: r.width,
    height: r.height,
    type: r.type,
    needsReview: r.needsReview,
    minor: r.minor,
    poi: r.poi,
    modelRestricted: r.modelRestricted,
    removed: r.ingestion === 'Blocked',
    blockedFor: r.blockedFor,
    ruleBlocked: !!r.ruleBlocked,
    userId: r.userId,
    username: r.username,
    deleteRequested: r.deleteRequested,
    report: {
      id: r.reportId,
      reason: String(r.reportReason),
      status: String(r.reportStatus),
      details: r.reportDetails,
      count: Number(r.reportCount),
      createdAt: r.reportCreatedAt,
      username: r.reportUsername,
      userId: r.reportUserId,
      agentFiled: isAgentReporter(r.reportUserId),
    },
  }));
  return { items, nextCursor };
}

/**
 * Whether report `reportId` is there and its image is not. Deleting an image deletes its
 * `ImageReport` row, so what is left is a report no entity's table links.
 */
export async function reportLostItsImage(reportId: number): Promise<boolean> {
  const linked = sql.join(
    REPORT_ENTITIES.map(
      (e) => sql`EXISTS (SELECT 1 FROM ${sql.table(e.reportTable)} x WHERE x."reportId" = r.id)`
    ),
    sql` OR `
  );
  const row = await dbRead
    .selectFrom('Report as r')
    .select('r.id')
    .where('r.id', '=', reportId)
    .where(sql<boolean>`NOT (${linked})`)
    .executeTakeFirst();
  return !!row;
}

export type AppealReportRow = {
  id: number;
  reason: string;
  status: string;
  details: unknown;
  createdAt: Date;
  username: string | null;
  userId: number;
};

export type AppealImageItem = {
  id: number;
  url: string;
  nsfwLevel: number;
  width: number | null;
  height: number | null;
  type: MediaType | null;
  /** Withheld from this moderator by the media access rule (`restrictedImageAccess`): served with
   *  `withheldRow` in place of its fields. */
  restricted: boolean;
  needsReview: string | null;
  minor: boolean;
  poi: boolean;
  modelRestricted: boolean;
  blockedFor: string | null;
  userId: number;
  username: string | null;
  appeal: { id: number; message: string; createdAt: Date; username: string | null; userId: number };
  moderatorUsername: string | null;
  removedAt: Date | null;
  tosReason: string | null;
  reports: AppealReportRow[];
};

// needsReview='appeal' with no ingestion gate — blocked images stay visible so they can be appealed.
export async function getAppealImageQueue({
  browsingLevel,
  cursor,
  limit,
  csamReview,
  songs,
  imageId,
}: {
  browsingLevel: number;
  /** Only this image's appeal, whatever its rating. */
  imageId?: number;
  cursor?: number;
  limit: number;
  csamReview: boolean;
  /** Pending appeals of songs and their own covers (`songAppealImages`) are decided on Audio
   *  review's Appeals tab: `exclude` leaves them out (the image Appeals queue), `only` lists just
   *  those. A song or cover left flagged with no Pending appeal stays in the image queue, whose
   *  resolve clears the flag. */
  songs?: 'only' | 'exclude';
}): Promise<{ items: AppealImageItem[]; withheldCount: number; nextCursor?: number }> {
  const fetched = await dbRead
    .selectFrom('Image as i')
    .innerJoin('User as u', 'u.id', 'i.userId')
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('Appeal as a')
          .select(['a.id', 'a.appealMessage', 'a.createdAt', 'a.userId'])
          .where('a.entityType', '=', 'Image')
          .whereRef('a.entityId', '=', 'i.id')
          .orderBy('a.createdAt', 'desc')
          .limit(1)
          .as('appeal'),
      (join) => join.onTrue()
    )
    // LEFT, not INNER: an appeal whose author has since deleted their account still counts toward the
    // sidebar badge — that count is `Image WHERE needsReview = 'appeal'` and joins nothing — so an inner
    // join here left it counted and unlistable, inflating the queue forever with rows no one can rule
    // on. Both the item type and the card's `[deleted] #id` fallback were already written for this.
    .leftJoin('User as au', 'au.id', 'appeal.userId')
    // Lateral with LIMIT 1, like the appeal join above — NOT a plain leftJoin. `ModActivity` holds one
    // row per review, and an appealed image has been reviewed at least once and usually more, so a plain
    // join multiplies the image by its review count. The grid keys on image id, so the second copy threw
    // `each_key_duplicate` and Svelte tore the page down mid-render — reported as the Appeals tab going
    // black. Ordered `desc` because the card reads "Removed ... by X", which is the LATEST review.
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('ModActivity as ma')
          .select(['ma.userId', 'ma.createdAt'])
          .whereRef('ma.entityId', '=', 'i.id')
          .where('ma.entityType', '=', 'image')
          .where('ma.activity', '=', 'review')
          .orderBy('ma.createdAt', 'desc')
          .limit(1)
          .as('review'),
      (join) => join.onTrue()
    )
    .leftJoin('User as mu', 'mu.id', 'review.userId')
    .select([
      'i.id',
      'i.url',
      'i.nsfwLevel',
      'i.width',
      'i.height',
      'i.type',
      'i.needsReview',
      'i.minor',
      'i.poi',
      'i.modelRestricted',
      'i.blockedFor',
      'i.userId',
      'u.username',
      'appeal.id as appealId',
      'appeal.appealMessage as appealMessage',
      'appeal.createdAt as appealCreatedAt',
      'appeal.userId as appealUserId',
      'au.username as appealUsername',
      'mu.username as moderatorUsername',
      'review.createdAt as removedAt',
    ])
    .$if(imageId != null, (qb) => qb.where('i.id', '=', imageId!))
    .$if(imageId == null, (qb) =>
      qb.where(sql<boolean>`(i."nsfwLevel" = 0 OR (i."nsfwLevel" & ${browsingLevel}) != 0)`)
    )
    .where('i.needsReview', '=', 'appeal')
    .$if(songs === 'exclude', (qb) => qb.where('i.id', 'not in', songAppealImages().select('i.id')))
    .$if(songs === 'only', (qb) => qb.where('i.id', 'in', songAppealImages().select('i.id')))
    // Oldest appeal first, by appeal id: ordering by image id served the newest uploads first whatever
    // the appeal's age. Appeal ids follow `createdAt` (1 inversion of 1ms in 21,864 on 2026-10-07).
    .$if(cursor != null, (qb) => qb.where('appeal.id', '>', cursor!))
    .orderBy('appeal.id', 'asc')
    .limit(limit + 1)
    .execute();

  const { items: rows, nextCursor } = takePage(fetched, limit, (r) => r.appealId);

  const ids = rows.map((r) => r.id);
  const restricted = await listWithheldIds(ids, { csamReview }, 'appeals');
  const tosByImage = new Map<number, string>();
  const reportsByImage = new Map<number, AppealReportRow[]>();
  if (ids.length) {
    try {
      const resp = await getClickhouse().query({
        query: `SELECT imageId, tosReason FROM images WHERE imageId IN ({ids:Array(Int32)}) AND type = 'DeleteTOS' AND tosReason IS NOT NULL`,
        query_params: { ids },
        format: 'JSONEachRow',
      });
      for (const t of await resp.json<{ imageId: number; tosReason: string }>())
        tosByImage.set(t.imageId, t.tosReason);
    } catch (e) {
      console.error('[appeals] tosReason lookup failed', e);
    }

    const reportRows = await dbRead
      .selectFrom('ImageReport as imgr')
      .innerJoin('Report as r', 'r.id', 'imgr.reportId')
      .innerJoin('User as ru', 'ru.id', 'r.userId')
      .select([
        'imgr.imageId',
        'r.id',
        'r.reason',
        'r.status',
        'r.details',
        'r.createdAt',
        'ru.username',
        'ru.id as userId',
      ])
      .where('imgr.imageId', 'in', ids)
      .orderBy('r.createdAt', 'desc')
      .execute();
    for (const row of reportRows) {
      const list = reportsByImage.get(row.imageId) ?? [];
      if (list.length < 5)
        list.push({
          id: row.id,
          reason: String(row.reason),
          status: String(row.status),
          details: row.details,
          createdAt: row.createdAt,
          username: row.username,
          userId: row.userId,
        });
      reportsByImage.set(row.imageId, list);
    }
  }

  const items: AppealImageItem[] = rows.map((r) => {
    const item = {
      id: r.id,
      url: r.url,
      width: r.width,
      height: r.height,
      type: r.type,
      restricted: false,
      nsfwLevel: r.nsfwLevel,
      needsReview: r.needsReview,
      minor: r.minor,
      poi: r.poi,
      modelRestricted: r.modelRestricted,
      blockedFor: r.blockedFor,
      userId: r.userId,
      username: r.username,
      appeal: {
        id: r.appealId,
        message: r.appealMessage,
        createdAt: r.appealCreatedAt,
        username: r.appealUsername,
        userId: r.appealUserId,
      },
      moderatorUsername: r.moderatorUsername,
      removedAt: r.removedAt,
      tosReason: tosByImage.get(r.id) ?? null,
      reports: reportsByImage.get(r.id) ?? [],
    };
    return restricted.has(r.id) ? withheldRow(item) : item;
  });
  // Cards a moderator can rule on first, so withheld ones never crowd them off the top of the page.
  const decidable = items.filter((item) => !item.restricted);
  const withheld = items.filter((item) => item.restricted);
  return { items: [...decidable, ...withheld], withheldCount: withheld.length, nextCursor };
}
