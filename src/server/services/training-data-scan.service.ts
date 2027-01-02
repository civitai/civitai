import { createHash } from 'node:crypto';
import { modelNotTakenDownWhere } from '~/server/utils/model-withheld';
import { TRAINING_DATA_MAX_RATED_ENTRIES } from '~/server/services/training-data-rating';
import type { WorkflowStepTemplate } from '@civitai/orchestration-client';
import { submitWorkflow } from '@civitai/orchestration-client';
import { isProd } from '~/env/other';
import { env } from '~/env/server';
import { isSystemOrchestratorConfigured } from '~/server/services/orchestrator/system-token';
import { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import {
  blobAir,
  clamInspectedBlob,
  clamReadWholeBlob,
  clamSignatures,
  uploadConsumerBlob,
} from '~/server/services/orchestrator/consumer-blob-scan';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { claimOnce } from '~/server/redis/claim-once';
import { boundedClusterCall, takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { isDefiniteNotFound, resolveDownloadUrl } from '~/utils/delivery-worker';
import { ModelStatus, ScanResultCode } from '~/shared/utils/prisma/enums';

/**
 * The virus and pickle scans for a Training Data zip. The zip is copied to the orchestrator as a consumer blob
 * and scanned there; the scan-result webhook (`processModelFileScanResult`) writes both verdicts to
 * the file in one update. Until the virus verdict is a Success, the zip is served to no one but its
 * owner and moderators (`getFileForModelVersion`).
 *
 * Training Data never goes through the model-file AIR scan: that scan fetches the file through the
 * public download route, which refuses an unscanned zip.
 */

/** `metadata.scan` on the workflow: tells the webhook a clean result must have read files. */
export const TRAINING_DATA_BLOB_SCAN = 'training-data-blob';

/** For the zip's storage to answer; the copy itself is bounded by the upload deadline. */
const SOURCE_RESPONSE_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const RECHECK_TIMEOUT_MS = 30_000;
const RESOLVE_TIMEOUT_MS = 30_000;

/** A definite answer that the zip can't be read: no object at the url, or one with no length or ETag. */
export class TrainingDataSourceUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrainingDataSourceUnreadable';
  }
}

