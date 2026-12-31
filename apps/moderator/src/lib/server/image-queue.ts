import { fail, type Actions, type RequestEvent } from '@sveltejs/kit';
import { agentReportFilterOf, agentReportWhere } from '$lib/server/agent-reporters';
import { FEEDBACK_CAPTURE_OWNER_REFUSAL } from '@civitai/shared/feedback-capture';
import { z } from 'zod';
import { openLinkedAppeal } from '$lib/server/appeal-link.service';
import { appealLinkId, int4Id, parseForm, parseIdList, parseQuery } from '$lib/server/query';
import { IMAGE_APPEALS_PATH } from '$lib/tickets/appeals';
import { holdsCsamReview } from '$lib/server/held-media';
import { mapLimit } from '$lib/server/bounded';
import {
  listWithheldIds,
  withheldAccountRefusal,
  withheldApprovedAppeal,
  withheldRefusal,
  withheldRow,
} from '$lib/server/retracted-media';
import {
  getCsamQueueByUser,
  getImageReviewQueue,
  getReportedImageQueue,
  getAppealImageQueue,
  reportLostItsImage,
  getModelName,
  getModerationRuleDefinitions,
  getReviewQueueByModel,
  getReviewQueueTags,
} from '$lib/server/image-review.service';
import {
  acceptCsamReviewedImage,
  acceptImage,
  blockImage,
  closedAppellants,
  CsamRestoreRefusedError,
  dismissFromCsamQueue,
  dismissFromPoiQueue,
  dismissUserFromCsamQueue,
  RemovedImageNotRestorableError,
  ImageChangedError,
  OwnerSelfFlaggedMinorError,
  ModeratorRemovedImageError,
  CsamReviewImageError,
  ConfirmedSongHoldError,
  AppealRestoreRefusedError,
  resolveImageAppeal,
  sendBulkAppealEmails,
  ImageNotFoundError,
  restoreFromCsamQueue,
  type RestoreRefusal,
} from '$lib/server/image-moderation.service';
import {
  CSAM_BLOCKLIST_RETRY,
  CsamBlocklistWriteError,
} from '$lib/server/image-moderation-effects';
import { setReportStatus } from '$lib/server/reports.service';
import { getActorMeta } from '$lib/server/request-meta';
import { dbRead, dbWrite } from '$lib/server/db';
import { approvedAppealOf } from '$lib/server/removal-hold';
import { getLatestApprovedImageAppeals } from '@civitai/db-queries/image-removal-confirmation';
import { heldRemovalMessage, type HeldRemoval } from '$lib/server/removal-hold';
import { getModel3DsByThumbnailImageIds, unpublishModel3d } from '$lib/server/model3d.service';
import { NO_SONG_LINKS, visibleSongLinks } from '$lib/server/song-links.service';
import { ReportStatus } from '$lib/reports';
import {
  FLAG_KEPT_THROUGH_BLOCK,
  reviewHighlightCategories,
  type ImageViewSlug,
} from '$lib/image-review';
import { violationInputSchema } from '$lib/violations';
import { parseImageFlagValue } from '$lib/image-flags';
import { setImageFlag } from '$lib/server/user-actions.service';
import { rateImages } from '$lib/server/image-rate';
import { secondReviewBulkRefusal, secondReviewMarks } from '$lib/server/second-review';
import { checkedResolutionReason, resolutionReasonFields } from '$lib/server/resolution-reason';
import type { ResolutionVerdict } from '@civitai/shared/resolution-reasons';
import { allBrowsingLevelsWithBlockedFlag } from '@civitai/shared';
import { getPromptHighlightSegments } from '@civitai/mod-utils/prompt-audit';

const querySchema = z.object({
  cursor: z.coerce.number().int().positive().optional().catch(undefined),
  limit: z.coerce.number().int().min(10).max(200).catch(100),
  level: z.coerce.number().int().min(0).catch(allBrowsingLevelsWithBlockedFlag),
  userId: int4Id.optional().catch(undefined),
  modelId: z
    .union([z.literal('none'), int4Id])
    .optional()
    .catch(undefined),
  captures: z
    .literal('1')
    .transform(() => true)
    .optional()
    .catch(undefined),
  second: z.literal('1').optional().catch(undefined),
});

const parseIds = (v: unknown): number[] => parseIdList(String(v ?? ''));

const REMOVED_REASON = 'removed, and a review queue cannot put it back';
/** A verdict on a report never restores or re-removes an image a moderator already removed: it closes
 *  the report as actioned and leaves the image as it is. */
