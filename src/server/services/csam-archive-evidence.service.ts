import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { Prisma } from '@prisma/client';
import { sql } from 'kysely';
import { archiveQueueState } from '@civitai/db-queries/evidence-archive-queue';
import { EVIDENCE_VERIFIED_KEY } from '@civitai/shared/held-url';
import { dbWrite } from '~/server/db/client';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';
import { setCsamArchiveIncomplete } from '~/server/metrics/csam-archive.metrics';
import type { CsamArchiveIncompleteReason } from '~/server/metrics/csam-archive.metrics';
import type { CsamArchiveObjectKind } from '~/server/services/csam.service-new';
import { getCsamS3Client } from '~/server/services/csam-bucket';
import { GENERATOR_EVIDENCE_VERSION } from '~/server/services/generator-evidence/evidence-meta';

type S3 = Pick<S3Client, 'send'>;

/** The `CsamReport.details` key that marks a report's evidence copy verified. */
export const EVIDENCE_VERIFIED_AT = EVIDENCE_VERIFIED_KEY;

type Candidate = { id: number; type: string };

type ArchiveObjectRow = {
  id: number;
  csamReportId: number;
  kind: CsamArchiveObjectKind;
  key: string;
  etag: string | null;
  entries: number | null;
  namedExpected: number | null;
  namedMissing: number | null;
};

type CheckFailure = Exclude<
  CsamArchiveIncompleteReason,
  'skipped' | 'stale' | 'unsupported' | 'queue_failing'
>;

// Mirrors the `unsupported` filter in getCsamsToArchive: generator evidence, and a generated-image
// report naming no URL. Both stay unarchived, so their users' image-retention hold cannot lift until a
// dedicated archiver for them stamps `archivedAt`.
const UNSUPPORTED_SQL = sql<boolean>`(
  COALESCE(r.details -> 'generatorEvidence' ->> 'version' = ${String(
    GENERATOR_EVIDENCE_VERSION
  )}, false)
  OR (
    r.type::text = 'GeneratedImage'
    AND NOT COALESCE(jsonb_path_exists(r.details, '$.generatedImages[*].blobs[*].url ? (@ != "" && @ != null)'), false)
  )
)`;

/** A sent report not archived after this long is stale, and so is a queue row this old. */
const STALE_HOURS = 6;
// Inlined, never bound: a bound JS number reaches make_interval as int8 (42883).
const STALE_INTERVAL = sql.raw(`make_interval(hours => ${STALE_HOURS})`);

/** Failures that building the archive again can cure. */
const REBUILDABLE = new Set<CheckFailure>(['object_missing', 'entries_mismatch', 'images_missing']);

const MEDIA_KIND: Partial<Record<string, CsamArchiveObjectKind>> = {
  Image: 'images',
  GeneratedImage: 'generatedImages',
  TrainingData: 'trainingData',
};

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
// End-of-central-directory record (22 bytes) plus the longest comment a zip may carry.
const EOCD_SEARCH_BYTES = 22 + 0xffff;

const normalizeEtag = (etag: string | null | undefined) => etag?.replace(/"/g, '') ?? null;

async function readRange(s3: S3, bucket: string, key: string, range: string) {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }));
  const bytes = await res.Body?.transformToByteArray();
  if (!bytes) throw new Error('empty range read');
  return Buffer.from(bytes);
}

/** Total entries in a zip, read from its central directory without downloading the archive. */
export async function readZipEntryCount(s3: S3, bucket: string, key: string) {
  const tail = await readRange(s3, bucket, key, `bytes=-${EOCD_SEARCH_BYTES}`);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const locator = eocd - 20;
  if (locator >= 0 && tail.readUInt32LE(locator) === ZIP64_LOCATOR_SIGNATURE) {
    const offset = Number(tail.readBigUInt64LE(locator + 8));
    const record = await readRange(s3, bucket, key, `bytes=${offset}-${offset + 55}`);
    if (record.length < 40 || record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) return null;
    return Number(record.readBigUInt64LE(32));
  }
  return tail.readUInt16LE(eocd + 10);
}

