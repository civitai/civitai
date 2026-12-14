import { childSafetyImageCase } from '@civitai/db-queries/child-safety-case';
import { imageNotUsed } from '@civitai/db-queries/content-deletion';
import { csamReportListsImageSql } from '@civitai/shared/held-media';
import { Prisma } from '@prisma/client';
import { ImageConnectionType, MODEL_DESCRIPTION_CONNECTION_TYPES } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { toPrismaSql } from '~/server/db/prisma-sql-kysely';
import { connectionImageExists } from '~/server/selectors/image.selector';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { handleLogError } from '~/server/utils/errorHandling';
import { getContentMedia } from '~/server/services/article-content-cleanup.service';
import {
  assertContentUrlsUsable,
  linkContentImagesInTx,
  MODEL_ADDED_KEY_LOOKUPS,
  orphanedConnectionImageIds,
} from '~/server/services/content-images.service';
import { keysInText, recordedKeys, serverCopySql } from '~/server/services/image-url-ownership';
import {
  getReportListedHiddenImageIds,
  reportListedImageSql,
  type ReportListedViewer,
} from '~/server/services/report-listed-visibility';
import {
  mayDropWithheld,
  servedBody,
  withheldOnSave,
  type ServedBodyImage,
} from '~/server/utils/content-served-body';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { sanitizeHtml } from '~/utils/html-sanitize-helpers';

export type ModelDescriptionField = 'description' | 'sfwDescription';

export const MODEL_DESCRIPTION_CONNECTION: Record<ModelDescriptionField, ImageConnectionType> = {
  description: ImageConnectionType.Model,
  sfwDescription: ImageConnectionType.ModelSfw,
};

/** The input sanitizer's options for each field (`modelUpsertSchema`). */
const FIELD_SANITIZE = {
  description: { allowBlurbs: true, allowTables: true },
  sfwDescription: { allowTables: true },
} as const;

const FIELDS = Object.keys(MODEL_DESCRIPTION_CONNECTION) as ModelDescriptionField[];

type FieldTexts = Partial<Record<ModelDescriptionField, string | null | undefined>>;

const connectedImageSelect = {
  id: true,
  url: true,
  userId: true,
  ingestion: true,
  nsfwLevel: true,
  needsReview: true,
  blockedFor: true,
  tosViolation: true,
  modelRestricted: true,
  minor: true,
} as const;

/**
 * True in SQL for an `"Image"` row that goes with `modelIds` to their new owner: used by nothing but
 * their descriptions (`imageNotUsed`), not a server copy, and not held. A reader is served only the
 * owner's rows (`servedBody`), so a row left with the previous owner is withheld; one used elsewhere
 * stays. A held row (blocked, awaiting review, in a child-safety case or on a CSAM report) stays
 * with the owner it was held under, who is the one answerable for it.
 */
export const movesWithModelsSql = (modelIds: number[]) =>
  Prisma.sql`(${toPrismaSql(
    imageNotUsed({ entityTypes: MODEL_DESCRIPTION_CONNECTION_TYPES, entityIds: modelIds })
  )} AND NOT ${serverCopySql('Image')}
    AND "Image".ingestion::text <> 'Blocked' AND "Image"."needsReview" IS NULL
    AND NOT ${toPrismaSql(childSafetyImageCase('Image'))}
    AND NOT ${Prisma.raw(csamReportListsImageSql('"Image".id'))})`;

/**
 * The description image rows of `modelIds` a transfer moves to the new owner: each linked to a model
 * whose owner (read before the owner write) owns it, and `movesWithModelsSql`.
 */
