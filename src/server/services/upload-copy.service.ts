import { DeleteObjectCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  buildFliptContext as buildSharedFliptContext,
  type FliptTargetUser,
} from '@civitai/flipt/context';
import { sql, type Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import client, { type Counter, type Histogram } from 'prom-client';
import type { DB } from '@civitai/db-schema/kysely';
import { dbRead } from '~/server/db/client';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { recordMintedUploadKey } from '~/server/services/image-upload-action.service';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import type { Tracker } from '~/server/clickhouse/client';
import { throwBadRequestError, throwServiceUnavailableError } from '~/server/utils/errorHandling';
import { copyObject } from '~/utils/s3-copy';
import {
  getImageUploadBackend,
  getImageUploadProbeBackend,
  isNotFoundError,
  type ImageUploadBackend,
} from '~/utils/s3-utils';

/**
 * Families of save paths that store a client upload key on a row, each ramped by its own flag so a
 * failure in one family can be stopped without the others. A caller names its slice.
 */
export type UploadCopySlice = 'a';

function sliceFlag(slice: UploadCopySlice): FLIPT_FEATURE_FLAGS {
  return { a: FLIPT_FEATURE_FLAGS.UPLOAD_COPY_SLICE_A }[slice];
}

/** The probe's bounds (`CREATED_IMAGE_MEDIA_PROBE_DEADLINE_MS`): a HEAD on the save path. */
export const UPLOAD_HEAD_DEADLINE_MS = 3000;
export const uploadCopyDeadlineMs = (size: number) => 15_000 + Math.ceil(size / 1024 ** 3) * 15_000;

const STORAGE_BUSY = 'Storage is busy. Please try again.';

/** What a save path passes to `createImage` to have its client upload copied. */
export type CopyUploadOption = {
  slice: UploadCopySlice;
  flagUser?: FliptTargetUser;
  tracker?: Tracker;
};

/** The server-owned copy a row stores in place of the client's upload key. */
export type CopiedUpload = {
  /** The new `Image.url`. */
  url: string;
  /** The client's key, for `Image.sourceKey`. */
  sourceKey: string;
  slice: UploadCopySlice;
  /** The source's ETag at copy time, for the sweep's change check. `null` on a reused copy. */
  sourceEtag: string | null;
  /** An earlier row of this uploader already holds a copy of this key, and its url is reused. */
  reused: boolean;
  /** The copy's ETag; `null` on a reused copy. */
  etag: string | null;
  /** The copy's own sweep entry, queued before the copy; the row's transaction drops it. */
  orphanEntityId: number | null;
};

type Sender = Pick<S3Client, 'send'>;

export type UploadCopyDeps = {
  db: Kysely<DB>;
  getStore: () => Promise<{
    s3: Sender;
    probe: Sender;
    bucket: string;
    backend: ImageUploadBackend;
  }>;
  readFlag: (
    flag: string,
    entityId: string,
    context: Record<string, string>
  ) => Promise<boolean | null>;
  /** The uploader's targeting properties, for a flag evaluated for someone other than the session user. */
  findFlagUser: (userId: number) => Promise<FliptTargetUser>;
  /** Registers the copy where a client upload is registered. Never throws. */
  register: (
    key: string,
    backend: ImageUploadBackend,
    size: number,
    userId: number,
    tracker?: Tracker
  ) => Promise<void>;
};

const defaultDeps: UploadCopyDeps = {
  // primary: the copy-once lookup must see a row committed by the previous save.
  // A getter, so importing this module never reads the client.
  get db() {
    return kyselyWrite;
  },
  getStore: async () => {
    const [{ s3, bucket, backend }, { s3: probe }] = await Promise.all([
      getImageUploadBackend(),
      getImageUploadProbeBackend(),
    ]);
    return { s3, probe, bucket, backend };
  },
  readFlag: (flag, entityId, context) => readFliptBoolean(flag, entityId, context),
  findFlagUser: async (userId) => {
    const user = await dbRead.user.findUnique({
      where: { id: userId },
      select: { isModerator: true },
    });
    return { id: userId, isModerator: !!user?.isModerator };
  },
  register: async (key, backend, size, userId, tracker) => {
    void registerMediaLocation(key, backend, size);
    await recordMintedUploadKey(key, userId, tracker);
  },
};

function metrics() {
  const reg = client.register;
  const total =
    (reg.getSingleMetric('image_upload_copy_total') as Counter<string> | undefined) ??
    new client.Counter({
      name: 'image_upload_copy_total',
      help: 'Client uploads copied to a server key at row creation, by slice and result',
      labelNames: ['slice', 'result'],
      registers: [reg],
    });
  const duration =
    (reg.getSingleMetric('image_upload_copy_seconds') as Histogram<string> | undefined) ??
    new client.Histogram({
      name: 'image_upload_copy_seconds',
      help: 'Time a save spent copying its upload',
      labelNames: ['slice'],
      buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 40],
      registers: [reg],
    });
  return { total, duration };
}

