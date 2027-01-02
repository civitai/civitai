import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import { createOrchestratorClient } from '~/server/services/orchestrator/client';
import { getSystemOrchestratorToken } from '~/server/services/orchestrator/system-token';
import { Upload } from '@aws-sdk/lib-storage';
import {
  parseBlobVerdictHeaders,
  type BlobVerdictHeaders,
} from '~/shared/orchestrator/blob-verdict-headers';
import { datasetRating, type RatedEntry } from '~/server/services/training-data-rating';
import type { Prisma } from '@prisma/client';
import type { Workflow } from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import archiver from 'archiver';
import { PassThrough, pipeline, Readable } from 'stream';
import type { ReadableStream as NodeReadableStream } from 'stream/web';
import { UploadType } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { deleteFilesForModelVersionCache } from '~/server/services/model-file.service';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import {
  createBoundedArchive,
  deriveUploadPartGeometry,
  ESTIMATED_BYTES_PER_ARCHIVED_IMAGE,
  MEDIA_ARCHIVE_COMPRESSION_LEVEL,
} from '~/server/utils/archive-helpers';
import { isTrainingModerationApproved } from '~/server/services/orchestrator/training/publish-from-workflow';
import {
  isStudioDatasetPlaceholder,
  studioDatasetVisibility,
  trainingDataShareRestricted,
} from '~/server/services/training-data-restricted.service';
import {
  resolveTrainingDataSource,
  submitTrainingDataScanSafe,
} from '~/server/services/training-data-scan.service';
import { ModelFileVisibility, ScanResultCode } from '~/shared/utils/prisma/enums';
import { bytesToKB } from '~/utils/number-helpers';
import {
  getGetUrlByKey,
  getModelUploadBackend,
  getUploadBucket,
  getUploadS3Client,
} from '~/utils/s3-utils';
import { registerFileLocation } from '~/utils/storage-resolver';
import { buildUploadKey } from '~/utils/upload-key';
import { backoffDelay } from '~/utils/backoff';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { studioRunOfVersion } from '~/server/services/orchestrator/training/studio-run-link';

/**
 * Publishing a run from the Studio creates a 0-byte `Training Data` row (see
 * `createDraftModelFromWorkflow`). This turns that row into the run's real dataset: for a Studio run,
 * every blob plus a same-named `.txt` caption — the layout the Studio's own dataset download and
 * "Import .zip" use — and for an in-app trainer run, a copy of the zip it trained on. Either is stored
 * where the in-app trainer stores its zips.
 *
 * The blobs live only as long as the workflow does, so this runs soon after publish. Once the workflow
 * is gone only an in-app trainer zip that records the run can still be copied; any other row is
 * marked `unavailable` and keeps its placeholder, Private.
 */

export const STUDIO_DATASET_MAX_ATTEMPTS = 3;

/** `datasetArchive.reason` values the requeue endpoint matches on: change them together. */
export const DATASET_UNAVAILABLE_REASONS = {
  noBlobDataset: 'run has no blob dataset',
  workflowGone: 'workflow no longer exists',
  notStudioModel: 'not a Training Studio model',
} as const;
export const failedReason = (message: string) => `failed: ${message}`;
const BLOB_FETCH_TIMEOUT_MS = 2 * 60 * 1000;
// Entries are whole buffered blobs (a source stream that errors stalls the archiver silently — see
// archive-helpers), so this is what bounds the blobs held in memory at once.
const MAX_PENDING_ENTRIES = 2;
const MAX_UPLOAD_QUEUE_SIZE = 2;

export type StudioDatasetArchive =
  | {
      status: 'archived';
      items: number;
      skipped: number;
      /** Of `skipped`, the items the orchestrator withholds: left out of the zip, never rated. */
      blocked?: number;
      /** Every item of an approved run is in the zip, each rated: the only zip that can be
       *  shared. */
      complete?: boolean;
      /** Set when the run trained on an in-app trainer zip: the `Training Data` file copied. */
      sourceFileId?: number;
      at: string;
    }
  | { status: 'unavailable'; reason: string; at: string };