export async function descriptionImagesMovingWith(modelIds: number[]) {
  if (!modelIds.length) return [];
  // primary: read inside the transfer's window, against the connections the last save wrote.
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT DISTINCT "Image".id
    FROM "ImageConnection" ic
    JOIN "Model" m ON m.id = ic."entityId"
    JOIN "Image" ON "Image".id = ic."imageId" AND "Image"."userId" = m."userId"
    WHERE ic."entityType" IN (${Prisma.join(MODEL_DESCRIPTION_CONNECTION_TYPES)})
      AND ic."entityId" = ANY(${modelIds}::int[])
      AND ${movesWithModelsSql(modelIds)}
  `;
  return rows.map((row) => row.id);
}

/**
 * Before a model description write: puts back the media the saver was not shown (`withheldOnSave`;
 * a model save is never the edit form's delete, so a missing placeholder's image goes back at the
 * end), then checks the urls each field adds (`assertContentUrlsUsable`). Returns the texts to write.
 */
export async function prepareModelDescriptionSave({
  modelId,
  ownerId,
  userId,
  isModerator,
  reportListedViewer = { seesReportListed: false, ownerSeesReportListed: true },
  sent,
  stored,
}: {
  modelId?: number;
  ownerId: number;
  userId: number;
  isModerator?: boolean;
  /** The saver's report-listed rights (`reportListedViewerOf(ctx)`), as the read that showed them the text. */
  reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
  sent: FieldTexts;
  stored: FieldTexts;
}) {
  const result: FieldTexts = { ...sent };
  const fields = FIELDS.filter((field) => typeof sent[field] === 'string');
  const restoring = fields.filter((field) => mayDropWithheld(sent[field]!, stored[field]));
  if (modelId && restoring.length) {
    // primary: the put-back must see the connections the last save wrote.
    const connections = await dbWrite.imageConnection.findMany({
      where: {
        entityId: modelId,
        entityType: { in: restoring.map((field) => MODEL_DESCRIPTION_CONNECTION[field]) },
        ...connectionImageExists,
      },
      select: { entityType: true, image: { select: connectedImageSelect } },
    });
    const listedHidden = await getReportListedHiddenImageIds(
      connections.map((c) => c.image.id),
      { userId, ...reportListedViewer },
      dbWrite
    );
    for (const field of restoring) {
      const text = sent[field]!;
      const kept = withheldOnSave({
        sent: text,
        stored: stored[field],
        connected: connections
          .filter((c) => c.entityType === MODEL_DESCRIPTION_CONNECTION[field])
          .map((c) => c.image),
        listedHidden,
        authorSaves: !isModerator && ownerId === userId,
        editForm: false,
      });
      // What was put back skipped the input sanitizer, so the whole text goes through it again.
      result[field] = kept === text ? text : sanitizeHtml(kept, FIELD_SANITIZE[field]);
    }
  }
  for (const field of fields) {
    await assertContentUrlsUsable({
      content: result[field] ?? '',
      storedContent: stored[field],
      userId,
      ownerId,
      kind: 'model',
    });
  }
  return result;
}

/**
 * Links one description field's images to its model in `tx` (`linkContentImagesInTx`) and drops
 * the connections of images no longer in it. A url with no row gets one only when `creatable`.
 */
export async function linkModelDescriptionInTx(
  tx: Prisma.TransactionClient,
  {
    modelId,
    ownerId,
    field,
    text,
    creatable,
  }: {
    modelId: number;
    ownerId: number;
    field: ModelDescriptionField;
    text: string;
    creatable: (url: string) => boolean;
  }
) {
  const entityType = MODEL_DESCRIPTION_CONNECTION[field];
  const media = getContentMedia(text);
  const linked = await linkContentImagesInTx(tx, {
    entityType,
    entityId: modelId,
    media,
    ownerId,
    creatable,
  });
  // A link the text still names stays, whoever owns its row: after a transfer the stored text names
  // the previous owner's rows, which passed the ownership rule when they were linked.
  const urls = [...new Set(media.map((medium) => medium.url))];
  const stillNamed = urls.length
    ? await tx.$queryRaw<{ imageId: number }[]>`
        SELECT ic."imageId" FROM "ImageConnection" ic
        JOIN "Image" i ON i.id = ic."imageId"
        WHERE ic."entityType" = ${entityType} AND ic."entityId" = ${modelId}
          AND i.url IN (${Prisma.join(urls)})
      `
    : [];
  const orphaned = await orphanedConnectionImageIds(tx, entityType, modelId, [
    ...linked.contentImageIds,
    ...stillNamed.map((row) => row.imageId),
  ]);
  if (orphaned.length)
    await tx.imageConnection.deleteMany({
      where: { entityType, entityId: modelId, imageId: { in: orphaned } },
    });
  // A row it did not create may already be Scanned, and a dropped one may have been: either can
  // change the model's level. A created row is Pending, which adds no level but fails the .com face.
  const levelMayChange =
    orphaned.length > 0 ||
    linked.contentImageIds.length > (field === 'sfwDescription' ? 0 : linked.created.length);
  return { ...linked, levelMayChange };
}

/**
 * After a model description write: links each written field's images. A url whose key lookup
 * failed or was past `MODEL_ADDED_KEY_LOOKUPS` stays unlinked until the backfill links it. A
 * failure is logged, never thrown: the save stands.
 */
export async function linkModelDescriptionImages({
  modelId,
  ownerId,
  editorId,
  written,
  stored = {},
}: {
  modelId: number;
  ownerId: number;
  editorId: number;
  written: FieldTexts;
  stored?: FieldTexts;
}) {
  try {
    const fields = FIELDS.filter((field) => written[field] !== undefined);
    const toIngest: { id: number; url: string }[] = [];
    let levelMayChange = false;
    for (const field of fields) {
      const text = written[field] ?? '';
      const storedUrls = new Set(
        stored[field] ? getContentMedia(stored[field]!).map((medium) => medium.url) : []
      );
      const added = [...new Set(getContentMedia(text).map((medium) => medium.url))].filter(
        (url) => !storedUrls.has(url)
      );
      const rows: { url: string }[] = [];
      if (added.length)
        rows.push(
          // primary: a row a save moments ago created must count, so its key is not looked up again.
          ...(await dbWrite.image.findMany({
            where: { url: { in: added } },
            select: { url: true },
          }))
        );
      const rowed = new Set(rows.map((row) => row.url));
      const { recorded } = await recordedKeys(
        added.filter((url) => !rowed.has(url)).slice(0, MODEL_ADDED_KEY_LOOKUPS),
        { issuedTo: [ownerId, editorId] }
      );
      const linked = await dbWrite.$transaction((tx) =>
        linkModelDescriptionInTx(tx, {
          modelId,
          ownerId,
          field,
          text,
          creatable: (url) => recorded.has(url),
        })
      );
      toIngest.push(...linked.created, ...linked.pendingExisting);
      levelMayChange ||= linked.levelMayChange;
    }
    return { toIngest, levelMayChange };
  } catch (error) {
    handleLogError(error as Error, 'model-description-image-linking', { modelId });
    // The transaction of a field before the failure may have committed.
    return { toIngest: [], levelMayChange: true };
  }
}

function mayHoldDescriptionMedia(text: string | null | undefined): text is string {
  return !!text && (/<img|<edge-media/i.test(text) || keysInText(text).length > 0);
}

type ModelDescriptionViewer = {
  userId?: number;
  isModerator?: boolean;
  reportListed: ReportListedViewer;
  /** The level the viewer is served at; a reader gets no image rated outside it. */
  browsingLevel: number;
};

/**
 * The description each model is served to `viewer` (`servedBody`): a reader gets only images
 * linked to the model, cleared and rated within its browsing level (the .com face's description,
 * within .com's too), never an off-site `img`; the owner all but what is withheld from
 * them; a moderator all but report-listed images they may not see. With the
 * `model-description-media-raw` flag on (and unless `ignoreRawFlag`), the stored text. At most one
 * query, for the texts that name media at all.
 */
export async function servedModelDescriptions(
  items: {
    id: number;
    ownerId: number;
    field: ModelDescriptionField;
    text: string | null | undefined;
  }[],
  viewer: ModelDescriptionViewer,
  { edit = false, ignoreRawFlag = false }: { edit?: boolean; ignoreRawFlag?: boolean } = {}
) {
  const served = items.map((item) => item.text ?? null);
  const pending = items
    .map((item, index) => ({ ...item, index }))
    .filter((item) => mayHoldDescriptionMedia(item.text));
  if (!pending.length) return served;
  if (viewer.isModerator && viewer.reportListed.seesReportListed) return served;
  if (!ignoreRawFlag && (await isFlipt(FLIPT_FEATURE_FLAGS.MODEL_DESCRIPTION_MEDIA_RAW)))
    return served;

  const rows = await dbRead.$queryRaw<
    (ServedBodyImage & {
      entityId: number;
      entityType: string;
      visible: boolean;
      modelMinor: boolean;
    })[]
  >`
    SELECT ic."entityId", ic."entityType", i.id, i.url, i."userId", i.ingestion, i."nsfwLevel",
      i."needsReview", i."blockedFor", i."tosViolation", i."modelRestricted", i.minor,
      ${reportListedImageSql(viewer.reportListed)} AS visible,
      COALESCE(m.minor, FALSE) AS "modelMinor"
    FROM "ImageConnection" ic
    JOIN "Image" i ON i.id = ic."imageId"
    LEFT JOIN "Model" m ON m.id = ic."entityId"
    WHERE ic."entityType" IN (${ImageConnectionType.Model}, ${ImageConnectionType.ModelSfw})
      AND ic."entityId" IN (${Prisma.join([...new Set(pending.map((item) => item.id))])})
  `;
  for (const item of pending) {
    // A minor model's flag counts as its images' own, as the gallery's sync applies it to post images.
    const bodyImages = rows
      .filter(
        (row) =>
          row.entityId === item.id && row.entityType === MODEL_DESCRIPTION_CONNECTION[item.field]
      )
      .map((row) => (row.modelMinor ? { ...row, minor: true } : row));
    served[item.index] = servedBody(item.text!, {
      bodyImages,
      listedHidden: new Set(bodyImages.filter((row) => !row.visible).map((row) => row.id)),
      isOwner: viewer.userId !== undefined && viewer.userId === item.ownerId,
      isModerator: !!viewer.isModerator,
      ownerId: item.ownerId,
      edit,
      keepUnlinked: true,
      dropOffSiteImages: true,
      browsingLevel:
        item.field === 'sfwDescription'
          ? viewer.browsingLevel & sfwBrowsingLevelsFlag
          : viewer.browsingLevel,
    }).content;
  }
  return served;
}
