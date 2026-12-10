import { CSAM_REPORT_LISTED_IMAGE_IDS_FROM_REPORTS_SQL } from '@civitai/shared/held-media';
import { childSafetyImageCase } from '@civitai/db-queries/child-safety-case';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { toPrismaSql } from '~/server/db/prisma-sql-kysely';
import { finalCsamHeldSql } from '~/server/services/creator-service-deal-file-held-sql';
import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import { Flags } from '~/shared/utils/flags';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { GetObjectCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import { getEdgeUrl } from '~/client-utils/edge-url';
import type {
  ServiceDealAccessKind,
  ServiceDealAccessRole,
  Tracker,
} from '~/server/clickhouse/tracker';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { holdServiceDealForReview } from '~/server/services/creator-service-escrow.service';
import { transitionDeal } from '~/server/services/creator-service-deal.service';
import {
  dealReadyToDeliver,
  entryImageGone,
  fileImageGone,
  liveFile,
  SCANNED_FILE_KINDS,
} from '~/server/services/creator-service-deal-file-sql';
import { isFinalsMalwareScanOn } from '~/server/services/creator-service-deal-file-scan';
import {
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
  throwServiceUnavailableError,
} from '~/server/utils/errorHandling';
import {
  buildScanCopy,
  buildWatermarkedPreview,
  PreviewRejectedError,
} from '~/server/utils/service-deal-preview';
import { buildWatermarkedVideoPreview } from '~/server/services/creator-service-deal-video-preview';
import {
  SERVICE_ATTACHMENT_MAX_FILES,
  SERVICE_FILE_DOWNLOAD_EXPIRY_SECONDS,
  SERVICE_FINAL_EXTENSIONS,
  SERVICE_FINAL_PDF_REFUSAL,
  SERVICE_FINAL_VIDEO_EXTENSIONS,
  SERVICE_FINAL_VIDEO_MAX_BYTES,
  SERVICE_FINAL_VIDEO_TOO_LARGE,
  SERVICE_FINAL_MAX_BYTES,
  SERVICE_FINAL_MAX_FILES,
  SERVICE_PREVIEW_ANIMATED_MAX_BYTES,
  SERVICE_PREVIEW_GIVE_UP_MS,
  SERVICE_FINAL_OVER_LEVEL_REASON,
  SERVICE_PREVIEW_OVER_LEVEL_REASON,
  SERVICE_PREVIEW_MAX_BYTES,
  SERVICE_PREVIEW_MAX_FILES,
  SERVICE_PREVIEW_MIME_TYPES,
  SERVICE_DEAL_HOLD_REASONS,
  SERVICE_PREVIEW_PROCESSING_STALE_MS,
  SERVICE_PREVIEW_VIDEO_GIVE_UP_MS,
  SERVICE_PREVIEW_VIDEO_MAX_BYTES,
  SERVICE_PREVIEW_VIDEO_MIME_TYPES,
  SERVICE_ZIP_IMAGE_EXTENSIONS,
  SERVICE_ZIP_MAX_IMAGE_BYTES,
  isVideoPreviewMime,
} from '~/shared/constants/creator-services.constants';
import type {
  ServiceDealFileKind,
  ServiceDealFileScanStatus,
  ServiceDealFileStatus,
  ServicePreviewKind,
} from '~/shared/utils/prisma/enums';
import {
  deleteObject,
  getBucket,
  getGetUrlByKey,
  getPutUrl,
  getImageUploadBackend,
  getS3Client,
  headObject,
  uploadImageBufferToStore,
} from '~/utils/s3-utils';
import { copyObject } from '~/utils/s3-copy';
import { purgeObjectVersions } from '@civitai/storage/s3-purge-versions';
import { dealFilesHeld } from '~/server/services/creator-service-deal-file-retention';

/**
 * Delivery files for a Creator Services deal.
 *
 * Who may do what is decided in SQL on the deal row, never from an id in the input: uploads need
 * the deal's seller and a deal still being worked (Accepted or InRevision). A file belongs to the
 * deal's CURRENT round (`revisionsUsed`), the same round the escrow's gates read.
 *
 * An Attachment is the buyer's: uploaded from the request until the seller delivers, scanned by the
 * Final pipeline, and kept from the seller until it passes. Nothing that gates delivery or payout
 * counts it.
 */

/** Statuses a seller may upload in. */
const WORKING = Prisma.sql`'Accepted'::"ServiceDealStatus", 'InRevision'::"ServiceDealStatus"`;
/** Statuses a buyer may attach in: from the request until the seller delivers. */
const ATTACHABLE = Prisma.sql`'Requested'::"ServiceDealStatus", 'Accepted'::"ServiceDealStatus",
  'InRevision'::"ServiceDealStatus"`;
// Compared as text, so seller paths do not depend on the enum value existing: the client deploys
// before the migration that adds it.
const NOT_ATTACHMENT = Prisma.sql`f."kind"::text <> 'Attachment'`;
const LIVE_F = liveFile(Prisma.sql`f`);
/** A deal that ended without the work: the seller loses the buyer's attachments. */
const CLOSED_TO_SELLER = new Set(['Declined', 'Expired', 'Cancelled']);

const UPLOAD_KEY_ROOT = 'service-deals';
const HELD_COPY_ATTEMPTS = 3;

/** What a seller types is shown back; strip paths and control characters, and bound it. */
export function cleanFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return (cleaned || 'file').slice(0, 120);
}

/** The extension of a file name, lower-cased; a name with none has none. */
export const fileExtension = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

export const isFinalVideoName = (fileName: string) =>
  (SERVICE_FINAL_VIDEO_EXTENSIONS as readonly string[]).includes(
    fileExtension(cleanFileName(fileName))
  );

/** Refuses a Final we cannot inspect: an unknown type, or an archive other than a plain .zip. */
export function assertFinalFileType(fileName: string, { video = true } = {}) {
  const extension = fileExtension(cleanFileName(fileName));
  if (extension === 'pdf') throw throwBadRequestError(SERVICE_FINAL_PDF_REFUSAL);
  if (
    !(SERVICE_FINAL_EXTENSIONS as readonly string[]).includes(extension) ||
    (!video && isFinalVideoName(fileName))
  )
    throw throwBadRequestError(
      video
        ? 'This file type cannot be delivered. Use a .zip, a model file, or an image, video, audio or text file.'
        : 'This file type cannot be attached. Use a .zip, a model file, or an image, audio or text file.'
    );
}

/** The type and size limits a Final has, which an Attachment shares, video aside. */
function assertScannableFile(fileName: string, size: number, { video = true } = {}) {
  assertFinalFileType(fileName, { video });
  if (size > SERVICE_FINAL_MAX_BYTES) throw throwBadRequestError('That file is too large.');
  if (isFinalVideoName(fileName) && size > SERVICE_FINAL_VIDEO_MAX_BYTES)
    throw throwBadRequestError(SERVICE_FINAL_VIDEO_TOO_LARGE);
  // An image is scanned whole, so it has its own, lower, cap.
  if (
    (SERVICE_ZIP_IMAGE_EXTENSIONS as readonly string[]).includes(
      fileExtension(cleanFileName(fileName))
    ) &&
    size > SERVICE_ZIP_MAX_IMAGE_BYTES
  )
    throw throwBadRequestError(
      `An image cannot be more than ${Math.floor(SERVICE_ZIP_MAX_IMAGE_BYTES / (1024 * 1024))} MB.`
    );
}

const isPreviewMime = (mime: string) =>
  (SERVICE_PREVIEW_MIME_TYPES as readonly string[]).includes(mime);

/** GIF and WebP may be animated, so they get the animated allowance until the bytes say otherwise. */
const previewByteCap = (mime: string) =>
  mime === 'image/gif' || mime === 'image/webp'
    ? SERVICE_PREVIEW_ANIMATED_MAX_BYTES
    : SERVICE_PREVIEW_MAX_BYTES;

type UploadDealRow = {
  id: number;
  round: number;
  previewKind: ServicePreviewKind;
  files: number;
};

export async function requestServiceDealUpload({
  dealId,
  userId,
  kind,
  fileName,
  mimeType,
  size,
}: {
  dealId: number;
  userId: number;
  kind: Exclude<ServiceDealFileKind, 'Attachment'>;
  fileName: string;
  mimeType: string;
  size: number;
}) {
  // The input schema says the same; a caller that skips it must not create a buyer's Attachment.
  if (kind !== 'Preview' && kind !== 'Final') throw throwBadRequestError('Unknown file kind.');
  // The buyer sees the file name. Scanned as it will be stored.
  await throwOnBlockedUserContent(cleanFileName(fileName), { surface: 'service-deal-file' });

  if (kind === 'Preview' && isVideoPreviewMime(mimeType)) {
    if (size > SERVICE_PREVIEW_VIDEO_MAX_BYTES)
      throw throwBadRequestError(
        `Preview is too large (max ${Math.floor(
          SERVICE_PREVIEW_VIDEO_MAX_BYTES / (1024 * 1024)
        )} MB).`
      );
  } else if (kind === 'Preview') {
    if (!isPreviewMime(mimeType))
      throw throwBadRequestError('Previews must be JPEG, PNG, WebP or GIF images.');
    if (size > previewByteCap(mimeType))
      throw throwBadRequestError(
        `Preview is too large (max ${Math.floor(previewByteCap(mimeType) / (1024 * 1024))} MB).`
      );
  } else {
    assertScannableFile(fileName, size);
  }

  const created = await dbWrite.$transaction(async (tx) => {
    // Lock the deal row so two uploads cannot both pass the count below.
    const [deal] = await tx.$queryRaw<UploadDealRow[]>`
      SELECT d."id", d."revisionsUsed" AS "round", d."previewKind",
        (SELECT count(*)::int FROM "ServiceDealFile" f
          WHERE f."dealId" = d."id" AND f."round" = d."revisionsUsed"
            AND f."kind" = ${kind}::"ServiceDealFileKind" AND ${LIVE_F}) AS "files"
      FROM "ServiceDeal" d
      WHERE d."id" = ${dealId}::int AND d."sellerId" = ${userId}::int
        AND d."status" IN (${WORKING})
      FOR UPDATE`;
    // 404 for a deal that is not theirs, and the same for one that has moved on.
    if (!deal) throw throwNotFoundError('Deal not found');

    if (kind === 'Preview') {
      const max = SERVICE_PREVIEW_MAX_FILES[deal.previewKind];
      if (max === 0) throw throwBadRequestError('This service does not take a preview.');
      if (isVideoPreviewMime(mimeType) && deal.previewKind !== 'Video')
        throw throwBadRequestError('Previews must be JPEG, PNG, WebP or GIF images.');
      if (deal.files >= max)
        throw throwConflictError(`This delivery already has ${max === 1 ? 'a' : max} preview.`);
    } else if (deal.files >= SERVICE_FINAL_MAX_FILES) {
      throw throwConflictError(`A delivery can have at most ${SERVICE_FINAL_MAX_FILES} files.`);
    }

    // The key is minted here from the ids alone, never from the file name.
    const s3Key = `${UPLOAD_KEY_ROOT}/uploads/${dealId}/${
      deal.round
    }/${kind.toLowerCase()}/${randomUUID()}`;
    const [row] = await tx.$queryRaw<{ id: number }[]>`
      INSERT INTO "ServiceDealFile" ("dealId", "round", "kind", "s3Key", "fileName", "mimeType", "size")
      VALUES (${dealId}::int, ${deal.round}::int, ${kind}::"ServiceDealFileKind", ${s3Key}::text,
        ${cleanFileName(fileName)}::text, ${mimeType}::text, ${size}::int)
      RETURNING "id"`;
    return { id: row.id, s3Key };
  });

  const { url } = await getPutUrl(created.s3Key);
  return { fileId: created.id, uploadUrl: url };
}