type FileMetadata = Record<string, unknown> & {
  datasetArchiveAttempts?: number;
  /** A closed owner's row is never given up on, so its failures back off instead. ISO time. */
  datasetArchiveRetryAfter?: string;
  datasetArchiveServiceAttempts?: number;
  datasetArchive?: StudioDatasetArchive;
};

/**
 * Placeholders still waiting for their dataset, newest first: the newest workflows are the ones
 * whose blobs are surest to still exist. The first four conditions are the partial index
 * `ModelFile_studio_dataset_pending_idx` verbatim, so the query stays an index read once the
 * backlog is empty. The url condition filters on top of it: a row holds the run's epoch as its url
 * only while it is the placeholder (`isStudioDatasetPlaceholder`). The last condition skips rows
 * backing off after a failed service-token read.
 */
export async function getPendingStudioDatasetFileIds(limit: number): Promise<number[]> {
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "ModelFile"
    WHERE type = 'Training Data'
      AND "sizeKB" = 0
      AND metadata ? 'selectedEpochUrl'
      AND NOT metadata ? 'datasetArchive'
      AND url = metadata->>'selectedEpochUrl'
      AND (
        NOT metadata ? 'datasetArchiveRetryAfter'
        OR (metadata->>'datasetArchiveRetryAfter')::timestamptz < now()
      )
    ORDER BY id DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => row.id);
}

type DatasetItem = { air: string; caption: string };

/** The blob list the run trained on, or null for a run whose data isn't blob-backed. `total` counts
 *  every listed entry, including any without a readable `air`. */
export function getStudioDatasetItems(
  workflow: Workflow
): { items: DatasetItem[]; total: number } | null {
  const steps = (workflow.steps ?? []) as { input?: { trainingData?: unknown } }[];
  const trainingData = steps.find((step) => step.input?.trainingData)?.input?.trainingData as
    | { type?: string; items?: { air?: unknown; caption?: unknown }[] }
    | undefined;
  if (trainingData?.type !== 'blobs' || !Array.isArray(trainingData.items)) return null;
  const items = trainingData.items
    .filter((item): item is { air: string; caption?: unknown } => typeof item?.air === 'string')
    .map((item) => ({
      air: item.air,
      caption: typeof item.caption === 'string' ? item.caption : '',
    }));
  return { items, total: trainingData.items.length };
}

/** The orchestrator's blob key in each stored form of a dataset `air` (mirrors the Studio's
 *  `blobIdFromAir`): a consumer-blob URL, an AIR URN (`…blob@<key>`), or a bare key. */
export function blobKeyFromAir(air: string): string {
  const marker = '/v2/consumer/blobs/';
  const idx = air.indexOf(marker);
  if (idx >= 0) return air.slice(idx + marker.length).split('?')[0];
  if (air.startsWith('urn:air:')) return (air.split('@').pop() ?? air).split('?')[0];
  return air.split('?')[0];
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
};

const MEDIA_EXTENSIONS = new Set([...Object.values(EXT_BY_MIME), 'jpeg']);

/**
 * A blob's name in the zip: by its media type, else by a media extension on its key, else `bin`.
 * Never `txt`: a blob named like a caption would be read back as one and never rated.
 */
