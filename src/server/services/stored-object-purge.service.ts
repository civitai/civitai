import { isOrchestratorUrl } from '~/server/common/constants';
import { deleteEveryVersion, listKeyVersions } from '@civitai/storage/s3-purge-versions';
import type { S3Client } from '@aws-sdk/client-s3';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { trainingDataOnOpenReportSql } from '~/server/services/training-data-restricted.service';
import {
  checkModelFileDeleteTarget,
  copyToQuarantine,
  getB2S3Client,
  getS3Client,
  getUploadBucket,
  headObject,
  modelFileBucketsByStore,
  modelFileUrlsFor,
  resolveModelFileDeleteTarget,
} from '~/utils/s3-utils';
import {
  locateStoredObject,
  type LocatedObject,
  type LocateResult,
} from '~/utils/storage-resolver';

const GRACE_DAYS = 30;
/** Days after a run ends that its dataset is purged: the 30-day grace less the quarantine window and a margin. */
export const TRAINING_PURGE_DAYS = 23;
/** The largest object one CopyObject can copy on B2. */
export const COPY_OBJECT_MAX_BYTES = 5 * 1024 ** 3;

export type StoredObject = { backend: 'b2' | 'default'; bucket: string; key: string };

export type PurgeMark =
  | 'needs-locate'
  | 'locate-failed'
  | 'locate-timeout'
  | 'no-record'
  | 'not-allowed'
  | 'shared'
  | 'object-not-found'
  | 'bucket-unknown'
  | 'b2-failed'
  | 'r2-failed'
  | 'moved-during-purge'
  | 'location-ambiguous'
  | 'version-remains'
  | 'r2-no-quarantine'
  | 'orchestrator-hosted'
  | 'quarantine-copy-failed'
  | 'quarantine-verify-failed'
  /** Over the size one CopyObject can copy, so kept rather than deleted without a copy. */
  | 'skipped-oversize-no-copy';

/** The rows that may share the object, for the group mark. */
export type Involved = { otherFileIds: number[]; urls: string[] };

export type PurgeResult =
  | {
      outcome: 'purged' | 'already-gone';
      locate: 'found' | 'none';
      involved: Involved;
    }
  | { outcome: 'held' }
  /** The row was restored, moved or is no longer due since the run read it. */
  | { outcome: 'row-changed' }
  /** `oversizeBytes`: the total size of the places a quarantine copy would refuse as too large. */
  | { outcome: 'report-only'; wouldDelete: StoredObject[]; oversizeBytes?: number }
  /** `sharer` is the lowest-id row that blocked a `shared` mark, of any type, if the main database has one. */
  | { outcome: 'marked'; reason: PurgeMark; liveSharer?: number; sharer?: number; bytes?: number };

/** Where quarantine copies go, and the one client that heads and copies into it. */
export type Quarantine = { client: S3Client; bucket: string };

/** The log line written before each delete; the caller sends it to the job log. */
export type DeleteLog = (entry: StoredObject & { fileId: number; versionIds: string[] }) => void;

/** Marks only the training purge writes. The deleted-file purge copies nothing, so it takes a row
 * marked only with one of these and starts its own attempt count. */
export const QUARANTINE_MARKS: readonly PurgeMark[] = [
  'r2-no-quarantine',
  'quarantine-copy-failed',
  'quarantine-verify-failed',
  'skipped-oversize-no-copy',
];
export const RETRYABLE_MARKS: ReadonlySet<string> = new Set([
  'locate-failed',
  'locate-timeout',
  'b2-failed',
  'r2-failed',
  'moved-during-purge',
  'deregister-failed',
  'quarantine-copy-failed',
]);
export const isRetryableMark = (reason: string) => RETRYABLE_MARKS.has(reason);
export const MAX_PURGE_ATTEMPTS = 5;

/** Merges `patch` into the row's metadata. Every write drops `heldAsOf`, so a hold lasts only until
 * the next result; a hold's own patch sets it again. */
export const mergeMetadata = (id: number, patch: Record<string, unknown>) =>
  dbWrite.$executeRaw`
    UPDATE "ModelFile"
    SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'heldAsOf') || ${JSON.stringify(patch)}::jsonb
    WHERE id = ${id}`;