/**
 * The buyer attaches a file to their deal. The attestations are required by the input schema; the
 * time they were given is stored on the row.
 */
export async function requestServiceDealAttachment({
  dealId,
  userId,
  fileName,
  mimeType,
  size,
  rightsAttested,
  likenessAttested,
}: {
  dealId: number;
  userId: number;
  fileName: string;
  mimeType: string;
  size: number;
  rightsAttested: boolean;
  likenessAttested: boolean;
}) {
  // `attestedAt` records both; the input schema requires them too.
  if (rightsAttested !== true || likenessAttested !== true)
    throw throwBadRequestError('Confirm both statements to attach files.');
  // An Attachment passes only on a malware scan that ran (see `recordFinalScanResult`).
  if (!(await isFinalsMalwareScanOn()))
    throw throwBadRequestError('Attaching files is not available right now.');
  // The seller sees the file name once the file passes. Scanned as it will be stored.
  await throwOnBlockedUserContent(cleanFileName(fileName), { surface: 'service-deal-file' });
  assertScannableFile(fileName, size, { video: false });

  const created = await dbWrite.$transaction(async (tx) => {
    const [deal] = await tx.$queryRaw<{ id: number; round: number; files: number }[]>`
      SELECT d."id", d."revisionsUsed" AS "round",
        (SELECT count(*)::int FROM "ServiceDealFile" f
          WHERE f."dealId" = d."id" AND f."kind"::text = 'Attachment' AND ${LIVE_F}) AS "files"
      FROM "ServiceDeal" d
      WHERE d."id" = ${dealId}::int AND d."buyerId" = ${userId}::int
        AND d."status" IN (${ATTACHABLE})
      FOR UPDATE`;
    if (!deal) throw throwNotFoundError('Deal not found');
    if (deal.files >= SERVICE_ATTACHMENT_MAX_FILES)
      throw throwConflictError(
        `A request can have at most ${SERVICE_ATTACHMENT_MAX_FILES} attached files.`
      );

    const s3Key = `${UPLOAD_KEY_ROOT}/uploads/${dealId}/${deal.round}/attachment/${randomUUID()}`;
    const [row] = await tx.$queryRaw<{ id: number }[]>`
      INSERT INTO "ServiceDealFile"
        ("dealId", "round", "kind", "s3Key", "fileName", "mimeType", "size", "attestedAt")
      VALUES (${dealId}::int, ${
      deal.round
    }::int, 'Attachment'::"ServiceDealFileKind", ${s3Key}::text,
        ${cleanFileName(fileName)}::text, ${mimeType}::text, ${size}::int, now())
      RETURNING "id"`;
    return { id: row.id, s3Key };
  });

  const { url } = await getPutUrl(created.s3Key);
  return { fileId: created.id, uploadUrl: url };
}

type OwnedFileRow = {
  id: number;
  dealId: number;
  round: number;
  kind: ServiceDealFileKind;
  s3Key: string;
  fileName: string;
  mimeType: string;
  size: number;
  status: ServiceDealFileStatus;
  imageId: number | null;
};

/** Which of a deal's files a user may change: `scope` is a condition on `f` and `d`. */
async function findOwnFile(fileId: number, scope: Prisma.Sql) {
  const [file] = await dbWrite.$queryRaw<OwnedFileRow[]>`
    SELECT f."id", f."dealId", f."round", f."kind", f."s3Key", f."fileName", f."mimeType", f."size",
      f."status", f."imageId"
    FROM "ServiceDealFile" f JOIN "ServiceDeal" d ON d."id" = f."dealId"
    WHERE f."id" = ${fileId}::int AND ${scope}`;
  return file ?? null;
}

/** The seller's own delivery file, in the current round of a deal still being worked. */
const sellerScope = (userId: number) => Prisma.sql`d."sellerId" = ${userId}::int
  AND d."status" IN (${WORKING}) AND f."round" = d."revisionsUsed" AND ${NOT_ATTACHMENT}
  AND ${LIVE_F}`;

/** The buyer's own attachment, in a deal the seller has not delivered yet. */
const buyerAttachmentScope = (userId: number) => Prisma.sql`d."buyerId" = ${userId}::int
  AND d."status" IN (${ATTACHABLE}) AND f."kind"::text = 'Attachment' AND ${LIVE_F}`;

const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * The first bytes of a zip: it must be one, and its first entry must not be encrypted. A cheap
 * check from a ranged read; the whole directory is read when the archive is unpacked.
 */
export function zipHeaderRefusal(head: Buffer) {
  if (head.length < 8 || !head.subarray(0, 4).equals(ZIP_LOCAL_HEADER))
    return 'This is not a valid .zip file.';
  // General-purpose flag, bit 0: the entry is encrypted.
  if (head.readUInt16LE(6) & 1) return 'Password-protected archives cannot be delivered.';
  return null;
}

async function zipRefusal(bucket: string, key: string) {
  try {
    const response = await getS3Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-63' })
    );
    if (!response.Body) return 'This is not a valid .zip file.';
    return zipHeaderRefusal(Buffer.from(await response.Body.transformToByteArray()));
  } catch {
    // Not a verdict on the file: the bucket could not be read. Nothing is deleted.
    throw throwConflictError('The upload could not be checked yet. Try again in a moment.');
  }
}

/**
 * Fails a file. `onlyFrom` limits it to a file still in that status: a call that lost a race must
 * not undo another call that already moved the file on (an upload completed twice at once).
 */
const failFile = (fileId: number, reason: string, onlyFrom: ServiceDealFileStatus | null = null) =>
  dbWrite.$executeRaw`
    UPDATE "ServiceDealFile"
    SET "status" = 'Failed'::"ServiceDealFileStatus", "failReason" = ${reason}::text
    WHERE "id" = ${fileId}::int
      AND (${onlyFrom}::text IS NULL OR "status"::text = ${onlyFrom}::text)`;

export const completeServiceDealUpload = ({ fileId, userId }: { fileId: number; userId: number }) =>
  completeUpload(fileId, sellerScope(userId));

export const completeServiceDealAttachment = ({
  fileId,
  userId,
}: {
  fileId: number;
  userId: number;
}) => completeUpload(fileId, buyerAttachmentScope(userId));

/**
 * The uploader says the bytes are in the bucket. They hold a long-lived upload URL for the key
 * they were given, so nothing they could still write to is trusted: the object is COPIED to a key
 * only the server ever has, and every check here, and every later read, is of that copy. A size
 * that is not the declared one fails the file and removes both objects.
 */
async function completeUpload(fileId: number, scope: Prisma.Sql) {
  const file = await findOwnFile(fileId, scope);
  if (!file) throw throwNotFoundError('File not found');
  if (file.status !== 'Uploading') return { id: file.id, status: file.status };

  const bucket = await getBucket();
  const uploaded = await headObject(bucket, file.s3Key);
  if (uploaded.status === 'unknown') throw couldNotCheck();
  if (uploaded.status === 'absent')
    throw throwBadRequestError('The file has not finished uploading.');

  const heldKey = `${UPLOAD_KEY_ROOT}/files/${file.dealId}/${
    file.round
  }/${file.kind.toLowerCase()}/${randomUUID()}`;
  const sizeMismatch = async () => {
    const reason = 'The uploaded file did not match its declared size.';
    if ((await failFile(file.id, reason, 'Uploading')) === 0) return currentState(file.id);
    await discardFailedUpload(bucket, file, heldKey);
    throw throwBadRequestError(reason);
  };
  // Before the copy, so an upload of the wrong size is never copied.
  if (uploaded.size !== null && uploaded.size !== file.size) return sizeMismatch();
  try {
    await copyObject({
      client: getS3Client(),
      bucket,
      sourceKey: file.s3Key,
      destKey: heldKey,
      size: file.size,
    });
  } catch (error) {
    // Not a verdict on the file: the bucket could not be read, or the upload changed under the copy.
    // Nothing is deleted; a retry measures it again.
    logToAxiom({
      type: 'error',
      name: 'service-deal-file-copy',
      message: 'could not copy an upload to its held key',
      payload: { fileId: file.id, size: file.size, error: (error as Error)?.message },
    });
    throw couldNotCheck();
  }

  // The copy is what gets measured. The uploader can no longer change it.
  const held = await headObject(bucket, heldKey);
  if (held.status === 'unknown') throw couldNotCheck();
  if (held.status === 'absent' || held.size !== file.size) return sizeMismatch();

  if (file.kind !== 'Preview' && fileExtension(file.fileName) === 'zip') {
    const refusal = await zipRefusal(bucket, heldKey);
    if (refusal) {
      if ((await failFile(file.id, refusal, 'Uploading')) === 0) return currentState(file.id);
      await discardFailedUpload(bucket, file, heldKey);
      throw throwBadRequestError(refusal);
    }
  }

  // A preview is processed by the job; a final or attachment is ready now and is unpacked by the job.
  const next: ServiceDealFileStatus = file.kind === 'Preview' ? 'Processing' : 'Ready';
  // Under the deal lock and the same scope as the lookup: the deal may have moved on (a delivery
  // closes the attach window) while the copy above was being made.
  const moved = await dbWrite.$transaction(async (tx) => {
    const [deal] = await tx.$queryRaw<{ id: number }[]>`
      SELECT d."id" FROM "ServiceDeal" d JOIN "ServiceDealFile" f ON f."dealId" = d."id"
      WHERE f."id" = ${file.id}::int AND ${scope}
      FOR UPDATE OF d`;
    if (!deal) return null;
    return tx.$executeRaw`
      UPDATE "ServiceDealFile"
      SET "status" = ${next}::"ServiceDealFileStatus", "uploadedAt" = now(), "s3Key" = ${heldKey}::text
      WHERE "id" = ${file.id}::int AND "status" = 'Uploading'::"ServiceDealFileStatus"`;
  });
  // The uploader's key is dead either way. A repeat call that lost the race removes its own copy.
  await deleteObject(bucket, moved === 1 ? file.s3Key : heldKey).catch(() => null);
  if (moved === null) throw throwConflictError('This deal no longer takes this file.');
  return { id: file.id, status: next };
}