function extensionFor(key: string, contentType: string | null): string {
  const mime = contentType?.split(';')[0].trim().toLowerCase();
  if (mime && EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  const fromKey = key.includes('.') ? key.split('.').pop()?.toLowerCase() : undefined;
  return fromKey && MEDIA_EXTENSIONS.has(fromKey) ? fromKey : 'bin';
}

const BLOCKED_BLOB_PATH = '/v2/consumer/blobs/blocked/';
const blockedReasonOf = (verdict: BlobVerdictHeaders) =>
  verdict.status === 'rated' ? verdict.blockedReason : null;

/** Whether `url` is the orchestrator's own blocked placeholder route. */
const blockedPlaceholder = (url: string, baseUrl: string) => {
  try {
    const target = new URL(url);
    return (
      target.origin === new URL(baseUrl).origin && target.pathname.startsWith(BLOCKED_BLOB_PATH)
    );
  } catch {
    return false;
  }
};

/** The orchestrator refused the credential: the run fails and retries rather than skipping the item. */
class BlobCredentialRefusedError extends Error {}

async function fetchBlob({
  baseUrl,
  token,
  air,
  workflowId,
}: {
  baseUrl: string;
  token: string;
  air: string;
  workflowId: string;
}): Promise<{
  bytes: Buffer;
  key: string;
  contentType: string | null;
  nsfwLevel: string | null;
  /** Set when the orchestrator withholds the blob: by header, or by resolving to its placeholder. */
  blockedReason: string | null;
} | null> {
  const key = blobKeyFromAir(air);
  try {
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, '')}/v2/consumer/blobs/${encodeURIComponent(
        key
      )}?workflowId=${encodeURIComponent(workflowId)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(BLOB_FETCH_TIMEOUT_MS),
      }
    );
    if (response.status === 401) throw new BlobCredentialRefusedError('blob read refused: 401');
    if (!response.ok) return null;
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      key,
      contentType: response.headers.get('content-type'),
      nsfwLevel: response.headers.get('x-nsfw-level')?.toLowerCase() ?? null,
      // fetch followed any redirect, so the placeholder shows as the final url, not a Location.
      blockedReason:
        blockedReasonOf(parseBlobVerdictHeaders(response.headers, response.status)) ??
        (blockedPlaceholder(response.url, baseUrl) ? 'blocked' : null),
    };
  } catch (error) {
    if (error instanceof BlobCredentialRefusedError) throw error;
    return null;
  }
}

/** An upload of `body` to `key` where the in-app trainer stores its zips, sized for about
 *  `expectedBytes`, and the stored object's unsigned URL once it is done. */
function createDatasetZipUpload({
  key,
  body,
  expectedBytes,
}: {
  key: string;
  body: Readable;
  expectedBytes: number;
}) {
  const target = getModelUploadBackend();
  const s3 = getUploadS3Client(target);
  const bucket = getUploadBucket(target);
  const { partSize, queueSize } = deriveUploadPartGeometry({ expectedBytes });
  const upload = new Upload({
    client: s3,
    params: { Bucket: bucket, Key: key, Body: body, ContentType: 'application/zip' },
    partSize,
    queueSize: Math.min(queueSize, MAX_UPLOAD_QUEUE_SIZE),
    leavePartsOnError: false,
  });
  return {
    upload,
    backend: target === 'b2' ? ('backblaze' as const) : ('cloudflare' as const),
    storedUrl: async () => (await getGetUrlByKey(key, { s3, bucket })).url.split('?')[0],
  };
}

/** Zips `items` straight into object storage. Throws when no blob could be fetched, so an empty
 *  zip is never stored. */
async function uploadDatasetZip({
  items,
  baseUrl,
  getToken,
  workflowId,
  key,
}: {
  items: DatasetItem[];
  baseUrl: string;
  /** Read per blob: the service token can expire partway through a long run. */
  getToken: () => Promise<string>;
  workflowId: string;
  key: string;
}) {
  const archive = archiver('zip', { zlib: { level: MEDIA_ARCHIVE_COMPRESSION_LEVEL } });
  const body = new PassThrough();
  // `pipeline`, not `.pipe()`: a failed upload destroys `body`, and only `pipeline` carries that
  // back to the archiver so the appends below fail instead of hanging.
  pipeline(archive, body, () => undefined);
  const bounded = createBoundedArchive({
    archive,
    output: body,
    maxPendingEntries: MAX_PENDING_ENTRIES,
  });

  const { upload, backend, storedUrl } = createDatasetZipUpload({
    key,
    body,
    expectedBytes: items.length * ESTIMATED_BYTES_PER_ARCHIVED_IMAGE,
  });
  // Started before the first append: nothing drains `body` otherwise, and the archiver stalls.
  let uploadError: unknown;
  const uploaded = upload.done().then(
    () => true,
    (e: unknown) => {
      uploadError = e;
      body.destroy(e instanceof Error ? e : new Error(String(e)));
      return false;
    }
  );

  const pad = Math.max(2, String(items.length).length);
  let included = 0;
  let blocked = 0;
  let captions = 0;
  const rated: RatedEntry[] = [];
  try {
    for (const [index, item] of items.entries()) {
      const blob = await fetchBlob({ baseUrl, token: await getToken(), air: item.air, workflowId });
      if (!blob) continue;
      // A blocked blob is left out, with its caption: what came back is the placeholder. It counts
      // as unrated, so the zip is never fully rated.
      if (blob.blockedReason) {
        rated.push({ mediaType: 'image', nsfwLevel: null });
        blocked += 1;
        continue;
      }
      rated.push({ mediaType: 'image', nsfwLevel: blob.nsfwLevel });
      const base = String(index + 1).padStart(pad, '0');
      await bounded.append(blob.bytes, {
        name: `${base}.${extensionFor(blob.key, blob.contentType)}`,
      });
      included += 1;
      const caption = item.caption.trim();
      if (caption) {
        await bounded.append(Buffer.from(caption, 'utf8'), { name: `${base}.txt` });
        captions += 1;
      }
    }
    if (included === 0) throw new Error('none of the dataset blobs could be fetched');
    await bounded.finalize();
  } catch (e) {
    // Read before the abort below, whose own "Upload aborted." would otherwise replace the cause.
    const failedUpload = uploadError;
    archive.abort();
    await upload.abort().catch(() => undefined);
    body.destroy();
    await uploaded;
    throw e instanceof BlobCredentialRefusedError ? e : failedUpload ?? e;
  }

  if (!(await uploaded)) throw uploadError;
  return {
    url: await storedUrl(),
    bytes: archive.pointer(),
    included,
    blocked,
    captions,
    ...datasetRating(rated),
    skipped: items.length - included,
    backend,
  };
}