async function verifyObject(s3: S3, bucket: string, object: ArchiveObjectRow) {
  if (!object.etag) return 'unverifiable' as const;
  let etag: string | null;
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: object.key }));
    etag = normalizeEtag(head.ETag);
  } catch (e) {
    if ((e as { name?: string })?.name === 'NotFound') return 'object_missing' as const;
    throw e;
  }
  if (etag !== normalizeEtag(object.etag)) return 'object_missing' as const;
  if (object.kind === 'base') return null;
  // Every media object is a zip. One the archive did not build (training data) has no recorded
  // count, so it must at least read as a complete, non-empty zip.
  const entries = await readZipEntryCount(s3, bucket, object.key);
  if (object.entries == null) return entries ? null : ('entries_mismatch' as const);
  return entries === object.entries ? null : ('entries_mismatch' as const);
}

const MARKED = Prisma.sql`COALESCE(jsonb_typeof(details) = 'object' AND jsonb_exists(details, ${EVIDENCE_VERIFIED_AT}), false)`;

/** Why a report's evidence cannot be marked verified, or null when every check passed. */
export async function checkReportEvidence(
  s3: S3,
  bucket: string,
  report: Candidate,
  objects: ArchiveObjectRow[]
): Promise<CheckFailure | null> {
  const mediaKind = MEDIA_KIND[report.type];
  if (!mediaKind) return 'unverifiable';
  const latest = (kind: CsamArchiveObjectKind) => objects.find((o) => o.kind === kind);
  const base = latest('base');
  const media = latest(mediaKind);
  if (!base || !media) return 'object_missing';

  if (mediaKind !== 'trainingData') {
    if (!media.namedExpected) return 'unverifiable';
    if (media.namedMissing !== 0) return 'images_missing';
  }
  for (const object of [base, media]) {
    const failure = await verifyObject(s3, bucket, object);
    if (failure) return failure;
  }
  return null;
}

/**
 * Checks every archived report not yet marked verified, marks the ones whose stored evidence
 * passes, and publishes how many reports are in each incomplete state.
 *
 * `rebuild` clears `archivedAt` on a report with a `REBUILDABLE` failure, so the in-app archive
 * builds it again (see `MAX_ARCHIVE_ATTEMPTS`) and it can count as stale until then. Pass false
 * unless the in-app archive is known to be on: the separate archiver may own the report instead.
 */