/**
 * A refused upload: the uploader's key goes, and the server's copy goes too unless the file must be
 * kept (`mustKeep`), in which case the row points at it. The file stays Failed either way, so it
 * looks the same to its uploader and nothing but the moderator tools serves it.
 */
async function discardFailedUpload(bucket: string, file: OwnedFileRow, heldKey: string) {
  await deleteObject(bucket, file.s3Key).catch(() => null);
  const kept = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" f SET "s3Key" = ${heldKey}::text
    WHERE f."id" = ${file.id}::int AND ${mustKeep(Prisma.sql`f`)}`;
  if (!kept) await deleteObject(bucket, heldKey).catch(() => null);
}

/** A key the uploader was given and can still write to, not a copy the server made. */
const isUploaderKey = (key: string) => key.startsWith(`${UPLOAD_KEY_ROOT}/uploads/`);

/**
 * Where a file stands now. A completion that lost a race to another call returns this instead of
 * failing the file or deleting anything: the other call's result is the one that stands, and its
 * objects are not ours to remove.
 */
async function currentState(fileId: number) {
  const [row] = await dbWrite.$queryRaw<{ status: ServiceDealFileStatus }[]>`
    SELECT "status" FROM "ServiceDealFile" WHERE "id" = ${fileId}::int`;
  if (!row) throw throwNotFoundError('File not found');
  return { id: fileId, status: row.status };
}

const couldNotCheck = () =>
  throwConflictError('The upload could not be checked yet. Try again in a moment.');

/**
 * Removes a file from a delivery that has not been sent yet. The deal row is locked first, as
 * delivering locks it, so a delete cannot slip between "the round is ready" and "it is delivered".
 */
export const deleteServiceDealFile = ({ fileId, userId }: { fileId: number; userId: number }) =>
  deleteFile(fileId, sellerScope(userId));

/** The buyer removes an attachment, until the seller delivers. */
export const deleteServiceDealAttachment = ({
  fileId,
  userId,
}: {
  fileId: number;
  userId: number;
}) => deleteFile(fileId, buyerAttachmentScope(userId));

async function deleteFile(fileId: number, scope: Prisma.Sql) {
  const removed = await dbWrite.$transaction(async (tx) => {
    const [deal] = await tx.$queryRaw<{ id: number }[]>`
      SELECT d."id" FROM "ServiceDeal" d JOIN "ServiceDealFile" f ON f."dealId" = d."id"
      WHERE f."id" = ${fileId}::int AND ${scope}
      FOR UPDATE OF d`;
    if (!deal) throw throwNotFoundError('File not found');
    // Re-read under the lock: the state above is the one that is true now. Every entry is locked,
    // so an unpack still attaching copies waits for this to finish.
    await tx.$queryRaw`
      SELECT 1 FROM "ServiceDealFileEntry" e WHERE e."fileId" = ${fileId}::int FOR UPDATE OF e`;
    // An image that passed has no more use for its copy.
    const copies = await tx.$queryRaw<{ id: number; imageId: number }[]>`
      SELECT e."id", e."imageId" FROM "ServiceDealFileEntry" e
      WHERE e."fileId" = ${fileId}::int AND e."imageId" IS NOT NULL
        AND e."scanStatus" = 'Passed'::"ServiceDealFileScanStatus"`;
    // Only hidden here; purgeRemovedFiles deletes what nothing keeps. The work below must depend
    // on the file alone, never on what keeps it.
    const [file] = await tx.$queryRaw<
      { id: number; s3Key: string; watermarkedKey: string | null }[]
    >`
      UPDATE "ServiceDealFile" f SET "removedAt" = now()
      WHERE f."id" = ${fileId}::int
      RETURNING f."id", f."s3Key", f."watermarkedKey"`;
    return { file, copies };
  });

  const { file } = removed;
  await deleteEntryCopies(removed.copies);
  // An upload never completed still sits at the uploader's key, which they can write to: the
  // server keeps its own copy instead.
  if (isUploaderKey(file.s3Key)) await keepServerCopy(await getBucket(), file.id, file.s3Key);
  if (file.watermarkedKey) await dropPreviewCopy(file.id, file.watermarkedKey);
  return { id: file.id };
}

type FileObjects = {
  id: number;
  s3Key: string;
  deliveryKey: string | null;
  /** A published preview's copy, in the image store. */
  watermarkedKey?: string | null;
  imageId: number | null;
};

/** Deletes scan copies one by one; returns the ids that went. A copy kept for its case stays. */
async function deleteImages(imageIds: number[], onDeleted?: CopyDeleteRecord) {
  const gone: number[] = [];
  if (!imageIds.length) return gone;
  const service = await import('~/server/services/image.service');
  for (const id of imageIds) {
    const deleted = await service
      .deleteImages([id], {
        updatePosts: false,
        actor: { system: 'creator-service-deal-file' },
        onDeleted,
      })
      .catch(() => null);
    if (deleted?.some((row) => row.id === id)) gone.push(id);
  }
  return gone;
}

/**
 * Marks entries whose copies a delete is about to remove, so a retry can tell its own delete from one
 * made elsewhere. Only a copy still there is marked: one already gone was not this delete's.
 */
export async function markCopyDeletes(entryIds: number[]) {
  if (!entryIds.length) return;
  await dbWrite.$executeRaw`
    UPDATE "ServiceDealFileEntry" e SET "copyDeleteStartedAt" = now()
    WHERE e."id" IN (${Prisma.join(entryIds)})
      AND EXISTS (SELECT 1 FROM "Image" i WHERE i."id" = e."imageId")`;
}

/** Runs in an image delete's own transaction (`onDeleted`), with the rows it deleted. */
export type CopyDeleteRecord = (db: Kysely<DB>, deleted: { id: number }[]) => Promise<void>;

/**
 * Lets go of these entries' copies that the delete running it removed, in that delete's own
 * transaction, so a crash cannot leave a copy gone and its entry still pointed: either both commit
 * or neither. An entry no file owns goes with its copy. Which entries went is read from what the
 * delete returned once committed, never from here: this runs before the commit, which may fail.
 */
export function releaseEntryCopies(entryIds: number[]): CopyDeleteRecord {
  return async (db, deleted) => {
    await sql`
      WITH released AS (
        SELECT e."id", e."fileId" FROM "ServiceDealFileEntry" e
        WHERE e."id" = ANY(${entryIds}::int[])
          AND e."imageId" = ANY(${deleted.map(({ id }) => id)}::int[])
      ), dropped AS (
        DELETE FROM "ServiceDealFileEntry" e USING released r
        WHERE e."id" = r."id" AND r."fileId" IS NULL RETURNING e."id"
      ), cleared AS (
        UPDATE "ServiceDealFileEntry" e
        SET "imageId" = NULL, "scanKey" = NULL, "copyDeleteStartedAt" = NULL
        FROM released r WHERE e."id" = r."id" AND r."fileId" IS NOT NULL RETURNING e."id"
      )
      SELECT "id" FROM dropped UNION ALL SELECT "id" FROM cleared`.execute(db);
  };
}

/**
 * After a delete that ran `releaseEntryCopies`: an entry whose copy still exists (kept for its case,
 * or the delete failed) is unmarked and stays pointed. One still marked whose copy is gone was not
 * let go by this delete, so its copy went some other way: it stays pointed and marked, its file
 * refused (`fileImageGone`), and is logged as stranded.
 */
export async function settleCopyDeletes(entryIds: number[]) {
  if (!entryIds.length) return;
  const stranded = await dbWrite.$queryRaw<{ id: number; fileId: number | null }[]>`
    SELECT e."id", e."fileId" FROM "ServiceDealFileEntry" e
    WHERE e."id" IN (${Prisma.join(entryIds)}) AND e."copyDeleteStartedAt" IS NOT NULL
      AND ${entryImageGone(Prisma.sql`e`)}`;
  for (const { id, fileId } of stranded)
    logToAxiom({
      name: 'deal_copy_settle_stranded',
      type: 'warning',
      message: 'a marked scan copy is gone, but not by this delete; its file stays refused',
      entryId: id,
      fileId,
    });
  await dbWrite.$executeRaw`
    UPDATE "ServiceDealFileEntry" e SET "copyDeleteStartedAt" = NULL
    WHERE e."id" IN (${Prisma.join(entryIds)}) AND e."copyDeleteStartedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "Image" i WHERE i."id" = e."imageId")`;
}

/** Marks, deletes and settles these entries' scan copies; returns the entry ids let go. */
async function deleteEntryCopies(entries: { id: number; imageId: number }[]) {
  const ids = entries.map(({ id }) => id);
  await markCopyDeletes(ids);
  const gone = await deleteImages(
    entries.map(({ imageId }) => imageId),
    releaseEntryCopies(ids)
  );
  await settleCopyDeletes(ids);
  return entries.filter(({ imageId }) => gone.includes(imageId)).map(({ id }) => id);
}

/** Deletes every stored version of one object; false (and logged) when any may remain. */
async function deleteEveryVersion(
  { client, bucket, key }: { client: S3Client; bucket: string; key: string },
  fileId: number
) {
  const remaining = await purgeObjectVersions({ client, bucket, key })
    .then((result) => result.remaining)
    .catch(async (error: { name?: string; $metadata?: { httpStatusCode?: number } }) => {
      // A store without versioning answers 501: there the plain delete is the whole delete.
      const unversioned =
        error?.$metadata?.httpStatusCode === 501 || error?.name === 'NotImplemented';
      const plain = await deleteObject(bucket, key, client).then(
        () => true,
        () => false
      );
      return unversioned && plain ? 0 : null;
    });
  if (remaining === 0) return true;
  logToAxiom({
    name: 'creator-service-deal-file',
    type: 'warning',
    message: 'object versions may remain after delete',
    fileId,
    payload: { remaining },
  });
  return false;
}

/**
 * A removed preview's public copy goes when it is removed, kept or not: it is derived, and the
 * upload itself is what a hold keeps. Clears the key once the copy is gone.
 */