/** Marks the row with `reason`, or `retries-exhausted` past the last retry; returns the mark written. */
export async function writeMark(row: { id: number; purgeAttempts: number | null }, reason: string) {
  const attempts = (row.purgeAttempts ?? 0) + 1;
  const final =
    isRetryableMark(reason) && attempts > MAX_PURGE_ATTEMPTS ? 'retries-exhausted' : reason;
  await mergeMetadata(row.id, {
    purgeSkippedAt: new Date().toISOString(),
    purgeSkipReason: final,
    purgeAttempts: attempts,
  });
  return final;
}

/**
 * When a row may be purged (`self`) and when another row sharing its object no longer needs it
 * (`sharerDone`). Both are predicates over a "ModelFile" alias `f`.
 */
export type DueRule = { self: Prisma.Sql; sharerDone: Prisma.Sql };

const deletedDue = Prisma.sql`f."deletedAt" < now() - make_interval(days => ${Prisma.raw(
  String(GRACE_DAYS)
)})`;
// Only a dataset row is trusted to no longer need its object once purged; a weights row is not.
const purgedDataset = Prisma.sql`(f.type = 'Training Data' AND f."dataPurged" IS TRUE)`;

export const DELETED_DUE: DueRule = {
  self: deletedDue,
  sharerDone: Prisma.sql`(${deletedDue} OR ${purgedDataset})`,
};