/** The zip's download url. A lookup that does not answer in time is a transient failure. */
export async function resolveTrainingDataSource(fileId: number, url: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { url: sourceUrl } = await Promise.race([
      resolveDownloadUrl(fileId, url, undefined, { caller: 'training-data', actor: 'internal' }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Training data source lookup timed out')),
          RESOLVE_TIMEOUT_MS
        );
      }),
    ]);
    return sourceUrl;
  } catch (error) {
    if (isDefiniteNotFound(error))
      throw new TrainingDataSourceUnreadable('Training data source not found');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * About the largest zip the copy can move inside UPLOAD_TIMEOUT_MS. A bigger zip is not copied and
 * stays Pending (hidden) until the copy can take it; a copy that times out would never count toward
 * a give-up.
 */
export const TRAINING_DATA_MAX_SCAN_BYTES = 4 * 1024 ** 3;

/** Gives up on a zip still Pending at `url`; a zip swapped in meanwhile is untouched. */
async function markTrainingDataScanError(fileId: number, url: string, message: string) {
  await dbWrite.modelFile.updateMany({
    where: { id: fileId, url, type: 'Training Data', virusScanResult: ScanResultCode.Pending },
    data: {
      virusScanResult: ScanResultCode.Error,
      virusScanMessage: message,
      scannedAt: new Date(),
    },
  });
}

/**
 * Which bytes the object at a url holds: its ETag, or, where storage sends none (Backblaze B2's
 * native download), its B2 file id, which changes on every upload. Undefined when it has neither.
 * Last-Modified is no substitute: B2 sends none, and the CDN in front stamps the request time.
 */
type SourceIdentity = { etag: string } | { b2FileId: string };

function sourceIdentity(headers: Headers): SourceIdentity | undefined {
  const etag = headers.get('etag');
  if (etag) return { etag };
  const b2FileId = headers.get('x-bz-file-id');
  if (b2FileId) return { b2FileId };
  return undefined;
}

function sameIdentity(scanned: SourceIdentity, now: SourceIdentity | undefined) {
  if (!now) return false;
  return 'etag' in scanned
    ? 'etag' in now && now.etag === scanned.etag
    : 'b2FileId' in now && now.b2FileId === scanned.b2FileId;
}

export type TrainingDataScanTarget = {
  fileId: number;
  modelVersionId: number;
  /** The file's stored url, as the resolver knows it. */
  url: string;
};

/**
 * Submits one Training Data file to the scan. Throws when it could not be submitted; the file stays
 * Pending. Returns false, leaving the file Pending, when nothing is submitted: outside production
 * without an orchestrator token (a scan is never faked), or for a zip too large to copy in time.
 */
export async function submitTrainingDataScan(
  { fileId, modelVersionId, url }: TrainingDataScanTarget,
  op?: string
) {
  if (!isProd && !isSystemOrchestratorConfigured()) return false;

  await dbWrite.modelFile.update({
    where: { id: fileId },
    data: { scanRequestedAt: new Date() },
    select: { id: true },
  });

  const sourceUrl = await resolveTrainingDataSource(fileId, url);
  const answered = new AbortController();
  const noAnswer = setTimeout(() => answered.abort(), SOURCE_RESPONSE_TIMEOUT_MS);
  const source = await fetch(sourceUrl, {
    signal: AbortSignal.any([answered.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
  }).finally(() => clearTimeout(noAnswer));
  let blobId: string;
  // What the verdict is checked against: the object must still be these bytes when it lands.
  const identity = sourceIdentity(source.headers);
  const size = Number(source.headers.get('content-length'));
  try {
    if (source.status === 404 || source.status === 410)
      throw new TrainingDataSourceUnreadable(`Training data source unreadable: ${source.status}`);
    if (!source.ok || !source.body)
      throw new Error(`Training data source unreadable: ${source.status}`);
    if (!(size > 0)) throw new TrainingDataSourceUnreadable('Training data source has no length');
    if (!identity)
      throw new TrainingDataSourceUnreadable('Training data source has no ETag or B2 file id');
    if (size > TRAINING_DATA_MAX_SCAN_BYTES) {
      await source.body.cancel().catch(() => undefined);
      logToAxiom({
        type: 'warning',
        name: 'training-data-scan-too-large',
        fileId,
        payload: { size },
      });
      return false;
    }
    blobId = await uploadConsumerBlob({ body: source.body, size, timeoutMs: UPLOAD_TIMEOUT_MS });
  } catch (error) {
    // Releases the connection now rather than at the deadline.
    await source.body?.cancel().catch(() => undefined);
    throw error;
  }
  const air = blobAir(blobId);
  // The url ties the verdict to these bytes: the webhook drops it once the file holds another zip.
  const metadata = {
    fileId,
    modelVersionId,
    url,
    ...identity,
    size,
    scan: TRAINING_DATA_BLOB_SCAN,
    ...(op && { op }),
  };
  const { data } = await submitWorkflow({
    client: internalOrchestratorClient,
    signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    body: {
      metadata,
      currencies: [],
      tags: ['civitai', 'training-data-scan'],
      steps: [
        {
          $type: 'modelClamScan',
          name: 'clamScan',
          metadata,
          input: { model: air },
        } as WorkflowStepTemplate,
        {
          $type: 'modelPickleScan',
          name: 'pickleScan',
          metadata,
          input: { model: air },
        } as WorkflowStepTemplate,
        // Every zip, Studio datasets too: the webhook checks the scan against its entries.
        {
          $type: 'archiveExtraction',
          name: 'extract',
          input: { sourceUrl: air, maxEntries: TRAINING_DATA_MAX_RATED_ENTRIES },
        } as WorkflowStepTemplate,
      ],
      callbacks: [
        {
          url: `${env.NEXTAUTH_URL}/api/webhooks/model-file-scan-result?token=${env.WEBHOOK_TOKEN}`,
          type: ['workflow:succeeded', 'workflow:failed', 'workflow:expired', 'workflow:canceled'],
        },
      ],
    },
  });
  if (!data?.id) throw new Error(`Training data scan was not accepted for file ${fileId}`);
  return true;
}

/**
 * Whether the object at `url` is still the one a scan copied: the same identity (ETag, or B2 file
 * id) and length. False when either is missing or the check itself fails, so a verdict that can't
 * be confirmed is never kept.
 */
export async function trainingDataObjectUnchanged({
  fileId,
  url,
  etag,
  b2FileId,
  size,
}: {
  fileId: number;
  url: string;
  etag?: unknown;
  b2FileId?: unknown;
  size?: unknown;
}): Promise<boolean> {
  const scanned: SourceIdentity | undefined =
    typeof etag === 'string' && etag
      ? { etag }
      : typeof b2FileId === 'string' && b2FileId
      ? { b2FileId }
      : undefined;
  if (!scanned || typeof size !== 'number' || !(size > 0)) return false;
  try {
    const sourceUrl = await resolveTrainingDataSource(fileId, url);
    const res = await fetch(sourceUrl, {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(RECHECK_TIMEOUT_MS),
    });
    try {
      const total =
        res.status === 206
          ? Number(res.headers.get('content-range')?.match(/\/(\d+)$/)?.[1])
          : res.status === 200
          ? Number(res.headers.get('content-length'))
          : NaN;
      return sameIdentity(scanned, sourceIdentity(res.headers)) && total === size;
    } finally {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

type SubmitOutcome = 'submitted' | 'skipped' | 'unreadable' | 'failed';

/**
 * As `submitTrainingDataScan`, for a caller that must not fail on it. A failure is logged, except an
 * unreadable source under `quietUnreadable`, whose caller logs it once.
 */
async function submitTrainingDataScanOutcome(
  target: TrainingDataScanTarget,
  op: string,
  { quietUnreadable = false } = {}
): Promise<SubmitOutcome> {
  try {
    return (await submitTrainingDataScan(target, op)) ? 'submitted' : 'skipped';
  } catch (error) {
    const unreadable = error instanceof TrainingDataSourceUnreadable;
    if (unreadable && quietUnreadable) return 'unreadable';
    logToAxiom({
      ...safeError(error),
      type: 'error',
      name: 'training-data-scan-submit',
      op,
      fileId: target.fileId,
      modelVersionId: target.modelVersionId,
    });
    return unreadable ? 'unreadable' : 'failed';
  }
}

/** Whether the scan was submitted; a failure is logged instead of thrown. */
export async function submitTrainingDataScanSafe(target: TrainingDataScanTarget, op: string) {
  return (await submitTrainingDataScanOutcome(target, op)) === 'submitted';
}

/**
 * A Training Data zip still waiting for a verdict, on a model that is still up. A Studio placeholder
 * (0 bytes) has no zip yet.
 */
const pendingTrainingDataWhere: Prisma.ModelFileWhereInput = {
  type: 'Training Data',
  virusScanResult: ScanResultCode.Pending,
  sizeKB: { gt: 0 },
  OR: [{ exists: null }, { exists: true }],
  modelVersion: {
    model: {
      deletedAt: null,
      tosViolation: false,
      status: { notIn: [ModelStatus.Deleted, ModelStatus.UnpublishedViolation] },
      ...modelNotTakenDownWhere,
    },
  },
};

const REQUEUE_CONCURRENCY = 3;
/** A zip submitted this recently may still be copying or scanning. */
const REQUEUE_IN_FLIGHT_MS = 60 * 60_000;

/**
 * Submits one page of the Pending Training Data zips, oldest first, to the scan, skipping any
 * submitted within the last hour, and gives up at once on one whose source is unreadable. With
 * `dryRun` it submits nothing. `total` counts every Pending zip.
 */
export async function requeuePendingTrainingDataScans({
  limit,
  afterId,
  dryRun,
}: {
  limit: number;
  afterId?: number;
  dryRun: boolean;
}) {
  const where: Prisma.ModelFileWhereInput = {
    ...pendingTrainingDataWhere,
    AND: [
      {
        OR: [
          { scanRequestedAt: null },
          { scanRequestedAt: { lt: new Date(Date.now() - REQUEUE_IN_FLIGHT_MS) } },
        ],
      },
    ],
    ...(afterId !== undefined && { id: { gt: afterId } }),
  };
  const [total, files] = await Promise.all([
    dbWrite.modelFile.count({ where: pendingTrainingDataWhere }),
    dbWrite.modelFile.findMany({
      where,
      select: { id: true, url: true, modelVersionId: true },
      orderBy: { id: 'asc' },
      take: limit,
    }),
  ]);
  const nextAfterId = files.length === limit ? files[files.length - 1].id : null;
  if (dryRun) return { dryRun, total, page: files.length, nextAfterId };

  const { claimed, submitted, failed, failedBy } = await claimAndSubmit(files, 'requeue', {
    neverSubmitted: true,
    // Left Pending, an unreadable zip would wait for the self-heal's HEAL_MAX_UNREADABLE answers.
    onSubmitted: async (file, outcome) => {
      if (outcome !== 'unreadable') return;
      // A failed write leaves the zip Pending for the self-heal; the page's result still returns.
      await markTrainingDataScanError(file.id, file.url, TRAINING_DATA_SCAN_GAVE_UP).catch(
        (error) =>
          logToAxiom({
            type: 'warning',
            ...safeError(error),
            name: 'training-data-scan-requeue-give-up-failed',
            fileId: file.id,
          })
      );
    },
  });
  return { dryRun, total, page: claimed.length, submitted, failed, failedBy, nextAfterId };
}

type PendingZip = { id: number; url: string; modelVersionId: number };

/**
 * What the self-heal and the Pending requeue write on a zip they gave up on: the one Error the
 * givenUp requeue takes back.
 */
export const TRAINING_DATA_SCAN_GAVE_UP = 'The virus scan could not be completed.';

/** Rows the reverify requeue reads per call; it submits up to `limit` of the ones that qualify. */
export const REVERIFY_BATCH = 500;

const { virusScanResult: _pending, ...trainingDataOnLiveModelWhere } = pendingTrainingDataWhere;

/**
 * Puts a zip that already has a verdict back to Pending, then submits it like a new one. `guard`
 * names the verdict it must still hold, so a row that changed since it was read (another zip, a
 * Danger, a newer scan) is left alone. Its attempt and extraction-failure counts start again.
 */
async function resetAndSubmit(
  files: (PendingZip & { guard: Prisma.ModelFileWhereInput })[],
  op: CountedOp
) {
  const reset: PendingZip[] = [];
  for (const { guard, ...file } of files) {
    const { count } = await dbWrite.modelFile.updateMany({
      where: { ...guard, id: file.id, url: file.url, type: 'Training Data' },
      data: {
        virusScanResult: ScanResultCode.Pending,
        virusScanMessage: null,
        scanRequestedAt: null,
      },
    });
    if (!count) continue;
    // A run that stops between this reset and the claim leaves the zip Pending and never submitted,
    // which the Pending requeue picks up.
    reset.push(file);
    await Promise.all([
      redis.del(healAttemptsKey(file)),
      redis.del(healUnreadableKey(file)),
      redis.del(extractionFailuresKey(file)),
    ]).catch((error) =>
      logToAxiom({
        type: 'warning',
        ...safeError(error),
        name: 'training-data-scan-requeue-uncleared',
        fileId: file.id,
      })
    );
  }
  return claimAndSubmit(reset, op, { neverSubmitted: true });
}

/**
 * Takes back the zips the self-heal gave up on, one page per call, oldest first: each goes back to
 * Pending and is submitted again. No other Error, and never a Danger.
 */
export async function requeueGivenUpTrainingDataScans({
  limit,
  afterId,
  dryRun,
}: {
  limit: number;
  afterId?: number;
  dryRun: boolean;
}) {
  const gaveUp: Prisma.ModelFileWhereInput = {
    ...trainingDataOnLiveModelWhere,
    virusScanResult: ScanResultCode.Error,
    virusScanMessage: TRAINING_DATA_SCAN_GAVE_UP,
  };
  const [total, files] = await Promise.all([
    dbRead.modelFile.count({ where: gaveUp }),
    dbRead.modelFile.findMany({
      where: { ...gaveUp, ...(afterId !== undefined && { id: { gt: afterId } }) },
      select: { id: true, url: true, modelVersionId: true },
      orderBy: { id: 'asc' },
      take: limit,
    }),
  ]);
  const nextAfterId = files.length === limit ? files[files.length - 1].id : null;
  if (dryRun) return { dryRun, total, page: files.length, nextAfterId };

  const guard = {
    virusScanResult: ScanResultCode.Error,
    virusScanMessage: TRAINING_DATA_SCAN_GAVE_UP,
  };
  const { claimed, submitted, failed, failedBy } = await resetAndSubmit(
    files.map((file) => ({ ...file, guard })),
    'requeue-given-up'
  );
  return { dryRun, total, page: claimed.length, submitted, failed, failedBy, nextAfterId };
}

type StoredScan = { source?: string; size?: unknown; steps?: unknown } | null;

/**
 * Whether a stored clean verdict would still clear its zip, by its scan's summary. Only a scan result
 * the orchestrator wrote has one. The zip's size is the one the scan recorded, never the row's own:
 * without it, the summary is judged on its totals alone.
 */
function storedVerdictHolds(rawScanResult: Prisma.JsonValue) {
  const raw = rawScanResult as StoredScan;
  if (raw?.source !== 'orchestrator' || !Array.isArray(raw.steps)) return true;
  const clam = (raw.steps as { $type?: string; output?: { output?: string | null } }[]).find(
    (step) => step?.$type === 'modelClamScan'
  );
  const summary = clam?.output?.output;
  if (clamSignatures(summary).length) return false;
  return typeof raw.size === 'number'
    ? clamReadWholeBlob(summary, raw.size)
    : clamInspectedBlob(summary);
}

/**
 * Rescans Training Data zips that are Success but may not have been read in full, one batch of rows
 * per call: a stored summary that no longer clears the zip, or, with `window`, a verdict written in
 * it. Each goes back to Pending and is submitted again. Never a Danger or an Error.
 */
export async function reverifyTrainingDataScans({
  limit,
  afterId,
  dryRun,
  window,
}: {
  limit: number;
  afterId?: number;
  dryRun: boolean;
  window?: { from: Date; to: Date };
}) {
  const rows = await dbRead.modelFile.findMany({
    where: {
      ...trainingDataOnLiveModelWhere,
      virusScanResult: ScanResultCode.Success,
      ...(afterId !== undefined && { id: { gt: afterId } }),
    },
    select: {
      id: true,
      url: true,
      modelVersionId: true,
      sizeKB: true,
      scannedAt: true,
      rawScanResult: true,
    },
    orderBy: { id: 'asc' },
    take: REVERIFY_BATCH,
  });
  const due: typeof rows = [];
  let lastRead: number | null = null;
  for (const row of rows) {
    if (due.length === limit) break;
    lastRead = row.id;
    const inWindow =
      !!window && !!row.scannedAt && row.scannedAt >= window.from && row.scannedAt < window.to;
    if (inWindow || !storedVerdictHolds(row.rawScanResult)) due.push(row);
  }
  const nextAfterId = rows.length === REVERIFY_BATCH || due.length === limit ? lastRead : null;
  const dueOverCopyLimit = due.filter(
    (row) => row.sizeKB * 1024 > TRAINING_DATA_MAX_SCAN_BYTES
  ).length;
  if (dryRun) return { dryRun, read: rows.length, due: due.length, dueOverCopyLimit, nextAfterId };

  const { claimed, submitted, failed, failedBy } = await resetAndSubmit(
    due.map(({ id, url, modelVersionId, rawScanResult }) => ({
      id,
      url,
      modelVersionId,
      guard: {
        virusScanResult: ScanResultCode.Success,
        rawScanResult: { equals: rawScanResult ?? Prisma.DbNull },
      },
    })),
    'reverify'
  );
  return {
    dryRun,
    read: rows.length,
    due: due.length,
    dueOverCopyLimit,
    page: claimed.length,
    submitted,
    failed,
    failedBy,
    nextAfterId,
  };
}

/**
 * Claimed up front, so a retried or overlapping run skips the rows this one will copy. A row never
 * submitted is claimed only with `neverSubmitted`. `onClaimed` may hold a row back from submission
 * by returning false.
 */
async function claimAndSubmit(
  files: PendingZip[],
  op: CountedOp,
  {
    neverSubmitted,
    onClaimed = async () => true,
    onSubmitted = async () => undefined,
    quietUnreadable = false,
  }: {
    neverSubmitted: boolean;
    onClaimed?: (file: PendingZip) => Promise<boolean>;
    onSubmitted?: (file: PendingZip, outcome: SubmitOutcome) => Promise<void>;
    quietUnreadable?: boolean;
  }
) {
  const claimedIds = new Set(
    (
      await dbWrite.$queryRaw<{ id: number }[]>`
        UPDATE "ModelFile" SET "scanRequestedAt" = now()
        WHERE id = ANY(${files.map((file) => file.id)}::int[])
          AND "type" = 'Training Data'
          AND ("scanRequestedAt" < now() - ${REQUEUE_IN_FLIGHT_MS / 1000} * interval '1 second'
            OR (${neverSubmitted}::boolean AND "scanRequestedAt" IS NULL))
        RETURNING id`
    ).map(({ id }) => id)
  );
  const claimed = files.filter((file) => claimedIds.has(file.id));

  let submitted = 0;
  const failed: number[] = [];
  const failedBy: FailedBy = { unreadable: [], skipped: [], error: [] };
  await limitConcurrency(
    claimed.map((file) => async () => {
      if (!(await onClaimed(file))) return;
      const outcome = await submitTrainingDataScanOutcome(
        { fileId: file.id, modelVersionId: file.modelVersionId, url: file.url },
        op,
        { quietUnreadable }
      );
      if (outcome === 'submitted') {
        submitted++;
        await countFor(healAttemptsKey(file));
      } else {
        failed.push(file.id);
        failedBy[outcome === 'failed' ? 'error' : outcome].push(file.id);
      }
      await onSubmitted(file, outcome);
    }),
    REQUEUE_CONCURRENCY
  );
  return { claimed, submitted, failed, failedBy };
}

/**
 * The `failed` ids by why: `unreadable` is a definite answer that the zip can't be read (the
 * `TrainingDataSourceUnreadable` cases), `skipped` is nothing submitted (a zip too large to copy, or
 * no orchestrator outside production), `error` is anything else, which may be an outage.
 */
type FailedBy = Record<'unreadable' | 'skipped' | 'error', number[]>;

/** Two waves at the copy concurrency. */
export const HEAL_PAGE = 6;
/**
 * Accepted resubmits after the first submit before the self-heal gives the zip up, from any of
 * `SUBMIT_COUNTED_OPS`.
 */
const HEAL_MAX_RESUBMITS = 3;
const HEAL_ATTEMPTS_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * Definite "can't read the zip" answers before it is given up on, counting a clean verdict that could
 * not be confirmed against the object. A transient submit failure never counts.
 */
const HEAL_MAX_UNREADABLE = 24;

/** Per zip, not per file: a file that now holds another zip starts again. */
const zipKey = <Prefix extends string>(prefix: Prefix, file: PendingZip) =>
  `${prefix}:${file.id}:${createHash('sha1').update(file.url).digest('hex').slice(0, 16)}` as const;
const healAttemptsKey = (file: PendingZip) =>
  zipKey(REDIS_KEYS.TRAINING_DATA_SCAN.HEAL_ATTEMPTS, file);
const healUnreadableKey = (file: PendingZip) =>
  zipKey(REDIS_KEYS.TRAINING_DATA_SCAN.HEAL_UNREADABLE, file);
const extractionFailuresKey = (file: PendingZip) =>
  zipKey(REDIS_KEYS.TRAINING_DATA_SCAN.EXTRACTION_FAILURES, file);

type ZipCountKey = ReturnType<
  typeof healAttemptsKey | typeof healUnreadableKey | typeof extractionFailuresKey
>;

async function countFor(key: ZipCountKey) {
  try {
    const count = await takeClusterWindowCount('countHealResubmit', key, HEAL_ATTEMPTS_TTL_SECONDS);
    // takeClusterWindowCount sets the TTL only on a new key; without renewal, a count that grows
    // about every 11 days would lapse before reaching its cap.
    await boundedClusterCall('countHealResubmit', () =>
      redis.expire(key, HEAL_ATTEMPTS_TTL_SECONDS)
    );
    return count;
  } catch {
    // A lost count only delays a give-up.
    return undefined;
  }
}

export const HEAL_OP = 'self-heal';

/** The submit paths whose accepted submits count toward `HEAL_MAX_RESUBMITS`. */
type CountedOp = typeof HEAL_OP | 'requeue' | 'requeue-given-up' | 'reverify';
const SUBMIT_COUNTED_OPS: ReadonlySet<string> = new Set<CountedOp>([
  HEAL_OP,
  'requeue',
  'requeue-given-up',
  'reverify',
]);

const EXTRACTION_MAX_FAILURES = 2;
/**
 * What the scan webhook writes on a zip whose archive could not be listed `EXTRACTION_MAX_FAILURES`
 * times. Not `TRAINING_DATA_SCAN_GAVE_UP`, so the givenUp requeue leaves it alone.
 */
export const TRAINING_DATA_EXTRACTION_GAVE_UP = `The archive could not be listed after ${EXTRACTION_MAX_FAILURES} scans.`;

/** What the scan webhook writes on a zip it refuses. The givenUp requeue leaves it alone. */
export const TRAINING_DATA_REFUSED = "This zip can't be published.";

/**
 * Counts a scan whose clean virus verdict could not be proven because the zip's archive listing
 * failed, once per workflow, and says whether the zip has now failed that many times. A count that
 * can't be kept says no, and the zip stays Pending.
 */
export async function extractionFailedTooOften({
  fileId,
  url,
  workflowId,
}: {
  fileId: number;
  url: string;
  workflowId: string;
}) {
  const key = extractionFailuresKey({ id: fileId, url, modelVersionId: 0 });
  const once = `${REDIS_KEYS.TRAINING_DATA_SCAN.EXTRACTION_FAILURE_COUNTED}:${workflowId}` as const;
  try {
    const first = await boundedClusterCall('countExtractionFailure', () =>
      claimOnce(once, HEAL_ATTEMPTS_TTL_SECONDS)
    );
    const count = first
      ? await countFor(key)
      : Number((await boundedClusterCall('countExtractionFailure', () => redis.get(key))) ?? 0);
    return count !== undefined && count >= EXTRACTION_MAX_FAILURES;
  } catch {
    return false;
  }
}

/**
 * Moves a counted resubmit whose clean verdict could not be confirmed against the object off the
 * resubmit count and onto the unreadable one: it was answered, but by an object that doesn't hold
 * still. Once per workflow, so a callback delivered twice is counted once. A submit `op` that was
 * never counted is left alone.
 */
export async function uncountUnconfirmedResubmit({
  fileId,
  url,
  workflowId,
  op,
}: {
  fileId: number;
  url: string;
  workflowId: string;
  op: unknown;
}) {
  if (typeof op !== 'string' || !SUBMIT_COUNTED_OPS.has(op)) return;
  const zip = { id: fileId, url, modelVersionId: 0 };
  const once = `${REDIS_KEYS.TRAINING_DATA_SCAN.HEAL_TAKEN_BACK}:${workflowId}` as const;
  try {
    if ((await redis.incrBy(once, 1)) !== 1) return;
    await redis.expire(once, HEAL_ATTEMPTS_TTL_SECONDS);
    const accepted = healAttemptsKey(zip);
    if ((await redis.decrBy(accepted, 1)) < 0) await redis.incrBy(accepted, 1);
    // A DECRBY on a missing key creates it with no TTL, so the count would never expire.
    await redis.expire(accepted, HEAL_ATTEMPTS_TTL_SECONDS);
    const unreadable = healUnreadableKey(zip);
    await redis.incrBy(unreadable, 1);
    await redis.expire(unreadable, HEAL_ATTEMPTS_TTL_SECONDS);
  } catch {
    // An uncounted take-back only brings the give-up one resubmit nearer.
  }
}

/**
 * Resubmits Training Data zips that were submitted over an hour ago and still have no verdict,
 * oldest first. A zip that was never submitted is left to the upload paths and the mod requeue.
 * A zip is marked Error after `HEAL_MAX_RESUBMITS` accepted resubmits without a verdict, or after
 * `HEAL_MAX_UNREADABLE` definite answers that it can't be read. Any other failed resubmit (an outage)
 * is not counted: the zip comes back once its claim is an hour old.
 */
export async function healStalledTrainingDataScans() {
  const files = await dbWrite.modelFile.findMany({
    where: {
      ...pendingTrainingDataWhere,
      scanRequestedAt: { not: null, lt: new Date(Date.now() - REQUEUE_IN_FLIGHT_MS) },
    },
    select: { id: true, url: true, modelVersionId: true },
    orderBy: { scanRequestedAt: 'asc' },
    take: HEAL_PAGE,
  });
  if (!files.length) return { picked: 0, submitted: 0, failed: [], gaveUp: [] };

  const gaveUp: number[] = [];
  let unreadableRuns = 0;
  let skippedRuns = 0;
  const { claimed, submitted, failed } = await claimAndSubmit(files, HEAL_OP, {
    neverSubmitted: false,
    quietUnreadable: true,
    onClaimed: async (file) => {
      let accepted: number;
      let unreadable: number;
      try {
        accepted = Number((await redis.get(healAttemptsKey(file))) ?? 0);
        unreadable = Number((await redis.get(healUnreadableKey(file))) ?? 0);
      } catch {
        // Without a count the cap can't be kept; it is tried again once its claim is an hour old.
        return false;
      }
      const reason =
        accepted >= HEAL_MAX_RESUBMITS
          ? `no verdict after ${HEAL_MAX_RESUBMITS} resubmits`
          : unreadable >= HEAL_MAX_UNREADABLE
          ? `source unreadable ${HEAL_MAX_UNREADABLE} times`
          : undefined;
      if (!reason) return true;

      await markTrainingDataScanError(file.id, file.url, TRAINING_DATA_SCAN_GAVE_UP);
      gaveUp.push(file.id);
      logToAxiom({
        type: 'error',
        name: 'training-data-scan-gave-up',
        fileId: file.id,
        reason,
      });
      return false;
    },
    onSubmitted: async (file, outcome) => {
      if (outcome === 'skipped') skippedRuns++;
      if (outcome !== 'unreadable') return;
      unreadableRuns++;
      await countFor(healUnreadableKey(file));
    },
  });
  // Unreadable zips are logged once, when they are given up on; a skipped zip is not an outage.
  const outageRuns = failed.length - unreadableRuns - skippedRuns;
  if (outageRuns > 0)
    logToAxiom({
      type: 'warning',
      name: 'training-data-scan-heal-submit-failed',
      count: outageRuns,
    });
  return { picked: claimed.length, submitted, failed, gaveUp };
}