type CopyResult = 'ok' | 'reused' | 'copy_failed' | 'verify_failed' | 'flag_off' | 'flag_error';

export async function withDeadline<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`deadline ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Not `headObject`: this needs the ETag and content type, and a wall-clock deadline (its signal
// bounds each attempt only).
export async function headWithin(store: Sender, bucket: string, key: string) {
  try {
    const head = await withDeadline(UPLOAD_HEAD_DEADLINE_MS, (abortSignal) =>
      store.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal })
    );
    return {
      status: 'present' as const,
      size: typeof head?.ContentLength === 'number' ? head.ContentLength : null,
      etag: head?.ETag ?? null,
      contentType: head?.ContentType ?? null,
    };
  } catch (e) {
    return isNotFoundError(e) ? { status: 'absent' as const } : { status: 'unknown' as const };
  }
}

/**
 * Copies a client upload `key` to a new server key before the row that stores it is written, so
 * nothing the row scans, serves or clears reads the client's key. Returns `null` when the slice's
 * flag is off or unreadable for this uploader: the row then stores `key`, as before.
 *
 * Throws when the copy cannot be made and verified; the caller must not fall back to `key`.
 * Call it before any transaction: it does storage IO.
 *
 * `flagUser` is the uploader's session user when the session is the uploader; otherwise the
 * uploader is looked up by `userId`, so the flag always follows the uploader.
 */
export async function copyClientUpload(
  {
    key,
    slice,
    userId,
    flagUser,
    tracker,
    expectEtag,
  }: CopyUploadOption & {
    key: string;
    userId: number;
    /**
     * The ETag of the version the caller measured. Only that version is copied, and an earlier
     * copy is not reused, since it may be of another version.
     */
    expectEtag?: string | null;
  },
  deps: UploadCopyDeps = defaultDeps
): Promise<CopiedUpload | null> {
  const { total, duration } = metrics();
  const count = (result: CopyResult) => total.inc({ slice, result });

  const target = flagUser ?? (await deps.findFlagUser(userId));
  const on = await deps.readFlag(sliceFlag(slice), String(userId), buildSharedFliptContext(target));
  if (on === null) {
    count('flag_error');
    logToAxiom({
      type: 'error',
      name: 'image-upload-copy',
      message: 'copy flag unreadable; the row keeps the upload key',
      userId,
      payload: { slice },
    });
    return null;
  }
  if (!on) {
    count('flag_off');
    return null;
  }

  // A takedown or block is recorded against the copy's url and the source key, not a new copy's url.
  if (await sourceKeyRestricted(deps.db, key)) {
    count('verify_failed');
    throw throwBadRequestError(UPLOAD_UNAVAILABLE);
  }

  // One copy per (uploader, key): a key saved again reuses the copy an earlier row holds.
  const earlier = await deps.db
    .selectFrom('Image')
    .select('url')
    .where('userId', '=', userId)
    .where('sourceKey', '=', key)
    .where('url', '!=', key)
    .limit(1)
    .executeTakeFirst();
  if (earlier && !expectEtag) {
    count('reused');
    return {
      url: earlier.url,
      sourceKey: key,
      slice,
      sourceEtag: null,
      reused: true,
      etag: null,
      orphanEntityId: null,
    };
  }

  const stop = duration.startTimer({ slice });
  const store = await deps.getStore();
  const source = await headWithin(store.probe, store.bucket, key);
  if (source.status === 'unknown') {
    stop();
    count('copy_failed');
    throw throwServiceUnavailableError(STORAGE_BUSY);
  }
  if (source.status === 'absent' || !source.size) {
    stop();
    count('verify_failed');
    throw throwBadRequestError('The upload could not be found. Please upload it again.');
  }
  if (expectEtag && source.etag !== expectEtag) {
    stop();
    count('verify_failed');
    throw throwBadRequestError(
      'The upload changed while it was being saved. Please upload it again.'
    );
  }
  const size = source.size;

  const destKey = randomUUID();
  // Queued before the copy, so a save that fails anywhere after this (a crash included) leaves the
  // copy to the sweep, which deletes it unless a row's url holds it.
  const orphanEntityId = await queueOrphanCopy(deps.db, destKey);
  const fail = async (result: CopyResult, error: unknown) => {
    stop();
    count(result);
    logToAxiom({
      type: 'error',
      name: 'image-upload-copy',
      message: result,
      userId,
      error: (error as Error)?.message,
      payload: { slice, size },
    });
    // Best effort; the queued entry covers a failed delete or a part that lands after the abort.
    await store.s3
      .send(new DeleteObjectCommand({ Bucket: store.bucket, Key: destKey }))
      .catch(() => null);
    throw throwServiceUnavailableError(STORAGE_BUSY);
  };

  try {
    await withDeadline(uploadCopyDeadlineMs(size), (abortSignal) =>
      copyObject({
        client: store.s3,
        bucket: store.bucket,
        sourceKey: key,
        destKey,
        size,
        abortSignal,
        ifMatch: source.etag ?? undefined,
      })
    );
  } catch (error) {
    return fail('copy_failed', error);
  }
  const copy = await headWithin(store.probe, store.bucket, destKey);
  if (copy.status !== 'present' || copy.size !== size)
    return fail('verify_failed', new Error(`copy is ${JSON.stringify(copy)}, expected ${size}`));

  await deps.register(destKey, store.backend, size, userId, tracker);
  stop();
  count('ok');
  return {
    url: destKey,
    sourceKey: key,
    slice,
    sourceEtag: source.etag,
    reused: false,
    etag: copy.etag,
    orphanEntityId,
  };
}

/** Queues a copy for the sweep under its own negative id, since no row holds it yet. */
export const UPLOAD_UNAVAILABLE = "This upload can't be saved. Please upload a different file.";

/**
 * Whether a moderation decision still covers `key`: a hold on it, a Blocked row stored at it or
 * copied from it, or a moderator's delete of it or of a row copied from it (queued or already
 * applied). A row saved without a copy stores `key` as its url, so both columns are checked.
 */
async function sourceKeyRestricted(db: Kysely<DB>, key: string) {
  const { rows } = await sql<{ restricted: boolean }>`
    SELECT (
      EXISTS (SELECT 1 FROM "UploadSourceBlockHold" WHERE key = ${key})
      OR EXISTS (SELECT 1 FROM "UploadSourceHeld" WHERE key = ${key})
      OR EXISTS (SELECT 1 FROM "Image" WHERE "sourceKey" = ${key} AND ingestion = 'Blocked')
      OR EXISTS (SELECT 1 FROM "Image" WHERE url = ${key} AND ingestion = 'Blocked')
      OR EXISTS (SELECT 1 FROM "ImageCdnModeratorDelete" WHERE url = ${key})
      OR EXISTS (
        SELECT 1 FROM "JobQueue"
        WHERE type = 'CdnAccessSync' AND "entityType" = 'Image'
          AND (data->>'sourceKey' = ${key} OR data->>'url' = ${key})
          AND (data->>'moderatorDelete')::boolean
      )
    ) AS restricted
  `.execute(db);
  return !!rows[0]?.restricted;
}

async function queueOrphanCopy(db: Kysely<DB>, key: string) {
  const { rows } = await sql<{ entityId: number }>`
    INSERT INTO "JobQueue" ("type", "entityType", "entityId", "data")
    VALUES ('UploadSourceDelete', 'Image', -nextval('upload_source_orphan_seq'),
            ${JSON.stringify({ key, orphan: true })}::jsonb)
    RETURNING "entityId"
  `.execute(db);
  return rows[0].entityId;
}

/** The sweep entries a row's transaction writes and drops for its copy. */
export function uploadCopyQueueWrites(imageId: number, uploaderId: number, copied: CopiedUpload) {
  return {
    add: uploadSourceDeleteRow(imageId, uploaderId, copied),
    drop:
      copied.orphanEntityId === null
        ? null
        : {
            type: 'UploadSourceDelete' as const,
            entityType: 'Image' as const,
            entityId: copied.orphanEntityId,
          },
  };
}

/**
 * The sweep row for a copied upload, written with the row (`entityId` = the new row's id). Nothing
 * to queue for a reused copy: the first row's sweep row already covers the key.
 */
function uploadSourceDeleteRow(imageId: number, uploaderId: number, copied: CopiedUpload) {
  if (copied.reused) return null;
  return {
    type: 'UploadSourceDelete' as const,
    entityType: 'Image' as const,
    entityId: imageId,
    data: {
      key: copied.sourceKey,
      slice: copied.slice,
      uploaderId,
      sourceEtag: copied.sourceEtag,
    },
  };
}