// Cast only text shaped like an ISO date that Postgres also accepts (PG16+), so a bad value (Feb 30,
// year 0) reads as no date instead of failing the query, and a word such as 'epoch' never casts.
const ISO_TIMESTAMP = String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$`;
const safeTimestamp = (text: Prisma.Sql) =>
  Prisma.sql`(CASE WHEN ${text} ~ ${ISO_TIMESTAMP} AND pg_input_is_valid(${text}, 'timestamptz')
    THEN (${text})::timestamptz END)`;

const trainingResults = Prisma.sql`f.metadata -> 'trainingResults'`;

/** When the run behind dataset `f` of version `mv` ended: its result, its job, its last event, else the version's creation. */
export const trainingClockSql = Prisma.sql`COALESCE(
  ${safeTimestamp(Prisma.sql`${trainingResults} ->> 'completedAt'`)},
  ${safeTimestamp(Prisma.sql`${trainingResults} ->> 'end_time'`)},
  (SELECT max(${safeTimestamp(Prisma.sql`h ->> 'time'`)}) FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(${trainingResults} -> 'history') = 'array'
      THEN ${trainingResults} -> 'history' ELSE '[]'::jsonb END) h),
  mv."createdAt")`;

/**
 * Whether dataset row `f` is due for the training purge: not public, not already purged, not marked
 * (a retryable mark comes back after a day), of a trained version on no open report, and its run
 * ended over TRAINING_PURGE_DAYS ago.
 * A Paused run is held for moderator review and keeps its dataset until it is resolved.
 */
export const trainingDueSql = Prisma.sql`(f.type = 'Training Data'
  AND f."dataPurged" IS NOT TRUE
  AND f.visibility != 'Public'
  AND NOT (COALESCE(f.metadata, '{}'::jsonb) ? 'purgeSkip')
  AND (NOT (COALESCE(f.metadata, '{}'::jsonb) ? 'purgeSkippedAt') OR (
    f.metadata ->> 'purgeSkipReason' = ANY(${[...RETRYABLE_MARKS]}::text[])
    AND ${safeTimestamp(Prisma.sql`f.metadata ->> 'purgeSkippedAt'`)} < now() - interval '1 day'))
  AND EXISTS (
    SELECT 1 FROM "ModelVersion" mv
    WHERE mv.id = f."modelVersionId"
      AND mv."uploadType" = 'Trained'
      AND mv."trainingStatus" IN ('InReview', 'Approved', 'Failed', 'Denied')
      AND NOT ${trainingDataOnOpenReportSql(Prisma.raw('mv.id'))}
      AND ${trainingClockSql} < now() - make_interval(days => ${Prisma.raw(
  String(TRAINING_PURGE_DAYS)
)})))`;

export const TRAINING_DUE: DueRule = {
  self: trainingDueSql,
  sharerDone: Prisma.sql`(${DELETED_DUE.sharerDone} OR ${trainingDueSql})`,
};

const clientFor = (backend: StoredObject['backend']): S3Client =>
  backend === 'b2' ? getB2S3Client() : getS3Client();

const storeName = (backend: StoredObject['backend']) => (backend === 'b2' ? 'b2' : 'r2');

const sameObject = (a: StoredObject, b: StoredObject) =>
  a.backend === b.backend && a.bucket === b.bucket && a.key === b.key;

const sameLocation = (a: LocatedObject | null, b: LocatedObject | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.backend === b.backend &&
    a.bucket === b.bucket &&
    a.key === b.key &&
    a.altKey === b.altKey);

/**
 * Places the object may be, grouped so each group holds it at most once. B2 is searched for the same
 * keys because a file moved there keeps its key. Null when nothing is known or a place is outside the
 * delete allowlist.
 */
function candidatesFor(url: string, located: LocatedObject | null): StoredObject[][] | null {
  const fromUrl = resolveModelFileDeleteTarget(url);
  const urlPlace: StoredObject | null = fromUrl.ok
    ? { backend: fromUrl.backend, bucket: fromUrl.bucket, key: fromUrl.key }
    : null;
  const source = located ?? (urlPlace && { ...urlPlace, altKey: null });
  if (!source) return null;

  const keys =
    source.altKey && source.altKey !== source.key ? [source.key, source.altKey] : [source.key];
  const buckets = source.bucket ? [source.bucket] : modelFileBucketsByStore()[source.backend];
  const groups: StoredObject[][] = [
    buckets.flatMap((bucket) => keys.map((key) => ({ backend: source.backend, bucket, key }))),
  ];
  if (source.backend === 'default')
    groups.push(
      keys.map((key) => ({ backend: 'b2' as const, bucket: getUploadBucket('b2'), key }))
    );
  if (urlPlace) groups.push([urlPlace]);

  const seen: StoredObject[] = [];
  const unique = groups
    .map((group) =>
      group.filter((p) => {
        if (seen.some((q) => sameObject(p, q))) return false;
        seen.push(p);
        return true;
      })
    )
    .filter((group) => group.length);
  if (seen.some((p) => !checkModelFileDeleteTarget(p).ok)) return null;
  return unique;
}

/**
 * Every url a row could record for the keys of a set of places, in every allowlisted bucket of both
 * stores, and the file's own url, for the sharer read: another file may record the same key in a
 * bucket the object is not in now.
 */
export const urlsOf = (url: string, groups: StoredObject[][]) => {
  const buckets = modelFileBucketsByStore();
  const keys = new Set(groups.flat().map((p) => p.key));
  const places = [...keys].flatMap((key) =>
    (['b2', 'default'] as const).flatMap((backend) =>
      buckets[backend].map((bucket) => ({ backend, bucket, key }))
    )
  );
  return [...new Set([url, ...places.flatMap(modelFileUrlsFor)])];
};

/** The urls a file's recorded address and resolver location name, for a hold read with no delete. */
export const recordedUrls = (url: string, located: LocatedObject | null) =>
  urlsOf(url, candidatesFor(url, located) ?? []);

type Found = { place: StoredObject; versionIds: string[] };

/**
 * What each place holds; `failed` names the first store that could not answer, or
 * `location-ambiguous` when one group holds the object in more than one place.
 */
async function findObjects(
  groups: StoredObject[][]
): Promise<{ found: Found[] } | { failed: PurgeMark }> {
  const found: Found[] = [];
  for (const group of groups) {
    const inGroup: Found[] = [];
    for (const place of group) {
      if (place.backend === 'b2') {
        const versionIds = await listKeyVersions(getB2S3Client(), place.bucket, place.key).catch(
          () => null
        );
        if (!versionIds) return { failed: 'b2-failed' };
        if (versionIds.length) inGroup.push({ place, versionIds });
      } else {
        const head = await headObject(place.bucket, place.key, getS3Client());
        if (head.status === 'unknown') return { failed: 'r2-failed' };
        if (head.status === 'present') inGroup.push({ place, versionIds: [] });
      }
    }
    if (inGroup.length > 1) return { failed: 'location-ambiguous' };
    found.push(...inGroup);
  }
  return { found };
}

type BlockingArgs = {
  fileId: number;
  url: string;
  otherFileIds: number[];
  /** Attachments the resolver holds at the same key; any makes the object shared. */
  otherAttachments?: number;
  urls: string[];
  due?: DueRule;
};
export type Blocking = 'clear' | 'held' | 'shared' | 'row-changed';
type BlockingDetail = { status: Blocking; liveSharer?: number; sharer?: number };

/**
 * Whether anything forbids deleting the object now: a sharer that `due` does not call done or that
 * has no row, or an open report on any version involved. Sharers are the resolver's other file ids
 * and every row whose url is one of `urls`. `row-changed` when the file's own row is gone, has
 * another url or is no longer due. A read error is `held`. When shared, `sharer` names the lowest-id
 * blocking row of any type, and `liveSharer` a live row of another type than Training Data, if any:
 * that one blocks for as long as it stays live.
 */
export async function readBlockingDetail({
  fileId,
  url,
  otherFileIds,
  otherAttachments = 0,
  urls,
  due = DELETED_DUE,
}: BlockingArgs): Promise<BlockingDetail> {
  const onOpenReport = trainingDataOnOpenReportSql(Prisma.raw('v."modelVersionId"'));
  try {
    const [row] = await dbWrite.$queryRaw<
      {
        due: boolean;
        held: boolean;
        blocking: number;
        known: number;
        liveSharer: number | null;
        sharer: number | null;
      }[]
    >(Prisma.sql`
      WITH involved AS (
        SELECT mf.id, mf."modelVersionId" FROM "ModelFile" mf
        WHERE mf.id = ${fileId} OR mf.url = ANY(${urls}::text[])
          OR mf.id = ANY(${otherFileIds}::int[])
      ),
      blockers AS (
        SELECT f.id, f.type, f."deletedAt" FROM involved v JOIN "ModelFile" f ON f.id = v.id
        WHERE f.id <> ${fileId} AND NOT COALESCE(${due.sharerDone}, false)
      )
      SELECT
        EXISTS (
          SELECT 1 FROM "ModelFile" f WHERE f.id = ${fileId} AND f.url = ${url} AND ${due.self}
        ) AS due,
        EXISTS (SELECT 1 FROM involved v WHERE ${onOpenReport}) AS held,
        (SELECT count(*)::int FROM blockers) AS blocking,
        (SELECT min(b.id) FROM blockers b
          WHERE b."deletedAt" IS NULL AND b.type <> 'Training Data') AS "liveSharer",
        (SELECT min(b.id) FROM blockers b) AS sharer,
        (SELECT count(*)::int FROM involved v WHERE v.id = ANY(${otherFileIds}::int[])) AS known
    `);
    if (!row || row.held) return { status: 'held' };
    if (!row.due) return { status: 'row-changed' };
    if (row.blocking > 0 || otherFileIds.length > row.known || otherAttachments > 0)
      return {
        status: 'shared',
        liveSharer: row.liveSharer ?? undefined,
        sharer: row.sharer ?? undefined,
      };
    // Attachments the resolver has no record of still use the object. "File".url has no index, so
    // this scan runs last, only for an object nothing else blocks.
    const [attached] = await dbWrite.$queryRaw<{ any: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM "File" f WHERE f.url = ANY(${urls}::text[])) AS any`;
    return { status: attached?.any === false ? 'clear' : 'shared' };
  } catch (e) {
    logToAxiom({
      name: 'stored-object-purge',
      type: 'error',
      message: 'hold read failed',
      payload: { fileId, error: (e as Error)?.message },
    });
    return { status: 'held' };
  }
}