async function dropPreviewCopy(fileId: number, key: string) {
  const gone = await getImageUploadBackend()
    .then(({ s3, bucket }) => deleteEveryVersion({ client: s3, bucket, key }, fileId))
    .catch(() => false);
  if (gone)
    await dbWrite.$executeRaw`
      UPDATE "ServiceDealFile" SET "watermarkedKey" = NULL
      WHERE "id" = ${fileId}::int AND "watermarkedKey" = ${key}`;
  return gone;
}

/** Drops the public copies of removed previews the removal itself could not. Returns how many. */
export async function dropRemovedPreviewCopies({ limit = 50 } = {}) {
  const rows = await dbWrite.$queryRaw<{ id: number; watermarkedKey: string }[]>`
    SELECT "id", "watermarkedKey" FROM "ServiceDealFile"
    WHERE "removedAt" IS NOT NULL AND "watermarkedKey" IS NOT NULL
    -- Random, so files whose deletes keep failing cannot hold up the rest.
    ORDER BY random() LIMIT ${limit}::int`;
  let dropped = 0;
  for (const row of rows) if (await dropPreviewCopy(row.id, row.watermarkedKey)) dropped++;
  return dropped;
}

/** The upload's ETag, for the purge record; null when it cannot be read. */
async function uploadEtag(s3Key: string) {
  const head = await getS3Client()
    .send(new HeadObjectCommand({ Bucket: await getBucket(), Key: s3Key }))
    .catch(() => null);
  return head?.ETag?.replace(/"/g, '') ?? null;
}

/**
 * Deletes every stored version of the upload, a zip's archive and a published preview's copy, so a
 * versioned bucket keeps no copy. False when any object may remain.
 */
async function deleteFileObjects(
  file: FileObjects,
  /** Asked before each object delete; false stops, and the file counts as not deleted. */
  stillDeletable: () => Promise<boolean>
) {
  const bucket = await getBucket();
  const client = getS3Client();
  const imageStore = file.watermarkedKey ? await getImageUploadBackend() : null;
  // The upload last: a run stopped part-way leaves the original, and its ETag, for the next one.
  const targets = [
    ...(file.deliveryKey ? [{ client, bucket, key: file.deliveryKey }] : []),
    ...(imageStore && file.watermarkedKey
      ? [{ client: imageStore.s3, bucket: imageStore.bucket, key: file.watermarkedKey }]
      : []),
    { client, bucket, key: file.s3Key },
  ];
  for (const target of targets) {
    if (!(await stillDeletable())) return false;
    if (!(await deleteEveryVersion(target, file.id))) return false;
  }
  // A preview deleted mid-scan: its hidden copy goes with it.
  if (file.imageId) await deleteImages([file.imageId]);
  return true;
}

/**
 * An image entry refused only for a rating above its deal's level, whose image nothing has flagged
 * since: a rating mismatch, not a verdict on the content. It does not keep a removed file, and its
 * copy is deleted by the purge, with the file. `e` names the entry row.
 */
export const entryOnlyOverLevel = (e: Prisma.Sql) => Prisma.sql`(
  ${e}."scanStatus" = 'Failed'::"ServiceDealFileScanStatus"
  AND ${e}."failReason" = ${SERVICE_FINAL_OVER_LEVEL_REASON}
  AND (
    -- An image row that is gone, or cannot be read, keeps it: only one seen unflagged lets it go.
    (${e}."imageId" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "Image" oi WHERE oi."id" = ${e}."imageId"
        AND oi."ingestion" = 'Scanned'::"ImageIngestionStatus" AND oi."needsReview" IS NULL
        AND NOT oi."poi" AND NOT oi."minor" AND oi."blockedFor" IS NULL
        AND ((oi."id")::text IN (${Prisma.raw(
          CSAM_REPORT_LISTED_IMAGE_IDS_FROM_REPORTS_SQL
        )})) IS NOT TRUE
        AND ${toPrismaSql(childSafetyImageCase('oi'))} IS NOT TRUE))
    -- Or the purge already deleted its copy, so a run that stops part-way does not strand the file.
    OR (${e}."imageId" IS NULL
      AND EXISTS (SELECT 1 FROM "ServiceDealFilePurge" p WHERE p."fileId" = ${e}."fileId"))
  )
)`;

/** An image entry whose copy is still the moderators' evidence. `e` names the entry row. */
const entryKept = (e: Prisma.Sql) => Prisma.sql`(
  ${e}."scanStatus" <> 'Passed'::"ServiceDealFileScanStatus" AND NOT ${entryOnlyOverLevel(e)}
)`;

/**
 * Whether a file must be kept when it is removed, judged from the row each time: an image in it is
 * unchecked or refused for anything but its rating, its own scan copy has not passed, or a
 * processing step still runs. `f` names the file row.
 */
const mustKeep = (f: Prisma.Sql) => Prisma.sql`(
  EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
    WHERE e."fileId" = ${f}."id" AND ${entryKept(Prisma.sql`e`)})
  OR (${f}."imageId" IS NOT NULL AND ${f}."scanStatus" <> 'Passed'::"ServiceDealFileScanStatus")
  OR (${f}."processingAt" IS NOT NULL AND ${f}."scanStatus" = 'Pending'::"ServiceDealFileScanStatus")
)`;

/** A hold keeps the file's deal. A hold read that fails aborts the purge. `f` names the file row. */
const dealHeld = (f: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "ServiceDeal" d JOIN "ServiceOffering" o ON o."id" = d."offeringId"
  WHERE d."id" = ${f}."dealId" AND (${dealFilesHeld}) IS NOT FALSE
)`;

/**
 * A removed file whose scans finished clean, or that can never be judged, or that failed only for a
 * rating above its deal's level. Its scan copies are gone, except those of such over-level images,
 * which the purge deletes with the file. Deal holds are not checked here; `purgeable` adds them. A
 * file whose scan failed for any other reason, or is still to come, stays for the moderators. `f`
 * names the file row.
 */
const purgeableState = (f: Prisma.Sql) => Prisma.sql`(
  ${f}."removedAt" IS NOT NULL
  -- Not before any download link signed while it was listed has expired.
  AND ${f}."removedAt" <= now() - (${SERVICE_FILE_DOWNLOAD_EXPIRY_SECONDS}::int * interval '1 second')
  -- Never judged, and never will be: an upload never completed, one refused at completion (only
  -- failFile sets status Failed on a Final or Attachment; settleFinals then marks its scan Failed,
  -- which is not a content verdict), or a preview (whose scan skips removed files) not in a scan.
  AND (${f}."scanStatus" = 'Passed'::"ServiceDealFileScanStatus"
    OR ${f}."status" = 'Uploading'::"ServiceDealFileStatus"
    OR (${f}."status" = 'Failed'::"ServiceDealFileStatus"
      AND ${f}."kind" <> 'Preview'::"ServiceDealFileKind"
      AND ${f}."malwareScanStatus" <> 'Failed'::"ServiceDealFileScanStatus"
      AND NOT EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
        WHERE e."fileId" = ${f}."id" AND e."scanStatus" = 'Failed'::"ServiceDealFileScanStatus"
          AND NOT ${entryOnlyOverLevel(Prisma.sql`e`)}))
    -- Failed only for a rating above the deal's level: every other image passed, and the malware scan did not fail.
    OR (${f}."scanStatus" = 'Failed'::"ServiceDealFileScanStatus"
      AND ${f}."kind" <> 'Preview'::"ServiceDealFileKind"
      AND ${f}."malwareScanStatus" <> 'Failed'::"ServiceDealFileScanStatus"
      AND EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
        WHERE e."fileId" = ${f}."id" AND ${entryOnlyOverLevel(Prisma.sql`e`)})
      AND NOT EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
        WHERE e."fileId" = ${f}."id" AND e."scanStatus" <> 'Passed'::"ServiceDealFileScanStatus"
          AND NOT ${entryOnlyOverLevel(Prisma.sql`e`)}))
    OR (${f}."kind" = 'Preview'::"ServiceDealFileKind"
      AND ${f}."scanStatus" = 'Pending'::"ServiceDealFileScanStatus"))
  AND NOT ${mustKeep(f)}
  -- Scan copies of its images go first (deleteEntryScanCopies); one refused only for its rating
  -- goes in the purge, behind the same holds as the file.
  AND NOT EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
    WHERE e."fileId" = ${f}."id" AND e."imageId" IS NOT NULL
      AND NOT ${entryOnlyOverLevel(Prisma.sql`e`)})
)`;

const purgeable = (f: Prisma.Sql) => Prisma.sql`(${purgeableState(f)} AND NOT ${dealHeld(f)})`;

export async function purgeRemovedFiles({ limit = 50 } = {}) {
  // The holds are read only for a random sample, so their cost per run stays bounded however many
  // held files wait; random, so files whose deletes keep failing cannot hold up the rest.
  const candidates = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT c."id" FROM (
      SELECT f."id", f."dealId" FROM "ServiceDealFile" f
      WHERE ${purgeableState(Prisma.sql`f`)}
      ORDER BY random() LIMIT ${limit * 4}::int
    ) c
    WHERE NOT ${dealHeld(Prisma.sql`c`)}
    LIMIT ${limit}::int`;
  let purged = 0;
  for (const { id } of candidates) {
    // Re-read under the row lock, so a hold that landed since the candidates were read wins.
    const [file] = await dbWrite.$transaction(
      (tx) => tx.$queryRaw<(FileObjects & { dealId: number; size: number })[]>`
        SELECT f."id", f."s3Key", f."deliveryKey", f."watermarkedKey", f."imageId", f."dealId", f."size"
        FROM "ServiceDealFile" f
        WHERE f."id" = ${id}::int AND ${purgeable(Prisma.sql`f`)}
        FOR UPDATE OF f SKIP LOCKED`
    );
    if (!file) continue;
    // The record goes first, so no object is deleted without one, and is never removed, so no run
    // can leave another's deletes unrecorded. One whose file row still exists is a purge tried,
    // which a later run finishes. A write that fails deletes nothing; a retry fills a missing etag.
    await dbWrite.$executeRaw`
      INSERT INTO "ServiceDealFilePurge" AS p ("fileId", "dealId", "size", "etag")
      VALUES (${file.id}::int, ${file.dealId}::int, ${file.size}::int, ${await uploadEtag(
      file.s3Key
    )})
      ON CONFLICT ("fileId") DO UPDATE SET "etag" = COALESCE(p."etag", EXCLUDED."etag")`;
    // Objects before the row, outside any transaction: a delete that failed or left versions
    // keeps the row, for the next run to try again.
    // The claim's lock is gone by now, so each delete re-reads the holds first.
    const stillDeletable = async () =>
      (
        await dbWrite.$queryRaw<{ id: number }[]>`
          SELECT f."id" FROM "ServiceDealFile" f
          WHERE f."id" = ${file.id}::int AND ${purgeable(Prisma.sql`f`)}`
      ).length > 0;
    const deleted = await deleteFileObjects(file, stillDeletable);
    if (!deleted) continue;
    // A copy of an image refused only for its rating goes with its file. One that stays (kept for
    // its case) keeps the row, for the next run to judge again.
    const copies = await dbWrite.$queryRaw<{ id: number; imageId: number }[]>`
      SELECT e."id", e."imageId" FROM "ServiceDealFileEntry" e
      WHERE e."fileId" = ${file.id}::int AND e."imageId" IS NOT NULL
        AND ${entryOnlyOverLevel(Prisma.sql`e`)}`;
    if (copies.length) {
      if (!(await stillDeletable())) continue;
      if ((await deleteEntryCopies(copies)).length !== copies.length) continue;
    }
    const done = await dbWrite.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM "ServiceDealFileEntry" WHERE "fileId" = ${file.id}::int`;
      const gone = await tx.$executeRaw`DELETE FROM "ServiceDealFile" WHERE "id" = ${file.id}::int`;
      // Only the run that removed the row stamps when the purge finished.
      if (gone)
        await tx.$executeRaw`
          UPDATE "ServiceDealFilePurge" SET "purgedAt" = now() WHERE "fileId" = ${file.id}::int`;
      return gone;
    });
    if (done) purged++;
  }
  return purged;
}

/**
 * A kept upload that never completed: copies what is at the uploader's key to a key only the server
 * has, points the row at it, and only then deletes the uploader's key. A copy that still fails after
 * retries leaves the row and the object at the uploader's key, and is logged: a removed row on a
 * `service-deals/uploads/` key is one with no server copy.
 */
async function keepServerCopy(bucket: string, fileId: number, uploaderKey: string) {
  const serverKey = `${UPLOAD_KEY_ROOT}/held/${fileId}/${randomUUID()}`;
  let lastError: unknown;
  for (let attempt = 0; attempt < HELD_COPY_ATTEMPTS; attempt++) {
    try {
      // No expected size: an upload that never completed is kept as it stands, whatever its size.
      await copyObject({
        client: getS3Client(),
        bucket,
        sourceKey: uploaderKey,
        destKey: serverKey,
      });
      await dbWrite.$executeRaw`
        UPDATE "ServiceDealFile" SET "s3Key" = ${serverKey}::text
        WHERE "id" = ${fileId}::int AND "s3Key" = ${uploaderKey}::text`;
      await deleteObject(bucket, uploaderKey).catch(() => null);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  logToAxiom({
    type: 'error',
    name: 'service-deal-file-held',
    message: 'no server copy of a kept upload',
    details: { fileId, error: (lastError as Error)?.message },
  });
}

/**
 * Records a verdict on a Final or Attachment. Only a Pending file takes one, so a repeat or late
 * result cannot overturn an earlier one. Passed also needs the file unpacked and ready, never
 * refused, its malware scan passed (or skipped while the scan is off) and every image passed. A
 * Failed Final sends a delivered deal to the moderators; one not yet delivered cannot be delivered
 * while it stands (see `dealReadyToDeliver`). A Failed Attachment holds nothing: the seller is not
 * answerable for the buyer's file, which simply never reaches them. A removed file holds nothing
 * either; a Failed one is logged and kept.
 */
export async function recordFinalScanResult({
  fileId,
  verdict,
}: {
  fileId: number;
  verdict: 'Passed' | 'Failed';
}) {
  // A skipped malware scan stands in for a passed one only for a Final and only while the scan is
  // off, so turning it on stops passing the Finals it skipped until they are scanned (see
  // `settleFinals`). An Attachment always needs a scan that ran.
  const malwareScanOn = verdict === 'Passed' ? await isFinalsMalwareScanOn() : true;
  const [file] = await dbWrite.$queryRaw<
    {
      dealId: number;
      kind: ServiceDealFileKind;
      removedAt: Date | null;
      failReason: string | null;
    }[]
  >`
    UPDATE "ServiceDealFile" SET "scanStatus" = ${verdict}::"ServiceDealFileScanStatus"
    WHERE "id" = ${fileId}::int AND "kind"::text IN (${SCANNED_FILE_KINDS})
      AND "scanStatus" = 'Pending'::"ServiceDealFileScanStatus"
      AND (${verdict}::text = 'Failed' OR (
        "unpackedAt" IS NOT NULL
        AND "repackedAt" IS NOT NULL
        AND "failReason" IS NULL
        AND ("malwareScanStatus" = 'Passed'::"ServiceDealFileScanStatus"
          OR ("malwareScanStatus" = 'NotScanned'::"ServiceDealFileScanStatus" AND NOT ${malwareScanOn}
            AND "kind"::text <> 'Attachment'))
        AND NOT EXISTS (
          SELECT 1 FROM "ServiceDealFileEntry" e
          WHERE e."fileId" = "ServiceDealFile"."id"
            AND e."scanStatus" <> 'Passed'::"ServiceDealFileScanStatus")))
    RETURNING "dealId", "kind", "removedAt", "failReason"`;
  if (!file) return { recorded: false, held: false };
  if (file.removedAt) {
    // The buyer never had this file and the round no longer counts it, so its verdict says
    // something about the uploader, not the deal.
    if (verdict === 'Failed')
      logToAxiom({
        type: 'error',
        name: 'service-deal-file-removed-failed',
        message: 'a removed deal file failed its scan',
        details: { fileId, dealId: file.dealId, kind: file.kind, failReason: file.failReason },
      });
    return { recorded: true, held: false };
  }
  const held =
    verdict === 'Failed' && file.kind === 'Final'
      ? await holdServiceDealForReview(file.dealId, SERVICE_DEAL_HOLD_REASONS.finalScanFailed)
      : false;
  return { recorded: true, held };
}

/**
 * Marks the round delivered once its files are in place. The readiness test is part of the status
 * change itself, in one statement under the deal's row lock, so a concurrent upload or delete
 * cannot make the round un-ready between the test and the write.
 */
export async function deliverServiceDeal({ dealId, userId }: { dealId: number; userId: number }) {
  const moved = await transitionDeal({
    dealId,
    from: ['Accepted', 'InRevision'],
    to: 'Delivered',
    actorId: userId,
    event: 'Delivered',
    lock: true,
    where: Prisma.sql`"sellerId" = ${userId}::int AND ${dealReadyToDeliver()}`,
    set: Prisma.sql`, "deliveredAt" = now()`,
  });
  if (moved) return { id: dealId };

  const [own] = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT "id" FROM "ServiceDeal" WHERE "id" = ${dealId}::int AND "sellerId" = ${userId}::int`;
  if (!own) throw throwNotFoundError('Deal not found');
  throw throwConflictError(
    'Upload a finished preview and at least one file, wait for them to finish processing, and try again.'
  );
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

type DealForFiles = {
  id: number;
  buyerId: number;
  sellerId: number;
  status: string;
  revisionsUsed: number;
  completedAt: Date | null;
  /** The seller has delivered the round now being worked (a Delivered event for it exists). */
  currentRoundDelivered: boolean;
};

type ListedFile = {
  id: number;
  round: number;
  kind: ServiceDealFileKind;
  fileName: string | null;
  mimeType: string | null;
  size: number;
  status: ServiceDealFileStatus;
  failReason: string | null;
  scanStatus: ServiceDealFileScanStatus | null;
  previewUrl: string | null;
  /** A ready preview this domain may not show; `previewUrl` is null. */
  previewOffDomain?: boolean;
  /** A Final the viewer may have but this domain may not serve; `canDownload` is false. */
  downloadOffDomain?: boolean;
  canDownload: boolean;
  /** Moderators only: when the uploader removed a file that was kept. */
  removedAt?: Date;
};

type FileRow = {
  id: number;
  round: number;
  kind: ServiceDealFileKind;
  fileName: string;
  mimeType: string;
  size: number;
  deliverySize: number | null;
  status: ServiceDealFileStatus;
  failReason: string | null;
  scanStatus: ServiceDealFileScanStatus;
  malwareScanStatus: ServiceDealFileScanStatus;
  watermarkedKey: string | null;
  removedAt: Date | null;
  nsfwLevel: number | null;
  s3Key: string;
} & FinalLevelFacts;

/**
 * A Final's own scan verdicts let the buyer have it. Checked at the gate as well as by
 * `recordFinalScanResult`, so a Final whose malware scan failed or never finished stays locked
 * whatever its aggregate says. A scan skipped while the scan was off counts, as it did then.
 */
const finalScansClear = (row: {
  scanStatus: ServiceDealFileScanStatus;
  malwareScanStatus: ServiceDealFileScanStatus;
}) =>
  row.scanStatus === 'Passed' &&
  (row.malwareScanStatus === 'Passed' || row.malwareScanStatus === 'NotScanned');

/** An attachment reaches the seller only on a malware scan that ran: a skipped one never counts. */
const attachmentScansClear = (row: {
  scanStatus: ServiceDealFileScanStatus;
  malwareScanStatus: ServiceDealFileScanStatus;
}) => row.scanStatus === 'Passed' && row.malwareScanStatus === 'Passed';

/** The buyer's claim on a deal's final files: it is paid for, and not since reversed. */
export const buyerOwnsFinals = (deal: Pick<DealForFiles, 'status' | 'completedAt'>) =>
  deal.status === 'Completed' || (deal.status === 'Disputed' && deal.completedAt !== null);

/**
 * Only a round the seller delivered is shown to the buyer: every earlier round (a revision was
 * asked for, so it was delivered), and the current one once a Delivered event exists for it. A
 * round still being worked stays hidden whatever state the deal is in, a cancellation included.
 */
const buyerSeesRound = (deal: DealForFiles, round: number) =>
  round < deal.revisionsUsed || (round === deal.revisionsUsed && deal.currentRoundDelivered);

export async function listServiceDealFiles({
  dealId,
  userId,
  isModerator,
  canReviewCsam = false,
  servableLevels,
  moderatorFetch = false,
}: {
  dealId: number;
  userId: number;
  isModerator: boolean;
  /** See `resolveServiceDealFileDownload`. */
  canReviewCsam?: boolean;
  /** What this domain may show; a preview rated outside it is listed without its URL. */
  servableLevels: number;
  /** The moderator dispute tool: `canDownload` answers for its download, as `resolveServiceDealFileDownload` does. */
  moderatorFetch?: boolean;
}) {
  const [deal] = await dbWrite.$queryRaw<DealForFiles[]>`
    SELECT d."id", d."buyerId", d."sellerId", d."status"::text AS "status", d."revisionsUsed",
      d."completedAt",
      EXISTS (
        SELECT 1 FROM "ServiceDealEvent" e
        WHERE e."dealId" = d."id" AND e."type" = 'Delivered'::"ServiceDealEventType"
          AND e."round" = d."revisionsUsed"
      ) AS "currentRoundDelivered"
    FROM "ServiceDeal" d WHERE d."id" = ${dealId}::int`;
  const isSeller = deal?.sellerId === userId;
  const isBuyer = deal?.buyerId === userId;
  if (!deal || (!isSeller && !isBuyer && !isModerator)) throw throwNotFoundError('Deal not found');

  const rows = await dbWrite.$queryRaw<FileRow[]>`
    SELECT f."id", f."round", f."kind", f."fileName", f."mimeType", f."size", f."deliverySize",
      f."status", f."failReason", f."scanStatus", f."malwareScanStatus", f."watermarkedKey",
      f."removedAt", f."nsfwLevel", f."s3Key", ${finalLevelColumns}
    FROM "ServiceDealFile" f
    WHERE f."dealId" = ${dealId}::int
    ORDER BY f."round", f."id"`;

  const privileged = isSeller || isModerator;
  const disputeReview = isModerator && moderatorFetch;
  // A removed file is for moderators who are not a party to the deal.
  const seesRemoved = isModerator && !isSeller && !isBuyer;
  return rows.flatMap((row): ListedFile[] => {
    if (row.removedAt) {
      if (!seesRemoved) return [];
      return [
        {
          id: row.id,
          round: row.round,
          kind: row.kind,
          fileName: row.fileName,
          mimeType: row.mimeType,
          size: row.size,
          status: row.status,
          failReason: row.failReason,
          scanStatus: row.scanStatus,
          previewUrl: null,
          canDownload:
            canReviewCsam &&
            !isUploaderKey(row.s3Key) &&
            finalLevelGate(row, servableLevels, disputeReview) === 'served',
          removedAt: row.removedAt,
        },
      ];
    }
    if (row.kind === 'Attachment') {
      // The buyer's file. The seller is not told it exists until its scans pass, and then gets what
      // a buyer gets of a Final: the delivery copy's size, no failure detail.
      // A moderator who is also the seller is the seller here.
      const owner = isBuyer || (isModerator && !isSeller);
      const cleared =
        row.status === 'Ready' && attachmentScansClear(row) && !CLOSED_TO_SELLER.has(deal.status);
      if (!owner && !cleared) return [];
      return [
        {
          id: row.id,
          round: row.round,
          kind: row.kind,
          fileName: row.fileName,
          mimeType: row.mimeType,
          size: owner ? row.size : row.deliverySize ?? row.size,
          status: row.status,
          failReason: owner ? row.failReason : null,
          scanStatus: row.scanStatus,
          previewUrl: null,
          canDownload:
            row.status === 'Ready' &&
            (owner || cleared) &&
            finalLevelGate(row, servableLevels, disputeReview, isBuyer) === 'served',
        },
      ];
    }

    const buyerOnly = !privileged;
    if (buyerOnly && !buyerSeesRound(deal, row.round)) return [];
    // A buyer sees a preview only once it is scanned, marked and published: never the original.
    if (buyerOnly && row.kind === 'Preview' && row.status !== 'Ready') return [];

    const allowed =
      row.kind === 'Final' &&
      row.status === 'Ready' &&
      (privileged ||
        (buyerOwnsFinals(deal) && row.round === deal.revisionsUsed && finalScansClear(row)));
    const levelGate = allowed
      ? finalLevelGate(row, servableLevels, disputeReview, isSeller)
      : 'refused';
    const downloadable = levelGate === 'served';
    const lockedFinal = buyerOnly && row.kind === 'Final' && !allowed;
    const offDomain =
      row.kind === 'Preview' && !!row.nsfwLevel && !Flags.intersects(row.nsfwLevel, servableLevels);
    const key = offDomain ? null : row.watermarkedKey;

    return [
      {
        id: row.id,
        round: row.round,
        kind: row.kind,
        // What the buyer has not paid for does not even get a name.
        fileName: lockedFinal ? null : row.fileName,
        mimeType: lockedFinal ? null : row.mimeType,
        // A buyer is told the size of what they will download.
        size: privileged ? row.size : row.deliverySize ?? row.size,
        status: row.status,
        failReason: privileged ? row.failReason : null,
        scanStatus: row.kind === 'Final' || privileged ? row.scanStatus : null,
        previewUrl:
          row.kind === 'Preview' && row.status === 'Ready' && key
            ? getEdgeUrl(key, {
                original: true,
                name: 'preview',
                type: isVideoPreviewMime(row.mimeType) ? 'video' : undefined,
              })
            : null,
        ...(offDomain && row.status === 'Ready' ? { previewOffDomain: true } : {}),
        ...(levelGate === 'offDomain' ? { downloadOffDomain: true } : {}),
        canDownload: downloadable,
      },
    ];
  });
}

type ServiceDealFileAccess = {
  dealId: number;
  fileId: number;
  userId: number;
  role: ServiceDealAccessRole;
  kind: ServiceDealAccessKind;
};

export type ServiceDealFileDownload = {
  bucket: string;
  key: string;
  /** A scanned video: the object version its scan copy was made from. */
  versionId?: string;
  fileName: string;
  access: ServiceDealFileAccess;
  /** A removed file is signed only once its access is recorded. */
  removed: boolean;
};

/** The columns `finalLevelGate` reads, over the file row `f`. */
const finalLevelColumns = Prisma.sql`f."scannedEtag",
      (SELECT max(e."nsfwLevel") FROM "ServiceDealFileEntry" e WHERE e."fileId" = f."id") AS "contentLevel",
      ${finalCsamHeldSql(Prisma.sql`f."id"`)} AS "csamHeld",
      EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e JOIN "Image" i ON i."id" = e."imageId"
        WHERE e."fileId" = f."id" AND i."blockedFor" IS NOT NULL) AS "imageBlocked",
      -- Not entryImageGone: a rated entry whose copy was let go (imageId cleared) counts here too.
      EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
        WHERE e."fileId" = f."id" AND e."nsfwLevel" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "Image" i WHERE i."id" = e."imageId")) AS "ratedImageGone",
      ${fileImageGone(Prisma.sql`f`)} AS "imageGone",
      EXISTS (SELECT 1 FROM "ServiceDealFileEntry" e
        WHERE e."fileId" = f."id" AND e."scanStatus" = 'Failed'::"ServiceDealFileScanStatus"
          AND e."failReason" IS DISTINCT FROM ${SERVICE_FINAL_OVER_LEVEL_REASON}) AS "entryRefused"`;

type FinalLevelFacts = {
  scannedEtag: string | null;
  /** The highest rating among the file's scanned images; null for a file with none. */
  contentLevel: number | null;
  csamHeld: boolean;
  /** An image in it is blocked, for any reason. */
  imageBlocked: boolean;
  ratedImageGone: boolean;
  /** An entry still points at an image that is gone, so nothing shows the image was not held. */
  imageGone: boolean;
  /** An entry failed its scan for a reason other than its rating. */
  entryRefused: boolean;
};

/**
 * Whether a Final's rating lets this domain serve it: a video, or a file whose images were rated (an
 * image, or a zip of them), goes only where that rating may be shown. The list and the download
 * share this gate; the dispute tool passes `disputeReview` to both. 'offDomain': rated, but outside
 * this domain's levels.
 */
function finalLevelGate(
  row: { kind: ServiceDealFileKind; fileName: string } & FinalLevelFacts,
  servableLevels: number,
  disputeReview: boolean,
  /** The uploader taking back their own original, never the delivery copy. */
  ownOriginal = false
): 'served' | 'offDomain' | 'refused' {
  // A file of any kind held for CSAM or a minor goes only through the CSAM path, never this route,
  // rated or not. Its uploader still gets their own original back, unless an image in it is blocked.
  if (row.csamHeld && !(ownOriginal && !row.imageBlocked)) return 'refused';
  // Fails closed: the entry's verdict outlives its image, and a gone image may have been held. An
  // entry refused for anything but its rating also refuses its uploader's own original.
  if (row.imageGone || (ownOriginal && row.entryRefused)) return 'refused';
  if (row.kind !== 'Final') return 'served';
  const video = isFinalVideoName(row.fileName);
  if (!video && row.contentLevel === null) return 'served';
  // A video never stamped (refused, or not scanned yet) goes only to dispute review.
  if (video && !row.scannedEtag && !disputeReview) return 'refused';
  const levelInDomain = !!row.contentLevel && Flags.intersects(row.contentLevel, servableLevels);
  // Dispute review sees it whatever its rating, Blocked included (no domain's levels hold it), but
  // only while its scan image still exists to show it is not held.
  if (!levelInDomain && !(disputeReview && !row.ratedImageGone))
    // A rating no domain shows (Blocked) is refused, so no other domain is offered for it.
    return row.contentLevel && Flags.intersects(row.contentLevel, allBrowsingLevelsFlag)
      ? 'offDomain'
      : 'refused';
  return 'served';
}

/**
 * The object a user may download, or null (the route answers 404 for null, so a file id reveals
 * nothing). The seller may take back anything they uploaded; a moderator anything, for dispute
 * review; the buyer only a Final of the delivered round that has passed its scan, once they own it.
 * An Attachment reverses the roles: the buyer may take back their own, and the seller gets the
 * delivery copy only once its scans pass, and never after the deal is Declined, Expired or Cancelled.
 *
 * A buyer gets the delivery file, never the upload: for a zip that is the archive the server built,
 * and a zip without one is not downloadable by them at all. `delivered` asks a moderator for the
 * buyer's version instead of the original.
 */
export async function resolveServiceDealFileDownload({
  fileId,
  userId,
  isModerator,
  delivered = false,
  moderatorFetch = false,
  canReviewCsam = false,
  servableLevels,
}: {
  fileId: number;
  userId: number;
  isModerator: boolean;
  delivered?: boolean;
  /** The `csamReports` permission: a removed file is served only to a moderator who holds it. */
  canReviewCsam?: boolean;
  /** What the requesting domain may be sent; a video rated outside it is not served to a party. */
  servableLevels: number;
  /** The moderator dispute tool. Recorded as a ModeratorFetch under the caller's role on the deal;
   *  it never counts as the buyer's download. */
  moderatorFetch?: boolean;
}): Promise<ServiceDealFileDownload | null> {
  const [row] = await dbWrite.$queryRaw<
    ({
      dealId: number;
      s3Key: string;
      deliveryKey: string | null;
      fileName: string;
      kind: ServiceDealFileKind;
      round: number;
      scanStatus: ServiceDealFileScanStatus;
      malwareScanStatus: ServiceDealFileScanStatus;
      status: ServiceDealFileStatus;
      buyerId: number;
      sellerId: number;
      dealStatus: string;
      revisionsUsed: number;
      completedAt: Date | null;
      removedAt: Date | null;
      scannedVersionId: string | null;
    } & FinalLevelFacts)[]
  >`
    SELECT f."dealId", f."s3Key", f."deliveryKey", f."fileName", f."kind", f."round", f."scanStatus",
      f."malwareScanStatus", f."status", f."removedAt", f."scannedVersionId",
      ${finalLevelColumns},
      d."buyerId", d."sellerId", d."status"::text AS "dealStatus", d."revisionsUsed", d."completedAt"
    FROM "ServiceDealFile" f JOIN "ServiceDeal" d ON d."id" = f."dealId"
    WHERE f."id" = ${fileId}::int`;
  if (!row) return null;

  const isAttachment = row.kind === 'Attachment';
  const ready = row.status === 'Ready';
  const party = row.sellerId === userId || row.buyerId === userId;
  const allowed = row.removedAt
    ? canReviewCsam && isModerator && !party
    : isAttachment
    ? (isModerator && row.sellerId !== userId) ||
      (row.buyerId === userId && ready) ||
      (row.sellerId === userId &&
        ready &&
        attachmentScansClear(row) &&
        !CLOSED_TO_SELLER.has(row.dealStatus))
    : row.sellerId === userId
    ? // A refused or rejected upload is not served back, a seller who moderates included.
      row.status !== 'Failed'
    : isModerator ||
      (row.buyerId === userId &&
        row.kind === 'Final' &&
        ready &&
        row.round === row.revisionsUsed &&
        finalScansClear(row) &&
        buyerOwnsFinals({ status: row.dealStatus, completedAt: row.completedAt }));
  if (!allowed) return null;
  // A file never completed, or refused at completion, can still sit at the key its uploader holds
  // an upload URL for. Only the uploader is served those bytes (see `keepServerCopy`).
  const uploaderId = isAttachment ? row.buyerId : row.sellerId;
  if (isUploaderKey(row.s3Key) && userId !== uploaderId) return null;

  // The party receiving the file gets the copy the server built, never the upload.
  const receives = isAttachment
    ? row.sellerId === userId && row.buyerId !== userId
    : row.buyerId === userId && row.sellerId !== userId;
  const wantsDelivered = receives || (isModerator && delivered);
  let key = row.s3Key;
  if (wantsDelivered) {
    if (row.deliveryKey) key = row.deliveryKey;
    // An archive is only ever handed out in the form the server built.
    else if (fileExtension(row.fileName) === 'zip') return null;
  }
  const role: ServiceDealAccessRole =
    row.sellerId === userId ? 'Seller' : row.buyerId === userId ? 'Buyer' : 'Moderator';
  const bucket = await getBucket();
  const ownOriginal = userId === uploaderId && key === row.s3Key;
  if (
    finalLevelGate(row, servableLevels, isModerator && !!moderatorFetch, ownOriginal) !== 'served'
  )
    return null;
  // A video is served only as the version its scan copy was made from.
  if (row.kind === 'Final' && row.scannedEtag && isFinalVideoName(row.fileName))
    if (!(await stillScannedVersion(bucket, key, row))) return null;
  return {
    bucket,
    key,
    versionId: row.scannedVersionId ?? undefined,
    removed: !!row.removedAt,
    fileName: row.fileName,
    access: {
      dealId: row.dealId,
      fileId,
      userId,
      role,
      kind: moderatorFetch ? 'ModeratorFetch' : 'Download',
    },
  };
}

/** Not awaited, so recording never slows or fails a download; it still awaits delivery so a lost
 *  row is logged. A removed file is the exception: it is not signed unless the access was recorded. */
export async function getServiceDealFileDownloadUrl(
  target: ServiceDealFileDownload,
  tracker: Pick<Tracker, 'serviceDealFileAccess'>
) {
  if (target.removed) {
    const sent = await Promise.resolve()
      .then(() => tracker.serviceDealFileAccess(target.access, { awaitDelivery: true }))
      .catch((error: unknown) => {
        logAccessFailure(target.access)(error);
        return null;
      });
    if (sent === false) logAccessFailure(target.access)(new Error('Tracker not configured'));
    if (!sent) throw throwServiceUnavailableError('This file cannot be downloaded right now.');
    return signDownload(target);
  }
  const url = await signDownload(target);
  try {
    tracker
      .serviceDealFileAccess(target.access, { awaitDelivery: true })
      .then((sent) => {
        // False is a tracker that is switched off: nothing was written.
        if (!sent) logAccessFailure(target.access)(new Error('Tracker not configured'));
      })
      .catch(logAccessFailure(target.access));
  } catch (error) {
    logAccessFailure(target.access)(error);
  }
  return url;
}

const signDownload = async (target: ServiceDealFileDownload) =>
  (
    await getGetUrlByKey(target.key, {
      bucket: target.bucket,
      fileName: target.fileName,
      expiresIn: SERVICE_FILE_DOWNLOAD_EXPIRY_SECONDS,
      versionId: target.versionId,
    })
  ).url;

/** Whether the held object (that version, when one was recorded) still has the scanned ETag. */
async function stillScannedVersion(
  bucket: string,
  key: string,
  row: { scannedEtag: string | null; scannedVersionId: string | null }
) {
  // A version that is gone is a mismatch; any other failure is not an answer, so it throws.
  const head = await getS3Client()
    .send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(row.scannedVersionId ? { VersionId: row.scannedVersionId } : {}),
      })
    )
    .catch((error: { name?: string; $metadata?: { httpStatusCode?: number } }) => {
      if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') return null;
      throw error;
    });
  return (
    !!head &&
    head.ETag === row.scannedEtag &&
    (!row.scannedVersionId || head.VersionId === row.scannedVersionId)
  );
}