type StoredDataset = Pick<
  Awaited<ReturnType<typeof uploadDatasetZip>>,
  'url' | 'bytes' | 'included' | 'captions' | 'nsfwLevel' | 'fullyRated' | 'backend'
>;

type ClassicDatasetFile = {
  id: number;
  url: string;
  sizeKB: number;
  /** The source's own version is restricted (`trainingDataShareRestricted`); the new version does
   *  not carry those flags, so the copy must never be shareable. */
  restricted: boolean;
  metadata: {
    numImages?: unknown;
    numCaptions?: unknown;
    nsfwLevel?: unknown;
    fullyRated?: unknown;
  };
};

/** The in-app trainer's `Training Data` file a run trained on: every in-app trainer step names it in
 *  `metadata.modelFileId`. */
function classicDatasetFileId(workflow: Workflow) {
  const steps = (workflow.steps ?? []) as { metadata?: { modelFileId?: unknown } | null }[];
  const fileId = steps.map((step) => step.metadata?.modelFileId).find(Number.isInteger);
  return typeof fileId === 'number' ? fileId : undefined;
}

const CLASSIC_SOURCE_SELECT = {
  id: true,
  url: true,
  sizeKB: true,
  type: true,
  dataPurged: true,
  deletedAt: true,
  metadata: true,
  modelVersionId: true,
  modelVersion: { select: { flags: true, model: { select: { userId: true } } } },
} satisfies Prisma.ModelFileSelect;

/** Only the owner's own live zip, only when it records this run, and never a weights-locked
 *  version's: a copy would carry it out under a key the lock doesn't know. */
async function toClassicDatasetFile(
  source: Prisma.ModelFileGetPayload<{ select: typeof CLASSIC_SOURCE_SELECT }> | null,
  workflowId: string,
  userId: number
): Promise<ClassicDatasetFile | null> {
  const metadata = (source?.metadata ?? {}) as ClassicDatasetFile['metadata'] & {
    trainingResults?: { workflowId?: unknown };
    selectedEpochUrl?: unknown;
  };
  if (
    !source ||
    // A Studio dataset row (placeholder or archive) records the run too, but is a copy at best.
    metadata.selectedEpochUrl !== undefined ||
    source.type !== 'Training Data' ||
    source.sizeKB <= 0 ||
    source.dataPurged ||
    source.deletedAt ||
    source.modelVersion.model.userId !== userId ||
    isWeightsLocked(source.modelVersion.flags) ||
    metadata.trainingResults?.workflowId !== workflowId
  )
    return null;
  const restricted = await trainingDataShareRestricted(dbWrite, source.modelVersionId);
  return { id: source.id, url: source.url, sizeKB: source.sizeKB, restricted, metadata };
}

/** The zip named by the run's step, else (the workflow gone, or the step's file no longer recording
 *  this run) the owner's dataset file that records the run. */