export const readBlocking = async (args: BlockingArgs): Promise<Blocking> =>
  (await readBlockingDetail(args)).status;

/**
 * After a purge: sets `dataPurged` on the row and on every sharer that `due` calls done that is a
 * dataset, and records the purge on a done sharer of any other type, so its own pass drops it
 * without trusting the flag on a weights row.
 */
export const markGroupPurged = (fileId: number, involved: Involved, due: DueRule) =>
  dbWrite.$executeRaw`
    UPDATE "ModelFile" f SET
      "dataPurged" = f."dataPurged" OR f.type = 'Training Data',
      metadata = CASE WHEN f.type = 'Training Data' THEN f.metadata
        ELSE COALESCE(f.metadata, '{}'::jsonb) || jsonb_build_object('purgedWithFile', ${fileId}::int)
        END
    WHERE f.id = ${fileId} OR (
      (f.id = ANY(${involved.otherFileIds}::int[]) OR f.url = ANY(${involved.urls}::text[]))
      AND COALESCE(${due.sharerDone}, false))`;

/** The total size of the places one CopyObject cannot copy, or null when a size cannot be read. */
async function oversizeBytes(found: Found[], quarantine: Quarantine): Promise<number | null> {
  let bytes = 0;
  for (const { place } of found) {
    const head = await headObject(place.bucket, place.key, quarantine.client);
    if (head.status !== 'present' || typeof head.size !== 'number') return null;
    if (head.size > COPY_OBJECT_MAX_BYTES) bytes += head.size;
  }
  return bytes;
}

/**
 * Copies each place's current version into quarantine before the delete. B2 only. An object one
 * CopyObject cannot copy stops the purge before any copy: it is kept, never deleted without a copy.
 */