export async function checkCsamArchiveEvidence({
  s3 = getCsamS3Client(),
  bucket = env.CSAM_BUCKET_NAME as string,
  now = new Date(),
  rebuild = false,
}: { s3?: S3; bucket?: string; now?: Date; rebuild?: boolean } = {}) {
  const counts: Record<CsamArchiveIncompleteReason, number> = {
    skipped: 0,
    stale: 0,
    unsupported: 0,
    queue_failing: 0,
    images_missing: 0,
    object_missing: 0,
    entries_mismatch: 0,
    unverifiable: 0,
    check_error: 0,
  };

  // A queued report waits out the stale window on its row's age, so an archiver that never claims
  // the row (stopped, or wedged on another row) still shows as stale.
  const queueState = archiveQueueState('r', STALE_HOURS * 60);
  const unarchived = sql<boolean>`(r."archivedAt" IS NULL AND r.details ->> 'archiveSkipped' IS NULL)`;
  const {
    rows: [pending],
  } = await sql<{ skipped: number; stale: number; unsupported: number; queue_failing: number }>`
    SELECT
      count(*) FILTER (WHERE r."archivedAt" IS NULL AND r.details ->> 'archiveSkipped' IS NOT NULL)::int AS skipped,
      count(*) FILTER (WHERE ${unarchived} AND ${UNSUPPORTED_SQL})::int AS unsupported,
      count(*) FILTER (
        WHERE ${unarchived} AND NOT ${UNSUPPORTED_SQL}
          AND r."reportSentAt" < now() - ${STALE_INTERVAL}
          AND s.state IS DISTINCT FROM 'queued'
      )::int AS stale,
      count(*) FILTER (WHERE s.state = 'failing')::int AS queue_failing
    FROM "CsamReport" r
    CROSS JOIN LATERAL (SELECT ${queueState} AS state) s
    WHERE r."reportSentAt" IS NOT NULL
  `.execute(kyselyWrite);
  counts.skipped = pending?.skipped ?? 0;
  counts.stale = pending?.stale ?? 0;
  counts.unsupported = pending?.unsupported ?? 0;
  counts.queue_failing = pending?.queue_failing ?? 0;

  // Reports archived before objects were recorded have nothing to check against and are left out.
  const candidates = await dbWrite.$queryRaw<Candidate[]>`
    SELECT c.id, c.type::text AS type
    FROM "CsamReport" c
    WHERE c."reportSentAt" IS NOT NULL
      AND c."archivedAt" IS NOT NULL
      AND c.type <> 'ExternalLink'
      AND NOT ${MARKED}
      AND EXISTS (SELECT 1 FROM "CsamReportArchiveObject" o WHERE o."csamReportId" = c.id)
    ORDER BY c.id
  `;
  const objects = candidates.length
    ? await dbWrite.$queryRaw<ArchiveObjectRow[]>`
        SELECT id, "csamReportId", kind, key, etag, entries, "namedExpected", "namedMissing"
        FROM "CsamReportArchiveObject"
        WHERE "csamReportId" = ANY(${candidates.map((c) => c.id)}::int[])
        ORDER BY "uploadedAt" DESC, id DESC
      `
    : [];

  let verified = 0;
  for (const report of candidates) {
    const stored = objects.filter((o) => o.csamReportId === report.id);
    const newestObject = Math.max(...stored.map((o) => o.id));
    let failure: CheckFailure | null;
    let reopened = false;
    try {
      failure = await checkReportEvidence(s3, bucket, report, stored);
      if (!failure) {
        const marked = await dbWrite.$executeRaw`
          UPDATE "CsamReport"
          SET details = CASE WHEN jsonb_typeof(details) = 'object' THEN details ELSE '{}'::jsonb END
            || jsonb_build_object(${EVIDENCE_VERIFIED_AT}::text, ${now.toISOString()}::text)
          WHERE id = ${report.id} AND NOT ${MARKED}
        `;
        if (marked !== 1) failure = 'check_error';
      } else if (rebuild && REBUILDABLE.has(failure)) {
        // Leaves a stamp set over five minutes after the checked copy was recorded: the in-app archive
        // stamps right after recording its objects, so a later one is the separate archiver's or a
        // person's. A newer object means another copy was stored since.
        reopened =
          (await dbWrite.$executeRaw`
            UPDATE "CsamReport" SET "archivedAt" = NULL
            WHERE id = ${report.id}
              AND NOT ${MARKED}
              AND "archivedAt" < (
                SELECT max(o."uploadedAt") FROM "CsamReportArchiveObject" o
                WHERE o."csamReportId" = ${report.id}
                HAVING max(o.id) = ${newestObject}
              ) + interval '5 minutes'
          `) === 1;
      }
    } catch (e) {
      failure = 'check_error';
    }

    if (failure) counts[failure] += 1;
    else verified += 1;
    logToAxiom({
      name: 'csam-report',
      type: 'info',
      subType: 'archive-evidence-check',
      reportId: report.id,
      reportType: report.type,
      verified: !failure,
      reason: failure ?? undefined,
      message: reopened ? 'archivedAt cleared' : undefined,
    });
  }

  setCsamArchiveIncomplete(counts, now);
  return { checked: candidates.length, verified, counts };
}