const alreadyRemovedNotice = (imageIds: number[]) =>
  `Already removed by a moderator, so left as it is: ${imageIds
    .map((id) => `#${id}`)
    .join(', ')}. ${
    imageIds.length === 1 ? 'Its report was' : 'Their reports were'
  } closed as actioned.`;
const RESTORE_REFUSED: Record<RestoreRefusal, string> = {
  changed: 'This image changed or left this queue since it was shown. Reload.',
  reported: 'This image is on a CSAM report, so Legal decides it.',
  ownerReported: 'The owner of this image is on a CSAM report, so Legal decides it.',
  keptBlocked:
    'This image would stay removed: its owner deleted their account, or an automated rule blocks it.',
};
const REMOVED_REMEDY =
  'Dismiss a flagged image from its review queue, or restore the image explicitly. Reload.';

/** `string`, not the union: `blockImage` takes the ClickHouse column's type, and the schema is what
 *  guarantees the value is one of the enum's. Returns the refusal message on a bad value, like the
 *  three sibling removal actions — a dropped reason files the removal under nothing at all. */
function parseViolation(
  form: FormData
): { violationType?: string; violationDetails?: string } | string {
  return parseForm(violationInputSchema, form);
}

/** Each card's Model3D parent, the image's latest approved appeal, so a moderator sees it before
 *  removing the image again, and its song links (a song's cover to remove, a cover's song). */
async function withModel3d<T extends { id: number }>(
  items: T[],
  user: App.Locals['user'] | undefined
) {
  const ids = items.map((i) => i.id);
  const [model3ds, appeals, songLinks] = await Promise.all([
    getModel3DsByThumbnailImageIds(ids),
    getLatestApprovedImageAppeals(dbRead, ids),
    visibleSongLinks(ids, user),
  ]);
  return items.map((i) => ({
    ...i,
    model3d: model3ds[i.id] ?? null,
    approvedAppeal: approvedAppealOf(appeals.get(i.id)),
    ...(songLinks.get(i.id) ?? NO_SONG_LINKS),
  }));
}

async function withheldCards<T extends { id: number }>(items: T[], user?: App.Locals['user']) {
  const ids = items.map((i) => i.id);
  const withheld = await listWithheldIds(ids, { csamReview: holdsCsamReview(user) }, 'image-queue');
  return items.map((item) => {
    if (!withheld.has(item.id)) return { ...item, restricted: false };
    const { report } = item as { report?: object };
    return {
      ...withheldRow(item),
      model3d: null,
      ...NO_SONG_LINKS,
      promptHighlight: null,
      ruleDefinition: null,
      ruleReason: null,
      reviewTags: [] as never[],
      ...(report ? { report: { ...report, reason: '', details: null } } : {}),
    };
  });
}

const withMarks = <T extends { id: number }>(items: T[], marks: Set<number> | null) =>
  items.map((item) => ({ ...item, secondReview: marks?.has(item.id) ?? false }));

/**
 * One image queue's cards, for `view`. Shared by `/images/[slug]` (the review queues) and
 * `/reports/image` (the reported-image queue, which moved there from `/images/reported`).
 */
export async function loadImageQueue(view: ImageViewSlug, url: URL, user?: App.Locals['user']) {
  const {
    cursor,
    limit,
    level,
    userId,
    modelId: modelParam,
    captures,
    second,
  } = parseQuery(url, querySchema);
  const capturesOnly = captures ?? false;
  const tagIds = parseIds(url.searchParams.get('tags'));
  const excludedTagIds = parseIds(url.searchParams.get('notags'));

  const base = {
    limit,
    level,
    wide: true,
    tagIds,
    excludedTagIds,
    tagOptions: [] as { id: number; name: string }[],
    /** The page is the minor queue's "Second reviewer only" view. */
    secondOnly: view === 'minor' && second === '1',
    /** The marks could not be read, so the page can't say which images carry one. */
    marksUnread: false,
  };

  if (view === 'reported') {
    // `?report=<id>`: the one report a link names (`reportActionPath`), at any status.
    const reportParam = Number(url.searchParams.get('report'));
    const reportId = Number.isInteger(reportParam) && reportParam > 0 ? reportParam : undefined;
    const agentFilter = agentReportFilterOf(url);
    const { items, nextCursor } = await getReportedImageQueue({
      browsingLevel: level,
      cursor: reportId ? undefined : cursor,
      limit,
      reportId,
      agents: reportId ? undefined : agentReportWhere(agentFilter),
    });
    const marks = await secondReviewMarks(
      dbRead,
      items.map((i) => i.id)
    );
    return {
      ...base,
      marksUnread: !marks,
      view,
      kind: 'reported' as const,
      items: withMarks(await withheldCards(await withModel3d(items, user), user), marks),
      nextCursor: reportId ? undefined : nextCursor,
      singleReport: reportId ?? null,
      reportImageDeleted:
        reportId != null && !items.length ? await reportLostItsImage(reportId) : false,
      // `null` hides the control: no agent accounts configured, or a `?report=` view, which runs unfiltered.
      agentFilter: reportId ? null : agentFilter,
    };
  }

  if (view === 'appeals') {
    const read = (imageId?: number) =>
      getAppealImageQueue({
        browsingLevel: level,
        cursor: imageId ? undefined : cursor,
        limit,
        csamReview: holdsCsamReview(user),
        // Audio review's Appeals tab decides these.
        songs: 'exclude',
        imageId,
      });
    // `?appeal=<id>`: the one appeal a link names.
    const linked = appealLinkId(url);
    const { row, notice: appealNotice } = linked
      ? await openLinkedAppeal(linked, IMAGE_APPEALS_PATH, user, async ({ entityId }) => {
          const one = await read(entityId);
          return one.items.length ? one : null;
        })
      : { row: await read(), notice: null };
    const { items, withheldCount, nextCursor } = row ?? {
      items: [],
      withheldCount: 0,
      nextCursor: undefined,
    };
    // model3d would draw a withheld image's media, and a song link would name it; drop both.
    const cards = (await withModel3d(items, user)).map((item) =>
      item.restricted
        ? {
            ...item,
            model3d: null,
            ...NO_SONG_LINKS,
            approvedAppeal: withheldApprovedAppeal(item.approvedAppeal),
          }
        : item
    );
    return {
      ...base,
      view,
      kind: 'appeal' as const,
      items: cards,
      withheldCount,
      nextCursor: linked ? undefined : nextCursor,
      singleAppeal: linked,
      appealNotice,
    };
  }

  if (view === 'minor' || view === 'remixSource') {
    // Read first: the queue's own query throws on an unreadable row, which would fail the page
    // instead of showing the alert.
    const marksUnread = view === 'minor' && !(await secondReviewMarks(dbRead, []));
    const { items, nextCursor } = marksUnread
      ? { items: [], nextCursor: undefined }
      : await getImageReviewQueue({
          needsReview: view,
          secondReview: view === 'minor' ? (base.secondOnly ? 'only' : 'none') : undefined,
          browsingLevel: level,
          tagIds,
          excludedTagIds,
          capturesOnly,
          cursor,
          limit,
        });
    const categories = reviewHighlightCategories(view);
    return {
      ...base,
      view,
      kind: 'review-highlight' as const,
      marksUnread,
      tagOptions: await getReviewQueueTags(view),
      items: (
        await withheldCards(
          await withModel3d(
            items.map(({ prompt, negativePrompt, ...item }) => ({
              ...item,
              promptHighlight: getPromptHighlightSegments(prompt, negativePrompt, {
                categories,
              }),
            })),
            user
          ),
          user
        )
      ).map((item) => ({ ...item, secondReview: base.secondOnly })),
      nextCursor,
      capturesOnly,
    };
  }

  const csamUserId = view === FLAG_KEPT_THROUGH_BLOCK ? userId : undefined;
  const modelId = view === 'poi' ? modelParam : undefined;
  const { items, nextCursor } = await getImageReviewQueue({
    needsReview: view,
    browsingLevel: level,
    tagIds,
    excludedTagIds,
    userId: csamUserId,
    modelId,
    capturesOnly,
    cursor,
    limit,
  });
  const tagOptions = await getReviewQueueTags(view);
  const stripped = items.map(({ prompt, negativePrompt, ...item }) => item);
  const rules =
    view === 'modRule'
      ? await getModerationRuleDefinitions(
          stripped.map((i) => i.ruleId).filter((x): x is number => x != null)
        )
      : {};
  return {
    ...base,
    view,
    kind: 'review' as const,
    tagOptions,
    items: await withheldCards(
      await withModel3d(
        stripped.map((item) => ({
          ...item,
          ruleDefinition: item.ruleId != null ? rules[item.ruleId] ?? null : null,
        })),
        user
      ),
      user
    ),
    nextCursor,
    userId: csamUserId ?? null,
    model:
      modelId == null
        ? null
        : { id: modelId, name: modelId === 'none' ? null : await getModelName(modelId) },
    capturesOnly,
  };
}

export type ImageQueueData = Awaited<ReturnType<typeof loadImageQueue>>;

/** `/images/poi?by=model`: the PoI queue as one row per model its images were made with. */
export async function loadPoiQueueByModel(url: URL) {
  const { level } = parseQuery(url, querySchema);
  return {
    kind: 'poi-models' as const,
    level,
    ...(await getReviewQueueByModel({ needsReview: 'poi', browsingLevel: level })),
  };
}

/** `/images/csam?by=user`: the CSAM queue as one row per owning user. */
export async function loadCsamQueueByUser(url: URL) {
  const { level } = parseQuery(url, querySchema);
  const { users, truncated } = await getCsamQueueByUser({ browsingLevel: level });
  return { kind: 'csam-users' as const, level, users, truncated };
}

// accept/block also resolve a coupled report when a `reportId` is posted: accept → Unactioned, block → Actioned.
/** Which of the given reports is on which image. On the primary: a report mapped to no image is
 *  actioned whatever its image. */
async function reportIdsByImage(reportIds: number[]): Promise<Map<number, number[]>> {
  const byImage = new Map<number, number[]>();
  if (!reportIds.length) return byImage;
  const rows = await dbWrite
    .selectFrom('ImageReport')
    .select(['imageId', 'reportId'])
    .where('reportId', 'in', reportIds)
    .execute();
  for (const { imageId, reportId } of rows)
    byImage.set(imageId, [...(byImage.get(imageId) ?? []), reportId]);
  return byImage;
}

const UNDER_CSAM_REVIEW =
  'This image is under CSAM review, so its report stays open for that queue. Nothing was changed.';
const REPORT_NOT_ON_IMAGE = 'That report is not on this image. Nothing was changed. Reload.';
const CONFIRMED_SONG_HOLD =
  'This song stays held: its lyrics were confirmed in review. Nothing was changed.';
/** A verdict moves only a report filed on the image it rules on. */
async function reportIsOnImage(reportId: number, imageId: number) {
  return !!(await reportIdsByImage([reportId])).get(imageId)?.includes(reportId);
}

/** The posted reports filed on one of the posted images. A report on any other image is not moved:
 *  a stale or forged id must not close, or pay out on, a report nobody ruled on. */
async function boundReportIds(reportIds: number[], imageIds: number[]) {
  const byImage = await reportIdsByImage(reportIds);
  const bound = new Set(imageIds.flatMap((id) => byImage.get(id) ?? []));
  const unbound = reportIds.filter((id) => !bound.has(id));
  return {
    reportIds: reportIds.filter((id) => bound.has(id)),
    notMoved: unbound.length
      ? `Not on a selected image, so not moved: report ${unbound
          .map((id) => `#${id}`)
          .join(', ')}. Reload.`
      : undefined,
  };
}

export function parseResolutionReason(form: FormData, status: ResolutionVerdict<'appeal'>) {
  const input = parseForm(z.object(resolutionReasonFields), form);
  return typeof input === 'string' ? input : checkedResolutionReason('appeal', status, input);
}

const IMAGE_CHANGED = 'This image changed since this page loaded. Reload and try again.';
const OWNER_SELF_FLAGGED =
  'Its owner flagged this image as showing a minor. Clear the flag explicitly ("Accept, not a minor (clears flag)" on the minor queue), or remove it.';

/** The review flag a card showed, posted with its accept: '' is no flag; absent, nothing to check. */
function shownFlag(value: FormDataEntryValue | null): string | null | undefined {
  return typeof value === 'string' ? value || null : undefined;
}

/** The review flag each selected card showed, posted as JSON keyed by image id. */
function shownFlags(value: FormDataEntryValue | null): Map<number, string | null> | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return new Map(
      Object.entries(parsed).map(([id, flag]) => [
        Number(id),
        typeof flag === 'string' ? flag : null,
      ])
    );
  } catch {
    return undefined;
  }
}

/** Images (or reports) a bulk action works at once. Each runs its own queries on the write pool every
 *  request on the pod shares (`createKyselyClients`), so this stays well under its `max`: an unbounded
 *  fan-out over a large selection timed out connecting. */
export const BULK_DB_CONCURRENCY = 10;
/** `bulkBlock`'s removals at once: each fans out to about six write connections at a time
 *  (`applyBlockSideEffects`' `Promise.all`), so this is `BULK_DB_CONCURRENCY` divided by that. */
export const BULK_REMOVE_CONCURRENCY = 2;

/** The CSAM queue's own view clears the CSAM review flag for a moderator who holds that review; every
 *  other queue, and `/reports/image` (no `slug`), leaves the flag on. */
const acceptFrom = (params: { slug?: string } | undefined, user: App.Locals['user']) =>
  params?.slug === FLAG_KEPT_THROUGH_BLOCK && holdsCsamReview(user)
    ? acceptCsamReviewedImage
    : acceptImage;

/** Where an accept came from, for its log row: the queue's slug, or the reports page, which has none. */
const acceptSource = (params: { slug?: string } | undefined) => params?.slug ?? 'reports';

/** `bulkAccept`: the posted `imageIds` accepted, closing the posted `reportIds` filed on them as
 *  Unactioned. Also Audio review's Dismiss reports. */
export async function acceptImagesWithReports(
  form: FormData,
  locals: App.Locals,
  params?: { slug?: string },
  releasedFrom = acceptSource(params)
) {
  const imageIds = parseIds(form.get('imageIds'));
  const withheldBulk = await withheldRefusal(locals.user, imageIds);
  if (withheldBulk) return fail(403, { error: withheldBulk });
  const posted = parseIds(form.get('reportIds'));
  const { reportIds, notMoved } = await boundReportIds(posted, imageIds);
  const removeMinorFlag = form.get('removeMinorFlag') === 'true';
  const shown = shownFlags(form.get('needsReviewByImage'));
  const refused: number[] = [];
  const changed: number[] = [];
  const selfFlagged: number[] = [];
  const removed: number[] = [];
  const underCsamReview: number[] = [];
  const confirmedSongs: number[] = [];
  const unpaidImages = new Set<number>();
  // Emails only the appeals this request closed, once per appellant instead of per image.
  const accept = acceptFrom(params, locals.user);
  const accepted = await mapLimit(imageIds, BULK_DB_CONCURRENCY, (imageId) =>
    accept({
      imageId,
      removeMinorFlag,
      userId: locals.user.id,
      deferAppealEmail: true,
      keepModeratorRemoved: posted.length > 0,
      shownNeedsReview: shown?.get(imageId),
      releasedFrom,
      csamReview: holdsCsamReview(locals.user),
    }).catch((e) => {
      if (e instanceof ImageChangedError) {
        changed.push(imageId);
        return undefined;
      }
      if (e instanceof OwnerSelfFlaggedMinorError) {
        selfFlagged.push(imageId);
        return undefined;
      }
      if (e instanceof ModeratorRemovedImageError) {
        removed.push(imageId);
        if (e.unpaid) unpaidImages.add(imageId);
        return undefined;
      }
      if (e instanceof CsamReviewImageError) {
        underCsamReview.push(imageId);
        return undefined;
      }
      if (e instanceof ConfirmedSongHoldError) {
        confirmedSongs.push(imageId);
        return undefined;
      }
      if (!(e instanceof RemovedImageNotRestorableError)) throw e;
      refused.push(imageId);
      return undefined;
    })
  );
  await sendBulkAppealEmails(
    closedAppellants(
      imageIds,
      accepted.map((outcome) => outcome?.appeal)
    ),
    true
  );
  const reportsByImage = removed.length ? await reportIdsByImage(reportIds) : new Map();
  const closedReportIds = removed.flatMap((id) => reportsByImage.get(id) ?? []);
  const unpaid = new Set([...unpaidImages].flatMap((id) => reportsByImage.get(id) ?? []));
  await mapLimit(closedReportIds, BULK_DB_CONCURRENCY, (id) =>
    setReportStatus({
      id,
      status: ReportStatus.Actioned,
      userId: locals.user.id,
      noReward: unpaid.has(id),
    })
  );
  const notice = {
    ...(closedReportIds.length && {
      alreadyRemoved: alreadyRemovedNotice(removed),
      closedReportIds,
    }),
    ...(notMoved && { notMoved }),
  };
  // A partial batch moves no other report: the refused images' reports stay open.
  if (
    refused.length ||
    underCsamReview.length ||
    confirmedSongs.length ||
    changed.length ||
    selfFlagged.length
  )
    return fail(409, {
      ...notice,
      error: [
        `${
          imageIds.length -
          refused.length -
          underCsamReview.length -
          confirmedSongs.length -
          removed.length -
          changed.length -
          selfFlagged.length
        } of ${imageIds.length} accepted.`,
        reportIds.length ? `No ${closedReportIds.length ? 'other ' : ''}report was moved.` : '',
        refused.length ? `Not accepted (${REMOVED_REASON}): ${refused.join(', ')}.` : '',
        refused.length ? REMOVED_REMEDY : '',
        underCsamReview.length
          ? `Not accepted (under CSAM review, left to that queue): ${underCsamReview.join(', ')}.`
          : '',
        confirmedSongs.length
          ? `Not accepted (songs held by their confirmed lyrics): ${confirmedSongs.join(', ')}.`
          : '',
        changed.length
          ? `Not accepted (changed since this page loaded; reload): ${changed.join(', ')}.`
          : '',
        selfFlagged.length
          ? `Not accepted (flagged minor by their owner; clear the flag explicitly on the minor queue, or remove): ${selfFlagged.join(
              ', '
            )}.`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    });
  const closedSet = new Set(closedReportIds);
  await mapLimit(
    reportIds.filter((id) => !closedSet.has(id)),
    BULK_DB_CONCURRENCY,
    (id) => setReportStatus({ id, status: ReportStatus.Unactioned, userId: locals.user.id })
  );
  return { success: true, ...notice };
}

/** `bulkBlock`: the posted `imageIds` removed with the posted violation, closing the posted
 *  `reportIds` filed on them as Actioned. Also Audio review's Remove song. */
export async function removeImagesWithReports(form: FormData, event: RequestEvent) {
  const { locals } = event;
  const imageIds = parseIds(form.get('imageIds'));
  const withheldBulkBlock = await withheldRefusal(locals.user, imageIds);
  if (withheldBulkBlock) return fail(403, { error: withheldBulkBlock });
  const posted = parseIds(form.get('reportIds'));
  const { reportIds, notMoved } = await boundReportIds(posted, imageIds);
  const violation = parseViolation(form);
  if (typeof violation === 'string') return fail(400, { error: violation });
  const actor = {
    ...violation,
    ...getActorMeta(event),
    skipAppealCheck: !!locals.grants['image.removal.confirm'],
  };
  const reportsByImage = await reportIdsByImage(reportIds);
  const csamBlocklistFailed: number[] = [];
  const results = await mapLimit(imageIds, BULK_REMOVE_CONCURRENCY, (imageId) =>
    blockImage({
      imageId,
      userId: locals.user.id,
      ...actor,
      reportIds: reportsByImage.get(imageId),
      skipModeratorRemoved: posted.length > 0,
    }).catch((e: unknown): Awaited<ReturnType<typeof blockImage>> => {
      if (!(e instanceof CsamBlocklistWriteError)) throw e;
      csamBlocklistFailed.push(imageId);
      return { skipped: e.skipped };
    })
  );
  const held = results.flatMap((r): HeldRemoval[] => (r.held ? [r.held] : []));
  // A ban removed these, not a ruling on their reports: those close unpaid.
  const unpaidReports = new Set(
    imageIds.flatMap((imageId, i) => (results[i].unpaid ? reportsByImage.get(imageId) ?? [] : []))
  );
  // A held removal's reports stay open: the image is still up, and confirming the hold actions
  // them. A skipped block's reports stay open too.
  const heldReports = new Set([
    ...held.flatMap((h) => reportsByImage.get(h.imageId) ?? []),
    ...imageIds.flatMap((imageId, i) =>
      results[i].skipped ? reportsByImage.get(imageId) ?? [] : []
    ),
  ]);
  await mapLimit(
    reportIds.filter((id) => !heldReports.has(id)),
    BULK_DB_CONCURRENCY,
    (id) =>
      setReportStatus({
        id,
        status: ReportStatus.Actioned,
        userId: locals.user.id,
        noReward: unpaidReports.has(id),
      })
  );
  if (csamBlocklistFailed.length)
    return fail(502, { error: CSAM_BLOCKLIST_RETRY, imageIds: csamBlocklistFailed });
  const removed = imageIds.filter((_, i) => results[i].alreadyRemoved);
  const closedReportIds = removed.flatMap((id) => reportsByImage.get(id) ?? []);
  return {
    success: true,
    ...(closedReportIds.length && {
      alreadyRemoved: alreadyRemovedNotice(removed),
      closedReportIds,
    }),
    ...(notMoved && { notMoved }),
    ...(held.length && {
      held: heldRemovalMessage(held),
      heldImageIds: held.map((h) => h.imageId),
    }),
  };
}

export const imageQueueActions = {
  accept: async ({ request, locals, params }) => {
    const form = await request.formData();
    const imageId = Number(form.get('imageId'));
    if (!imageId) return fail(400, { error: 'Missing image id.' });
    const withheldAccept = await withheldRefusal(locals.user, [imageId]);
    if (withheldAccept) return fail(403, { error: withheldAccept, imageId });
    const removeMinorFlag = form.get('removeMinorFlag') === 'true';
    const reportId = form.get('reportId') ? Number(form.get('reportId')) : undefined;
    if (reportId && !(await reportIsOnImage(reportId, imageId)))
      return fail(400, { error: REPORT_NOT_ON_IMAGE, imageId });

    try {
      await acceptFrom(
        params,
        locals.user
      )({
        imageId,
        removeMinorFlag,
        userId: locals.user.id,
        keepModeratorRemoved: !!reportId,
        shownNeedsReview: shownFlag(form.get('needsReview')),
        releasedFrom: acceptSource(params),
        csamReview: holdsCsamReview(locals.user),
      });
    } catch (e) {
      if (e instanceof ModeratorRemovedImageError && reportId) {
        // A grace block or a ban removed it, not a ruling that upheld the report.
        await setReportStatus({
          id: reportId,
          status: ReportStatus.Actioned,
          userId: locals.user.id,
          noReward: e.unpaid,
        });
        return {
          success: true,
          imageId,
          alreadyRemoved: alreadyRemovedNotice([imageId]),
          closedReportIds: [reportId],
        };
      }
      if (e instanceof ConfirmedSongHoldError)
        return fail(409, { error: CONFIRMED_SONG_HOLD, imageId });
      if (e instanceof CsamReviewImageError)
        return fail(409, { error: UNDER_CSAM_REVIEW, imageId });
      if (e instanceof RemovedImageNotRestorableError)
        return fail(409, {
          error: `This image was ${REMOVED_REASON}. ${REMOVED_REMEDY}`,
          imageId,
        });
      if (e instanceof ImageChangedError) return fail(409, { error: IMAGE_CHANGED, imageId });
      if (e instanceof OwnerSelfFlaggedMinorError)
        return fail(409, { error: OWNER_SELF_FLAGGED, imageId });
      throw e;
    }
    if (reportId)
      await setReportStatus({
        id: reportId,
        status: ReportStatus.Unactioned,
        userId: locals.user.id,
      });
    return { success: true, imageId };
  },

  block: async (event) => {
    const { request, locals } = event;
    const form = await request.formData();
    const imageId = Number(form.get('imageId'));
    if (!imageId) return fail(400, { error: 'Missing image id.' });
    const withheldBlock = await withheldRefusal(locals.user, [imageId]);
    if (withheldBlock) return fail(403, { error: withheldBlock, imageId });
    const reportId = form.get('reportId') ? Number(form.get('reportId')) : undefined;
    if (reportId && !(await reportIsOnImage(reportId, imageId)))
      return fail(400, { error: REPORT_NOT_ON_IMAGE, imageId });

    const violation = parseViolation(form);
    if (typeof violation === 'string') return fail(400, { error: violation });

    // The block commits even when its CSAM blocklist entry fails; that is reported after the report.
    let csamBlocklistFailed = false;
    const { held, skipped, alreadyRemoved, unpaid } = await blockImage({
      imageId,
      userId: locals.user.id,
      ...violation,
      ...getActorMeta(event),
      reportIds: reportId ? [reportId] : undefined,
      skipAppealCheck: !!locals.grants['image.removal.confirm'],
      skipModeratorRemoved: !!reportId,
    }).catch((e: unknown) => {
      if (!(e instanceof CsamBlocklistWriteError)) throw e;
      csamBlocklistFailed = true;
      return { held: undefined, skipped: e.skipped, alreadyRemoved: undefined, unpaid: undefined };
    });
    // Not removed, so the report stays open; confirming the hold actions it.
    if (held) return { success: true, imageId, held: heldRemovalMessage([held]) };
    if (reportId && !skipped)
      await setReportStatus({
        id: reportId,
        status: ReportStatus.Actioned,
        userId: locals.user.id,
        noReward: !!unpaid,
      });
    if (csamBlocklistFailed) return fail(502, { error: CSAM_BLOCKLIST_RETRY, imageId });
    if (alreadyRemoved && reportId)
      return {
        success: true,
        imageId,
        alreadyRemoved: alreadyRemovedNotice([imageId]),
        closedReportIds: [reportId],
      };
    return { success: true, imageId };
  },

  // Only from the flag's own queue: the page gate is per path, and every `/images/<view>` queue posts to the one `/images/[slug]` route (`params.slug`); `/reports/image` does not export this verb.
  dismissFlag: async ({ request, locals, params }) => {
    if (params.slug !== FLAG_KEPT_THROUGH_BLOCK) return fail(403, { error: 'Not available here.' });
    const input = parseForm(
      z.object({ imageId: int4Id, version: z.string().min(1) }),
      await request.formData()
    );
    if (typeof input === 'string') return fail(400, { error: input });
    const { imageId } = input;
    const withheldDismiss = await withheldRefusal(locals.user, [imageId]);
    if (withheldDismiss) return fail(403, { error: withheldDismiss, imageId });
    const result = await dismissFromCsamQueue({ ...input, userId: locals.user.id });
    if (!result.ok)
      return fail(result.reason === 'unavailable' ? 503 : 409, {
        error:
          result.reason === 'unavailable'
            ? 'Dismissing is not available yet. Nothing was dismissed.'
            : 'This image changed or left this queue since it was shown. Nothing was dismissed. Reload.',
        imageId,
      });
    return { success: true, imageId };
  },

  restoreFlagged: async ({ request, locals, params }) => {
    if (params.slug !== FLAG_KEPT_THROUGH_BLOCK || !holdsCsamReview(locals.user))
      return fail(403, { error: 'Not available here.' });
    const input = parseForm(
      z.object({ imageId: int4Id, version: z.string().min(1) }),
      await request.formData()
    );
    if (typeof input === 'string') return fail(400, { error: input });
    const { imageId } = input;
    const withheld = await withheldRefusal(locals.user, [imageId]);
    if (withheld) return fail(403, { error: withheld, imageId });
    try {
      await restoreFromCsamQueue({
        ...input,
        userId: locals.user.id,
        csamReview: holdsCsamReview(locals.user),
      });
    } catch (e) {
      if (e instanceof ImageNotFoundError)
        return fail(404, { error: 'This image no longer exists.', imageId });
      if (!(e instanceof CsamRestoreRefusedError)) throw e;
      return fail(409, { error: `${RESTORE_REFUSED[e.reason]} Nothing was restored.`, imageId });
    }
    return { success: true, imageId };
  },

  // The PoI queue's own verb, gated like `dismissFlag`.
  dismissFromQueue: async ({ request, locals, params }) => {
    if (params.slug !== 'poi') return fail(403, { error: 'Not available here.' });
    const input = parseForm(
      z.object({ imageId: int4Id, version: z.string().min(1) }),
      await request.formData()
    );
    if (typeof input === 'string') return fail(400, { error: input });
    const { imageId } = input;
    const withheld = await withheldRefusal(locals.user, [imageId]);
    if (withheld) return fail(403, { error: withheld, imageId });
    const result = await dismissFromPoiQueue({
      ...input,
      userId: locals.user.id,
      csamReview: holdsCsamReview(locals.user),
    });
    if (!result.ok)
      return fail(409, {
        error:
          'This image changed or left this queue since it was shown. Nothing was dismissed. Reload.',
        imageId,
      });
    return { success: true, imageId };
  },

  // `dismissFlag` for every one of one user's removed images, from the by-user view of the same queue.
  dismissUserFlags: async ({ request, locals, params }) => {
    if (params.slug !== FLAG_KEPT_THROUGH_BLOCK) return fail(403, { error: 'Not available here.' });
    const input = parseForm(
      z.object({
        userId: int4Id,
        expectedCount: z.coerce.number().int().positive(),
        version: z.string().min(1),
      }),
      await request.formData()
    );
    if (typeof input === 'string') return fail(400, { error: input });
    const withheldAccount = await withheldAccountRefusal(locals.user, input.userId);
    if (withheldAccount) return fail(403, { error: withheldAccount });
    const result = await dismissUserFromCsamQueue({ ...input, moderatorId: locals.user.id });
    if (!result.ok)
      return fail({ unavailable: 503, capture: 400, changed: 409 }[result.reason], {
        error: {
          unavailable: 'Dismissing is not available yet. Nothing was dismissed.',
          capture: `${FEEDBACK_CAPTURE_OWNER_REFUSAL} Nothing was dismissed.`,
          changed: `User #${input.userId}'s queue changed since it was shown. Nothing was dismissed. Reload.`,
        }[result.reason],
      });
    return {
      success: true,
      cleared: `Dismissed ${result.dismissed} removed image${
        result.dismissed === 1 ? '' : 's'
      } for user #${input.userId}.${
        result.remaining ? ` ${result.remaining} still need a verdict.` : ''
      }`,
    };
  },

  resolveAppeal: async ({ request, locals }) => {
    const form = await request.formData();
    const imageId = Number(form.get('imageId'));
    if (!imageId) return fail(400, { error: 'Missing image id.' });
    const status = form.get('status') === 'Approved' ? 'Approved' : 'Rejected';
    const resolvedMessage =
      String(form.get('resolvedMessage') ?? '')
        .trim()
        .slice(0, 1000) || undefined;
    const reason = parseResolutionReason(form, status);
    if (typeof reason === 'string') return fail(400, { error: reason, imageId });
    const withheld = await withheldRefusal(locals.user, [imageId]);
    if (withheld) return fail(403, { error: withheld, imageId });

    let closed;
    try {
      closed = await resolveImageAppeal({
        imageId,
        status,
        resolvedMessage,
        ...reason,
        userId: locals.user.id,
        csamReview: holdsCsamReview(locals.user),
      });
    } catch (e) {
      if (e instanceof AppealRestoreRefusedError) return fail(409, { error: e.refusal, imageId });
      throw e;
    }
    if (!closed)
      return fail(409, {
        error: 'Another moderator already resolved this appeal. Reload.',
        imageId,
      });
    return { success: true, imageId };
  },

  // Rating and flag are corrections, not verdicts: neither clears `needsReview`, so the image stays in
  // the queue and still has to be accepted or removed.
  setRating: async ({ request, locals }) => {
    const form = await request.formData();
    const imageIds = parseIds(form.get('imageIds'));
    const marked = imageIds.length > 1 && (await secondReviewBulkRefusal(dbWrite, imageIds));
    if (marked) return fail(409, { error: marked });
    return rateImages(form, locals);
  },

  setFlag: async ({ request, locals }) => {
    const form = await request.formData();
    const imageIds = parseIds(form.get('imageIds'));
    const flagValue = parseImageFlagValue(String(form.get('flagValue') ?? ''));
    if (!imageIds.length) return fail(400, { error: 'Missing image id.' });
    if (!flagValue) return fail(400, { error: 'Unknown flag.' });
    const withheldFlag = await withheldRefusal(locals.user, imageIds);
    if (withheldFlag) return fail(403, { error: withheldFlag });
    const marked = imageIds.length > 1 && (await secondReviewBulkRefusal(dbWrite, imageIds));
    if (marked) return fail(409, { error: marked });

    const result = await setImageFlag({
      ...flagValue,
      imageIds,
      moderatorId: locals.user.id,
      csamReview: holdsCsamReview(locals.user),
    });
    if (!result.ok) return fail(400, { error: result.error });
    return { success: true };
  },

  unpublishModel3d: async ({ request, locals }) => {
    const form = await request.formData();
    const model3dId = Number(form.get('model3dId'));
    if (!model3dId) return fail(400, { error: 'Missing model id.' });
    await unpublishModel3d({ id: model3dId, userId: locals.user.id });
    return { success: true, model3dId };
  },

  // reportIds couples the report status (accept → Unactioned, block → Actioned).
  bulkAccept: async ({ request, locals, params }) => {
    const form = await request.formData();
    const marked = await secondReviewBulkRefusal(dbWrite, parseIds(form.get('imageIds')));
    if (marked) return fail(409, { error: marked });
    return acceptImagesWithReports(form, locals, params);
  },

  bulkBlock: async (event) => {
    const form = await event.request.formData();
    const marked = await secondReviewBulkRefusal(dbWrite, parseIds(form.get('imageIds')));
    if (marked) return fail(409, { error: marked });
    return removeImagesWithReports(form, event);
  },

  bulkResolveAppeal: async ({ request, locals }) => {
    const form = await request.formData();
    const imageIds = parseIds(form.get('imageIds'));
    const status = form.get('status') === 'Approved' ? 'Approved' : 'Rejected';
    const reason = parseResolutionReason(form, status);
    if (typeof reason === 'string') return fail(400, { error: reason });
    const withheld = await withheldRefusal(locals.user, imageIds);
    if (withheld) return fail(403, { error: withheld });
    const refused: AppealRestoreRefusedError[] = [];
    const closed = await mapLimit(imageIds, BULK_DB_CONCURRENCY, (imageId) =>
      resolveImageAppeal({
        imageId,
        status,
        ...reason,
        userId: locals.user.id,
        deferAppealEmail: true,
        csamReview: holdsCsamReview(locals.user),
      }).catch((e) => {
        if (!(e instanceof AppealRestoreRefusedError)) throw e;
        refused.push(e);
        return undefined;
      })
    );
    await sendBulkAppealEmails(closedAppellants(imageIds, closed), status === 'Approved');
    if (refused.length)
      return fail(409, {
        error: `${[...new Set(refused.map((r) => r.refusal))].join(' ')} Not approved: ${refused
          .map((r) => r.imageId)
          .join(', ')}.`,
      });
    return { success: true };
  },
} satisfies Actions;