async function findRunSource(workflow: Workflow | undefined, workflowId: string, userId: number) {
  const stepFileId = workflow && classicDatasetFileId(workflow);
  const fromStep = stepFileId
    ? await toClassicDatasetFile(
        // primary: `metadata` is TOASTed jsonb, which the replica can return empty after an UPDATE.
        await dbWrite.modelFile.findUnique({
          where: { id: stepFileId },
          select: CLASSIC_SOURCE_SELECT,
        }),
        workflowId,
        userId
      )
    : null;
  if (fromStep) return fromStep;
  // Rooted at the owner's versions, so the jsonb filter runs only on their files.
  const versions = await dbRead.modelVersion.findMany({
    where: { model: { userId } },
    select: { id: true },
  });
  if (!versions.length) return null;
  // primary: the filter reads TOASTed `metadata` jsonb, which the replica can return empty after an UPDATE.
  const recorded = await dbWrite.modelFile.findMany({
    where: {
      modelVersionId: { in: versions.map((version) => version.id) },
      type: 'Training Data',
      sizeKB: { gt: 0 },
      deletedAt: null,
      metadata: { path: ['trainingResults', 'workflowId'], equals: workflowId },
    },
    select: CLASSIC_SOURCE_SELECT,
    orderBy: { id: 'asc' },
  });
  for (const candidate of recorded) {
    const source = await toClassicDatasetFile(candidate, workflowId, userId);
    if (source) return source;
  }
  return null;
}

// Plus `WORK_BUDGET_MS`, must stay under `LOCK_EXPIRATION_SECONDS` (both in
// src/server/jobs/archive-studio-training-datasets.ts).
const SOURCE_ZIP_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Copies the run's own zip to this version's key rather than pointing both rows at one object: the
 * delete refcount (`deleteModelFileObject`) would then keep either row's purge from ever removing it.
 */
async function copyDatasetZip({
  source,
  key,
}: {
  source: ClassicDatasetFile;
  key: string;
}): Promise<StoredDataset> {
  const sourceUrl = await resolveTrainingDataSource(source.id, source.url);
  const response = await fetch(sourceUrl, { signal: fetchTimeoutSignal(SOURCE_ZIP_TIMEOUT_MS) });
  if (!response.ok || !response.body)
    throw new Error(`training data zip unreadable: ${response.status}`);
  const bytes = Number(response.headers.get('content-length'));
  if (!(bytes > 0)) throw new Error('training data zip has no length');

  const { upload, backend, storedUrl } = createDatasetZipUpload({
    key,
    body: Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
    expectedBytes: bytes,
  });
  await upload.done();

  const { numImages, numCaptions, nsfwLevel, fullyRated } = source.metadata;
  return {
    url: await storedUrl(),
    bytes,
    included: typeof numImages === 'number' ? numImages : 0,
    captions: typeof numCaptions === 'number' ? numCaptions : 0,
    nsfwLevel: typeof nsfwLevel === 'number' ? nsfwLevel : undefined,
    fullyRated: fullyRated === true,
    backend,
  };
}

export type StudioDatasetArchiveResult =
  | { fileId: number; outcome: 'archived'; items: number; skipped: number }
  | { fileId: number; outcome: 'unavailable'; reason: string }
  | { fileId: number; outcome: 'retry'; attempts: number; error: string }
  | { fileId: number; outcome: 'skipped' };

/**
 * Archives one placeholder's dataset. Never throws: a transient failure is counted and retried by a
 * later run, up to `STUDIO_DATASET_MAX_ATTEMPTS`, after which the row is marked `unavailable`.
 */