const logAccessFailure = (access: ServiceDealFileAccess) => (error: unknown) =>
  logToAxiom({
    name: 'creator-service-file-access',
    type: 'error',
    message: 'Could not record a deal file access',
    ...access,
    error: error instanceof Error ? error.message : String(error),
  });

// ---------------------------------------------------------------------------------------------
// Preview pipeline (the job)
// ---------------------------------------------------------------------------------------------
//
// A preview is scanned BEFORE it is marked:
//   1. a hidden, downscaled, unwatermarked copy goes to the image store and through the normal
//      image scan (`startPreviewScans`);
//   2. the verdict lands on the file (`settlePreviewScans`): clean passes it, anything else fails
//      it for good;
//   3. only a passed preview is marked and published (`publishPreviews`), then Ready;
//   4. the hidden copy and its Image row are deleted once the preview passed (`deleteScanCopies`);
//      a rejected preview's copy is kept for moderation.
// Each step is claimed per file and idempotent, so a pod that rolls mid-way leaves the file where
// the next run picks it up, with no second ingest and no copy left behind.

const VIDEO_MIMES = Prisma.join([...SERVICE_PREVIEW_VIDEO_MIME_TYPES]);

type ClaimedPreview = {
  id: number;
  s3Key: string;
  scanKey: string | null;
  mimeType: string;
  sellerId: number;
};