async function copyFound(
  found: Found[],
  quarantine: Quarantine
): Promise<{ failed: PurgeMark; bytes?: number } | null> {
  if (found.some(({ place }) => place.backend !== 'b2')) return { failed: 'r2-no-quarantine' };
  const bytes = await oversizeBytes(found, quarantine);
  if (bytes === null) return { failed: 'quarantine-copy-failed' };
  if (bytes) return { failed: 'skipped-oversize-no-copy', bytes };
  for (const { place } of found) {
    const copy = await copyToQuarantine({
      s3: quarantine.client,
      sourceBucket: place.bucket,
      key: place.key,
      quarantineBucket: quarantine.bucket,
    });
    if (!copy.ok)
      return {
        failed:
          copy.reason === 'copy-failed' ? 'quarantine-copy-failed' : 'quarantine-verify-failed',
      };
  }
  return null;
}

/** Deletes every version at each place, then reads each place back. */
async function deleteFound(
  fileId: number,
  found: Found[],
  log: DeleteLog
): Promise<PurgeMark | null> {
  for (const { place, versionIds } of found) {
    log({ fileId, ...place, versionIds });
    const result = await deleteEveryVersion({
      client: clientFor(place.backend),
      bucket: place.bucket,
      key: place.key,
    });
    if ('error' in result) return `${storeName(place.backend)}-failed`;
    if (result.remaining > 0) return 'version-remains';
    const after = await findObjects([[place]]);
    if ('failed' in after) return after.failed;
    if (after.found.length) return 'version-remains';
  }
  return null;
}

const locateFailure = (located: { timedOut?: boolean }): PurgeMark =>
  located.timedOut ? 'locate-timeout' : 'locate-failed';

const locatedObject = (located: LocateResult) =>
  located.status === 'found' ? located.object : null;

/**
 * Deletes every stored copy of a due model file: where the resolver says it is, where its url
 * says it is, and, for a file the resolver places in R2, the same key in B2. Nothing is deleted
 * without a resolver record, and nothing while a sharer, a hold or the delete switch says no. With
 * `quarantine`, each copy is first copied there. The caller owns the row.
 */