export async function archiveStudioDataset(fileId: number): Promise<StudioDatasetArchiveResult> {
  const file = await dbWrite.modelFile.findUnique({
    where: { id: fileId },
    select: {
      id: true,
      url: true,
      sizeKB: true,
      metadata: true,
      modelVersionId: true,
      modelVersion: {
        select: {
          meta: true,
          model: {
            select: {
              id: true,
              userId: true,
              meta: true,
              user: { select: { bannedAt: true, deletedAt: true } },
            },
          },
        },
      },
    },
  });
  const metadata = (file?.metadata ?? {}) as FileMetadata;
  // Claimed by nobody else in the meantime: the job's lock keeps runs from overlapping, and a row
  // the owner replaced with a real file is no longer a placeholder.
  if (!file || !isStudioDatasetPlaceholder(file) || metadata.datasetArchive)
    return { fileId, outcome: 'skipped' };

  const { model } = file.modelVersion;
  // Private: the row has no dataset to share, and a placeholder's url is the run's epoch.
  const markUnavailable = async (reason: string): Promise<StudioDatasetArchiveResult> => {
    await dbWrite.modelFile.update({
      where: { id: file.id },
      data: {
        visibility: ModelFileVisibility.Private,
        metadata: {
          ...metadata,
          datasetArchive: { status: 'unavailable', reason, at: new Date().toISOString() },
        } as Prisma.InputJsonObject,
      },
    });
    await deleteFilesForModelVersionCache(file.modelVersionId);
    return { fileId, outcome: 'unavailable', reason };
  };

  const workflowId = studioRunOfVersion(file.modelVersion.meta, model.meta);
  if (!workflowId) return markUnavailable(DATASET_UNAVAILABLE_REASONS.notStudioModel);

  // A banned or deleted owner cannot be minted a token, so their run is read with the service token.
  const ownerClosed = !!(model.user.bannedAt || model.user.deletedAt);
  try {
    const token = ownerClosed
      ? await getSystemOrchestratorToken()
      : await getOrchestratorToken(model.userId, undefined, { allowRestricted: true });
    let workflow: Workflow | undefined;
    let notFound: TRPCError | undefined;
    try {
      workflow = await getWorkflow({ token, path: { workflowId } });
    } catch (error) {
      if (!(error instanceof TRPCError && error.code === 'NOT_FOUND')) throw error;
      notFound = error;
    }
    const key = buildUploadKey(
      UploadType.TrainingImages,
      model.userId,
      `${file.modelVersionId}_training_data.zip`
    );
    const dataset = workflow ? getStudioDatasetItems(workflow) : null;
    let stored: StoredDataset;
    let archived: StudioDatasetArchive;
    if (workflow && dataset?.items.length) {
      const { baseUrl } = createOrchestratorClient(token).getConfig();
      if (!baseUrl) throw new Error('orchestrator endpoint is not configured');

      const { items, total } = dataset;
      const getToken = ownerClosed ? getSystemOrchestratorToken : async () => token;
      const zipped = await uploadDatasetZip({ items, baseUrl, getToken, workflowId, key });
      stored = zipped;
      archived = {
        status: 'archived',
        items: zipped.included,
        skipped: zipped.skipped,
        ...(zipped.blocked > 0 && { blocked: zipped.blocked }),
        complete:
          zipped.skipped === 0 &&
          zipped.included === total &&
          zipped.fullyRated &&
          isTrainingModerationApproved(workflow),
        at: new Date().toISOString(),
      };
    } else {
      const source = await findRunSource(workflow, workflowId, model.userId);
      if (!source) {
        // Under the service token a not-found is not proof the run is gone: it fails safe below.
        if (ownerClosed)
          throw notFound ?? new Error('run read with the service token has no blob dataset');
        return markUnavailable(
          workflow
            ? DATASET_UNAVAILABLE_REASONS.noBlobDataset
            : DATASET_UNAVAILABLE_REASONS.workflowGone
        );
      }
      stored = await copyDatasetZip({ source, key });
      archived = {
        status: 'archived',
        items: stored.included,
        skipped: 0,
        // Without the workflow its moderation can't be confirmed, so the copy is never shareable.
        complete:
          !!workflow &&
          stored.fullyRated &&
          !source.restricted &&
          isTrainingModerationApproved(workflow),
        sourceFileId: source.id,
        at: new Date().toISOString(),
      };
    }
    const sizeKB = bytesToKB(stored.bytes);

    const swapped = await dbWrite.$transaction(async (tx) => {
      // Locked and re-read: the owner's sharing choice can be written while this ran. Conditional on
      // the row still being the placeholder, so a file the owner swapped in meanwhile is not
      // overwritten; the zip it built is orphaned.
      const [row] = await tx.$queryRaw<{ metadata: FileMetadata | null }[]>`
        SELECT metadata FROM "ModelFile"
        WHERE id = ${file.id} AND "sizeKB" = 0 AND url = metadata->>'selectedEpochUrl'
        FOR UPDATE`;
      if (!row) return false;
      const current = row.metadata ?? {};
      await tx.modelFile.update({
        where: { id: file.id },
        data: {
          url: stored.url,
          sizeKB,
          exists: true,
          // A new zip has not been scanned, whatever the placeholder carried.
          virusScanResult: ScanResultCode.Pending,
          virusScanMessage: null,
          pickleScanResult: ScanResultCode.Pending,
          pickleScanMessage: null,
          scannedAt: null,
          scanRequestedAt: null,
          visibility: await studioDatasetVisibility(tx, {
            modelVersionId: file.modelVersionId,
            metadata: current,
            complete: archived.complete === true,
          }),
          metadata: {
            ...current,
            numImages: stored.included,
            numCaptions: stored.captions,
            // The zip's rating, which decides the hosts that serve it (trainingDataServableOnHost).
            ...(stored.nsfwLevel !== undefined && { nsfwLevel: stored.nsfwLevel }),
            fullyRated: stored.fullyRated,
            datasetArchive: archived,
          },
        },
      });
      return true;
    });
    if (!swapped) return { fileId, outcome: 'skipped' };

    await deleteFilesForModelVersionCache(file.modelVersionId);
    await registerFileLocation({
      fileId: file.id,
      modelVersionId: file.modelVersionId,
      modelId: model.id,
      backend: stored.backend,
      path: key,
      sizeKb: sizeKB,
    }).catch((error) =>
      logToAxiom({
        type: 'error',
        ...safeError(error),
        name: 'register-file-location-failed',
        op: 'studio-dataset-archive',
        fileId: file.id,
      }).catch(() => undefined)
    );
    // Not awaited: the copy to the orchestrator would hold the job's lock, and the scan's own failure
    // is logged; the zip stays Pending until it is submitted again.
    void submitTrainingDataScanSafe(
      { fileId: file.id, modelVersionId: file.modelVersionId, url: stored.url },
      'studio-dataset-archive'
    );
    return { fileId, outcome: 'archived', items: archived.items, skipped: archived.skipped };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (ownerClosed) {
      // Never given up on: the owner can no longer re-upload, so this copy may be the only one left.
      const serviceAttempts = (metadata.datasetArchiveServiceAttempts ?? 0) + 1;
      await logToAxiom({
        type: 'error',
        name: 'studio-dataset-archive-service-read-failed',
        fileId,
        modelVersionId: file.modelVersionId,
        attempts: serviceAttempts,
        message,
      }).catch(() => undefined);
      const retryAfter = new Date(Date.now() + serviceRetryDelayMs(serviceAttempts));
      await writeMetadata(file.id, {
        ...metadata,
        datasetArchiveServiceAttempts: serviceAttempts,
        datasetArchiveRetryAfter: retryAfter.toISOString(),
      });
      return { fileId, outcome: 'retry', attempts: serviceAttempts, error: message };
    }
    // A ban landing mid-run refuses the owner's mint: the next run takes the service-token path.
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
      const attempts = metadata.datasetArchiveAttempts ?? 0;
      return { fileId, outcome: 'retry', attempts, error: message };
    }
    const attempts = (metadata.datasetArchiveAttempts ?? 0) + 1;
    if (attempts >= STUDIO_DATASET_MAX_ATTEMPTS) return markUnavailable(failedReason(message));
    await writeMetadata(file.id, { ...metadata, datasetArchiveAttempts: attempts });
    return { fileId, outcome: 'retry', attempts, error: message };
  }
}

const SERVICE_RETRY_BASE_MS = 60 * 60 * 1000;
const SERVICE_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
/** 1h, 2h, 4h ... capped at a day: still retried, without crowding newer rows out of a run. */
export function serviceRetryDelayMs(attempts: number) {
  return backoffDelay(attempts - 1, { baseMs: SERVICE_RETRY_BASE_MS, maxMs: SERVICE_RETRY_MAX_MS });
}

async function writeMetadata(fileId: number, metadata: FileMetadata) {
  await dbWrite.modelFile.update({
    where: { id: fileId },
    data: { metadata: metadata as Prisma.InputJsonObject },
  });
}