/** Takes the previews matching `where` that no run holds, oldest first. */
function claimPreviews(where: Prisma.Sql, limit: number) {
  return dbWrite.$queryRaw<ClaimedPreview[]>`
    UPDATE "ServiceDealFile" f SET "processingAt" = now()
    FROM "ServiceDeal" d
    WHERE d."id" = f."dealId" AND f."id" IN (
      SELECT p."id" FROM "ServiceDealFile" p
      WHERE p."kind" = 'Preview'::"ServiceDealFileKind"
        AND p."status" = 'Processing'::"ServiceDealFileStatus"
        AND ${where} AND ${liveFile(Prisma.sql`p`)}
        AND (p."processingAt" IS NULL
          OR p."processingAt" < now() - (${SERVICE_PREVIEW_PROCESSING_STALE_MS}::int * interval '1 millisecond'))
      ORDER BY p."id" LIMIT ${limit}::int FOR UPDATE SKIP LOCKED)
    RETURNING f."id", f."s3Key", f."scanKey", f."mimeType", d."sellerId"`;
}

export async function readObject(bucket: string, key: string, s3 = getS3Client()) {
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!response.Body) throw new Error('Empty object body');
  return Buffer.from(await response.Body.transformToByteArray());
}

const logPreview = (message: string, fields: Record<string, unknown>, type = 'info') =>
  logToAxiom({ name: 'creator-service-preview', type, message, ...fields });