export async function purgeStoredObject({
  fileId,
  url,
  dataPurged,
  deletedHere = false,
  due = DELETED_DUE,
  deleteEnabled,
  quarantine,
  log,
}: {
  fileId: number;
  url: string;
  dataPurged: boolean;
  /** This job deleted the object and read it back clean; only its deregister went unconfirmed. */
  deletedHere?: boolean;
  due?: DueRule;
  /** Whether to delete; without it, the deleted-file purge switch decides. */
  deleteEnabled?: boolean;
  quarantine?: Quarantine;
  log: DeleteLog;
}): Promise<PurgeResult> {
  const deletesOn = async () =>
    deleteEnabled ?? (await isFlipt(FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE));
  const none: Involved = { otherFileIds: [], urls: [url] };
  // The orchestrator's own store: neither bucket list reaches it.
  if (isOrchestratorUrl(url)) return { outcome: 'marked', reason: 'orchestrator-hosted' };
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.STORAGE_RESOLVER_LOCATE)))
    return { outcome: 'marked', reason: 'needs-locate' };
  const located = await locateStoredObject(fileId);
  if (located.status === 'failed') return { outcome: 'marked', reason: locateFailure(located) };
  // No record means no sharer list, and the recorded url may be stale for a moved file.
  if (located.status === 'none') {
    if (!deletedHere) return { outcome: 'marked', reason: 'no-record' };
    const blocking = await readBlocking({ ...none, fileId, url, due });
    if (blocking === 'held' || blocking === 'row-changed') return { outcome: blocking };
    if (!(await deletesOn())) return { outcome: 'report-only', wouldDelete: [] };
    return { outcome: 'already-gone', locate: 'none', involved: none };
  }
  const object = locatedObject(located);
  // A recorded address the delete allowlist cannot place may hold a copy nobody would be told of.
  if (!resolveModelFileDeleteTarget(url).ok) return { outcome: 'marked', reason: 'not-allowed' };
  // The resolver keeps no bucket for an R2 key, and the buckets it may be in are not all known.
  if (object && !object.bucket) return { outcome: 'marked', reason: 'bucket-unknown' };
  const places = candidatesFor(url, object);
  if (!places) return { outcome: 'marked', reason: 'not-allowed' };

  const sharers = {
    fileId,
    url,
    otherFileIds: object?.otherFileIds ?? [],
    otherAttachments: object?.otherAttachmentCount ?? 0,
    urls: urlsOf(url, places),
    due,
  };
  const blocked = (read: BlockingDetail): PurgeResult | null => {
    if (read.status === 'held' || read.status === 'row-changed') return { outcome: read.status };
    if (read.status === 'shared')
      return {
        outcome: 'marked',
        reason: 'shared',
        liveSharer: read.liveSharer,
        sharer: read.sharer,
      };
    return null;
  };
  const first = blocked(await readBlockingDetail(sharers));
  if (first) return first;

  const lookup = await findObjects(places);
  if ('failed' in lookup) return { outcome: 'marked', reason: lookup.failed };
  const locate = object ? 'found' : 'none';
  if (!lookup.found.length && !dataPurged) return { outcome: 'marked', reason: 'object-not-found' };

  // Off, nothing changes: no object deleted and no row dropped.
  if (!(await deletesOn())) {
    const wouldDelete = lookup.found.map((f) => f.place);
    const b2Only = lookup.found.every(({ place }) => place.backend === 'b2');
    const bytes = quarantine && b2Only ? await oversizeBytes(lookup.found, quarantine) : null;
    return { outcome: 'report-only', wouldDelete, ...(bytes ? { oversizeBytes: bytes } : {}) };
  }
  const involved: Involved = { otherFileIds: sharers.otherFileIds, urls: sharers.urls };
  if (!lookup.found.length) return { outcome: 'already-gone', locate, involved };

  if (quarantine) {
    const refused = await copyFound(lookup.found, quarantine);
    if (refused) return { outcome: 'marked', reason: refused.failed, bytes: refused.bytes };
  }
  // Right before deleting: the location and the holds again, since either may have changed mid-run (a
  // large copy takes minutes).
  const again = await locateStoredObject(fileId);
  if (again.status === 'failed') return { outcome: 'marked', reason: locateFailure(again) };
  const moved = locatedObject(again);
  if (!sameLocation(object, moved)) return { outcome: 'marked', reason: 'moved-during-purge' };
  const last = blocked(
    await readBlockingDetail({
      ...sharers,
      otherFileIds: moved?.otherFileIds ?? [],
      otherAttachments: moved?.otherAttachmentCount ?? 0,
    })
  );
  if (last) return last;

  const failed = await deleteFound(fileId, lookup.found, log);
  if (failed) return { outcome: 'marked', reason: failed };
  return {
    outcome: 'purged',
    locate,
    involved: { ...involved, otherFileIds: moved?.otherFileIds ?? [] },
  };
}

/** A url's key as written and percent-decoded: a store may hold the object under either. */
const keyForms = (key: string) => {
  try {
    return [...new Set([key, decodeURIComponent(key)])];
  } catch {
    return [key];
  }
};

/**
 * Whether the place a person deleted by hand, the resolver's place and the recorded address all hold no
 * version and no delete marker. The entered key must already be known for the file, since a moved file
 * keeps its key; with no bucket known, every allowlisted bucket is searched as well.
 */
export async function confirmPlacesEmpty(
  url: string,
  entered: StoredObject,
  located: LocatedObject | null
): Promise<'empty' | 'not-empty' | 'not-allowed' | 'not-checked' | 'key-mismatch'> {
  if (!checkModelFileDeleteTarget(entered).ok) return 'not-allowed';
  const recordedTarget = resolveModelFileDeleteTarget(url);
  const groups = candidatesFor(url, located);
  if (!groups || (located && !recordedTarget.ok)) return 'not-allowed';
  const recordedKeys = recordedTarget.ok ? keyForms(recordedTarget.key) : [];
  const knownKeys = [...recordedKeys, located?.key, located?.altKey];
  if (!knownKeys.includes(entered.key)) return 'key-mismatch';

  const places: StoredObject[] = [entered];
  const add = (p: StoredObject) => {
    if (!places.some((q) => sameObject(p, q))) places.push(p);
  };
  groups.flat().forEach(add);
  if (!located || !located.bucket) {
    const buckets = modelFileBucketsByStore();
    const keys = [entered.key, ...recordedKeys, located?.key, located?.altKey];
    for (const key of new Set(keys.filter((k): k is string => !!k)))
      for (const backend of ['b2', 'default'] as const)
        for (const bucket of buckets[backend]) add({ backend, bucket, key });
  }
  const lookup = await findObjects(places.map((p) => [p]));
  if ('failed' in lookup) return 'not-checked';
  return lookup.found.length ? 'not-empty' : 'empty';
}