/** A seller-fixable problem fails the file with its reason; anything else is retried when stale. */
async function failOrRetry(preview: ClaimedPreview, error: unknown) {
  if (error instanceof PreviewRejectedError) return failFile(preview.id, error.message);
  logPreview(
    'preview step failed; it will be retried',
    { fileId: preview.id, error: (error as Error)?.message },
    'error'
  );
}

/**
 * The Image a crash left for a copy whose key was recorded, so the copy is never ingested twice. A
 * copy is never posted, so a posted row with that url is not it.
 */
export async function findScanCopyImageId(scanKey: string) {
  const [existing] = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT "id" FROM "Image" WHERE "url" = ${scanKey}::text AND "postId" IS NULL
    ORDER BY "id" LIMIT 1`;
  return existing?.id;
}

/**
 * A bare Image row, scanned like any upload: no post, no feed, ingestion NOT skipped. The caller
 * records its id on the file so the copy can be found and deleted.
 */
export async function createScanImage(
  url: string,
  copy: {
    mimeType: string;
    width: number;
    height: number | null;
    data: Buffer;
    type?: 'image' | 'video';
  },
  userId: number
) {
  const { createImage } = await import('~/server/services/image.service');
  return createImage({
    url,
    type: copy.type ?? 'image',
    mimeType: copy.mimeType,
    width: copy.width,
    height: copy.height,
    metadata: { size: copy.data.byteLength },
    userId,
  });
}

/** Step 1: the hidden scan copy, for previews that have none yet. */
export async function startPreviewScans({ limit = 5 } = {}) {
  const unscanned = Prisma.sql`p."scanStatus" = 'Pending'::"ServiceDealFileScanStatus" AND p."imageId" IS NULL`;
  // One video per run: each holds the run for a transcode wait, inside the claim's stale window.
  const claimed = [
    ...(await claimPreviews(
      Prisma.sql`${unscanned} AND p."mimeType" NOT IN (${VIDEO_MIMES})`,
      limit
    )),
    ...(await claimPreviews(Prisma.sql`${unscanned} AND p."mimeType" IN (${VIDEO_MIMES})`, 1)),
  ];
  let started = 0;
  for (const preview of claimed) {
    const began = Date.now();
    try {
      let frames = 0;
      // A crash left the object, and maybe the Image row.
      let imageId = preview.scanKey ? await findScanCopyImageId(preview.scanKey) : undefined;
      if (!imageId) {
        const original = await readObject(await getBucket(), preview.s3Key);
        // Scanned already marked: the transcode is the only place a video gets its mark, and publish reuses this clip.
        const copy = isVideoPreviewMime(preview.mimeType)
          ? {
              ...(await buildWatermarkedVideoPreview(original, preview.mimeType, preview.sellerId)),
              height: null,
              frames: 0,
              type: 'video' as const,
            }
          : await buildScanCopy(original);
        frames = copy.frames;
        let scanKey = preview.scanKey;
        if (!scanKey) {
          ({ key: scanKey } = await uploadImageBufferToStore(copy.data, {
            contentType: copy.mimeType,
          }));
          // Recorded before the Image row exists, so a retry after a crash reuses this object.
          await dbWrite.$executeRaw`
            UPDATE "ServiceDealFile" SET "scanKey" = ${scanKey}::text WHERE "id" = ${preview.id}::int`;
        }
        imageId = (await createScanImage(scanKey, copy, preview.sellerId)).id;
      }
      // By id alone: a preview removed while its copy was made is kept, and keeps the copy too.
      await dbWrite.$executeRaw`
        UPDATE "ServiceDealFile" SET "imageId" = ${imageId}::int, "processingAt" = NULL
        WHERE "id" = ${preview.id}::int`;
      started++;
      logPreview('scan copy submitted', { fileId: preview.id, frames, ms: Date.now() - began });
    } catch (error) {
      await failOrRetry(preview, error);
    }
  }
  return started;
}

/**
 * Step 2: the scan's verdict. Clean passes the preview (to be marked next); a block, or any flag
 * that sends an image to review, fails it. A scan that could not run fails the file without
 * calling its content bad, and one that never settles is given up on.
 */
export async function settlePreviewScans() {
  const waiting = Prisma.sql`f."kind" = 'Preview'::"ServiceDealFileKind"
    AND f."status" = 'Processing'::"ServiceDealFileStatus"
    AND f."scanStatus" = 'Pending'::"ServiceDealFileScanStatus"`;
  // A preview may go as high as the deal's own level, read now, as its finals may.
  const passed = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" f
    SET "scanStatus" = 'Passed'::"ServiceDealFileScanStatus", "processingAt" = NULL,
      "nsfwLevel" = i."nsfwLevel"
    FROM "Image" i, "ServiceDeal" d
    WHERE i."id" = f."imageId" AND d."id" = f."dealId" AND ${waiting}
      AND i."ingestion" = 'Scanned'::"ImageIngestionStatus"
      AND i."needsReview" IS NULL AND NOT i."poi" AND NOT i."minor"
      AND i."nsfwLevel" BETWEEN 1 AND d."maxNsfwLevel"`;
  const refused = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" f
    SET "status" = 'Failed'::"ServiceDealFileStatus", "scanStatus" = 'Failed'::"ServiceDealFileScanStatus",
      "failReason" = 'This preview was rejected when it was checked.'
    FROM "Image" i
    WHERE i."id" = f."imageId" AND ${waiting}
      AND (i."ingestion" = 'Blocked'::"ImageIngestionStatus"
        OR (i."ingestion" = 'Scanned'::"ImageIngestionStatus"
          -- Blocked rates above every level a deal can have.
          AND (i."needsReview" IS NOT NULL OR i."poi" OR i."minor" OR i."nsfwLevel" > ${NsfwLevel.XXX}::int)))`;
  // Only the rating is above the deal's level: the seller is told that, and nothing else. Not a
  // verdict on the content, so the scan Passed: its copy is not kept as evidence and the file purges
  // once removed.
  const overLevel = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" f
    SET "status" = 'Failed'::"ServiceDealFileStatus", "scanStatus" = 'Passed'::"ServiceDealFileScanStatus",
      "failReason" = ${SERVICE_PREVIEW_OVER_LEVEL_REASON}
    FROM "Image" i, "ServiceDeal" d
    WHERE i."id" = f."imageId" AND d."id" = f."dealId" AND ${waiting}
      AND i."ingestion" = 'Scanned'::"ImageIngestionStatus"
      AND i."needsReview" IS NULL AND NOT i."poi" AND NOT i."minor"
      AND i."nsfwLevel" > d."maxNsfwLevel" AND i."nsfwLevel" <= ${NsfwLevel.XXX}::int`;
  const rejected = refused + overLevel;
  const unchecked = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" f
    SET "status" = 'Failed'::"ServiceDealFileStatus",
      "failReason" = 'This preview could not be checked. Upload it again.'
    FROM "Image" i
    WHERE i."id" = f."imageId" AND ${waiting}
      AND i."ingestion" = 'NotFound'::"ImageIngestionStatus"`;
  const timedOut = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile"
    SET "status" = 'Failed'::"ServiceDealFileStatus",
      "failReason" = 'This preview could not be prepared. Upload it again.'
    WHERE "kind" = 'Preview'::"ServiceDealFileKind" AND "status" = 'Processing'::"ServiceDealFileStatus"
      AND "uploadedAt" < now() - (${SERVICE_PREVIEW_GIVE_UP_MS}::int * interval '1 millisecond')`;
  // Each retry of an unfinished transcode is a new paid one, so a video gets far less time.
  const videoTimedOut = await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile"
    SET "status" = 'Failed'::"ServiceDealFileStatus",
      "failReason" = 'This video could not be prepared. Upload a shorter or smaller one.'
    WHERE "kind" = 'Preview'::"ServiceDealFileKind" AND "status" = 'Processing'::"ServiceDealFileStatus"
      AND "imageId" IS NULL AND "mimeType" IN (${VIDEO_MIMES})
      AND "uploadedAt" < now() - (${SERVICE_PREVIEW_VIDEO_GIVE_UP_MS}::int * interval '1 millisecond')`;
  return { passed, rejected, unchecked, timedOut: timedOut + videoTimedOut };
}

/** Step 3: mark and publish the previews that passed. Ready only when the mark is on. */
export async function publishPreviews({ limit = 5 } = {}) {
  const claimed = await claimPreviews(
    Prisma.sql`p."scanStatus" = 'Passed'::"ServiceDealFileScanStatus" AND p."watermarkedKey" IS NULL`,
    limit
  );
  let published = 0;
  for (const preview of claimed) {
    const began = Date.now();
    try {
      let result: { data: Buffer; mimeType: string; frames: number };
      if (isVideoPreviewMime(preview.mimeType)) {
        // Published from the scanned clip only, copied because step 4 deletes the scan copy.
        if (!preview.scanKey) throw new Error('Video preview has no scanned clip to publish');
        const { s3, bucket } = await getImageUploadBackend();
        const data = await readObject(bucket, preview.scanKey, s3);
        result = { data, mimeType: 'video/mp4', frames: 0 };
      } else {
        result = await buildWatermarkedPreview(await readObject(await getBucket(), preview.s3Key));
      }
      const { key } = await uploadImageBufferToStore(result.data, { contentType: result.mimeType });
      await dbWrite.$executeRaw`
        UPDATE "ServiceDealFile"
        SET "watermarkedKey" = ${key}::text, "status" = 'Ready'::"ServiceDealFileStatus"
        WHERE "id" = ${preview.id}::int AND "status" = 'Processing'::"ServiceDealFileStatus"
          AND "scanStatus" = 'Passed'::"ServiceDealFileScanStatus"`;
      published++;
      logPreview('preview published', {
        fileId: preview.id,
        frames: result.frames,
        outputBytes: result.data.byteLength,
        ms: Date.now() - began,
      });
    } catch (error) {
      await failOrRetry(preview, error);
    }
  }
  return published;
}

/**
 * Step 4: a scan copy has done its job once its file passed, or failed for a reason that is not a
 * verdict on the content. Deleting the Image row removes the object too; a delete that fails stays
 * pointed at and is retried. The copy of a REJECTED preview is kept: its Image row is what the
 * moderation tooling reads, and deleting it would take the evidence with it.
 */
export async function deleteScanCopies({ limit = 50 } = {}) {
  const service = await import('~/server/services/image.service');
  let deleted = 0;
  // A copy kept for its case stays selected, so the run pages past it rather than stopping there.
  for (let afterId = 0; deleted < limit; ) {
    const rows = await dbWrite.$queryRaw<{ id: number; imageId: number }[]>`
      SELECT "id", "imageId" FROM "ServiceDealFile"
      WHERE "imageId" IS NOT NULL AND "id" > ${afterId}::int
        -- A copy gone some other way keeps its pointer, refused, but is not walked again.
        AND EXISTS (SELECT 1 FROM "Image" i WHERE i."id" = "imageId")
        AND (("scanStatus" = 'Passed'::"ServiceDealFileScanStatus"
            -- A video publishes by copying its scan copy, so the copy waits for that.
            AND ("mimeType" NOT IN (${VIDEO_MIMES}) OR "watermarkedKey" IS NOT NULL
              OR "status" = 'Failed'::"ServiceDealFileStatus"))
          OR ("scanStatus" = 'Pending'::"ServiceDealFileScanStatus"
            AND "status" = 'Failed'::"ServiceDealFileStatus"))
      ORDER BY "id" LIMIT ${limit - deleted}::int`;
    if (!rows.length) break;
    afterId = rows[rows.length - 1].id;
    for (const row of rows) {
      try {
        // Let go in the delete's own transaction. A copy its case kept, or one gone some other
        // way, keeps its pointer and key, so it stays refused everywhere.
        const gone = await service.deleteImages([row.imageId], {
          updatePosts: false,
          actor: { system: 'creator-service-deal-file' },
          onDeleted: (db, rows) =>
            sql`UPDATE "ServiceDealFile" SET "imageId" = NULL, "scanKey" = NULL
              WHERE "id" = ${row.id}::int AND "imageId" = ANY(${rows.map(({ id }) => id)}::int[])`
              .execute(db)
              .then(() => undefined),
        });
        if (gone.some((image) => image.id === row.imageId)) deleted++;
      } catch (error) {
        logPreview(
          'scan copy delete failed; it will be retried',
          { fileId: row.id, imageId: row.imageId, error: (error as Error)?.message },
          'error'
        );
      }
    }
  }
  return deleted;
}
