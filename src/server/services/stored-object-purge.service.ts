import { deleteEveryVersion, listKeyVersions } from '@civitai/storage/s3-purge-versions';
import type { S3Client } from '@aws-sdk/client-s3';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { trainingDataOnOpenReportSql } from '~/server/services/training-data-restricted.service';
import {
  checkModelFileDeleteTarget,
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
  | 'version-remains';

export type PurgeResult =
  | { outcome: 'purged' | 'already-gone'; locate: 'found' | 'none' }
  | { outcome: 'held' }
  /** The row was restored, moved or is no longer past its 30 days since the run read it. */
  | { outcome: 'row-changed' }
  | { outcome: 'report-only'; wouldDelete: StoredObject[] }
  | { outcome: 'marked'; reason: PurgeMark };

/** The log line written before each delete; the caller sends it to the job log. */
export type DeleteLog = (entry: StoredObject & { fileId: number; versionIds: string[] }) => void;

export const RETRYABLE_MARKS: ReadonlySet<string> = new Set([
  'locate-failed',
  'locate-timeout',
  'b2-failed',
  'r2-failed',
  'moved-during-purge',
  'deregister-failed',
]);
export const isRetryableMark = (reason: string) => RETRYABLE_MARKS.has(reason);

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
 * Where the object may be, in groups that may each hold it at most once: the resolver's answer (either
 * key, and every allowlisted bucket of its store for a key held without one), the same keys in B2, since a file moved there keeps
 * its key, and the url's own place. Null when nothing is known or any place is outside the delete
 * allowlist.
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

/**
 * Whether anything forbids deleting the object now: a sharer that is live, within its 30 days or has
 * no row, or an open report on any version involved. Sharers are the resolver's other file ids and
 * every row whose url is one of `urls`. `row-changed` when the file's own row is gone, has another
 * url or is no longer past its 30 days. A read error is `held`.
 */
export async function readBlocking({
  fileId,
  url,
  otherFileIds,
  otherAttachments = 0,
  urls,
}: {
  fileId: number;
  url: string;
  otherFileIds: number[];
  /** Attachments the resolver holds at the same key; any makes the object shared. */
  otherAttachments?: number;
  urls: string[];
}): Promise<'clear' | 'held' | 'shared' | 'row-changed'> {
  const onOpenReport = trainingDataOnOpenReportSql(Prisma.raw('v."modelVersionId"'));
  try {
    const [row] = await dbWrite.$queryRaw<
      { due: boolean; held: boolean; blocking: number; known: number }[]
    >(Prisma.sql`
      WITH involved AS (
        SELECT mf.id, mf."modelVersionId", mf."deletedAt" FROM "ModelFile" mf
        WHERE mf.id = ${fileId} OR mf.url = ANY(${urls}::text[])
          OR mf.id = ANY(${otherFileIds}::int[])
      )
      SELECT
        EXISTS (
          SELECT 1 FROM "ModelFile" f WHERE f.id = ${fileId} AND f.url = ${url}
            AND f."deletedAt" < now() - ${Prisma.raw(String(GRACE_DAYS))} * interval '1 day'
        ) AS due,
        EXISTS (SELECT 1 FROM involved v WHERE ${onOpenReport}) AS held,
        (SELECT count(*)::int FROM involved v WHERE v.id <> ${fileId} AND (
          v."deletedAt" IS NULL
          OR v."deletedAt" >= now() - make_interval(days => ${Prisma.raw(String(GRACE_DAYS))})
        )) AS blocking,
        (SELECT count(*)::int FROM involved v WHERE v.id = ANY(${otherFileIds}::int[])) AS known
    `);
    if (!row || row.held) return 'held';
    if (!row.due) return 'row-changed';
    if (row.blocking > 0 || otherFileIds.length > row.known || otherAttachments > 0)
      return 'shared';
    // Attachments the resolver has no record of still use the object. "File".url has no index, so
    // this scan runs last, only for an object nothing else blocks.
    const [attached] = await dbWrite.$queryRaw<{ any: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM "File" f WHERE f.url = ANY(${urls}::text[])) AS any`;
    return attached?.any === false ? 'clear' : 'shared';
  } catch (e) {
    logToAxiom({
      name: 'stored-object-purge',
      type: 'error',
      message: 'hold read failed',
      payload: { fileId, error: (e as Error)?.message },
    });
    return 'held';
  }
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
 * Deletes every stored copy of a deleted model file: where the resolver says it is, where its url
 * says it is, and, for a file the resolver places in R2, the same key in B2. Nothing is deleted
 * without a resolver record, and nothing while a sharer, a hold or the delete switch says no. The
 * caller owns the row.
 */
export async function purgeStoredObject({
  fileId,
  url,
  dataPurged,
  deletedHere = false,
  log,
}: {
  fileId: number;
  url: string;
  dataPurged: boolean;
  /** This job deleted the object and read it back clean; only its deregister went unconfirmed. */
  deletedHere?: boolean;
  log: DeleteLog;
}): Promise<PurgeResult> {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.STORAGE_RESOLVER_LOCATE)))
    return { outcome: 'marked', reason: 'needs-locate' };
  const located = await locateStoredObject(fileId);
  if (located.status === 'failed') return { outcome: 'marked', reason: locateFailure(located) };
  // No record means no sharer list, and the recorded url may be stale for a moved file.
  if (located.status === 'none') {
    if (!deletedHere) return { outcome: 'marked', reason: 'no-record' };
    const blocking = await readBlocking({ fileId, url, otherFileIds: [], urls: [url] });
    if (blocking === 'held' || blocking === 'row-changed') return { outcome: blocking };
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE)))
      return { outcome: 'report-only', wouldDelete: [] };
    return { outcome: 'already-gone', locate: 'none' };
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
  };
  const first = await readBlocking(sharers);
  if (first === 'held') return { outcome: 'held' };
  if (first === 'row-changed') return { outcome: 'row-changed' };
  if (first === 'shared') return { outcome: 'marked', reason: 'shared' };

  const lookup = await findObjects(places);
  if ('failed' in lookup) return { outcome: 'marked', reason: lookup.failed };
  const locate = object ? 'found' : 'none';
  if (!lookup.found.length && !dataPurged) return { outcome: 'marked', reason: 'object-not-found' };

  // Off, nothing changes: no object deleted and no row dropped.
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE)))
    return { outcome: 'report-only', wouldDelete: lookup.found.map((f) => f.place) };
  if (!lookup.found.length) return { outcome: 'already-gone', locate };

  // Right before deleting: the location and the holds again, since either may have changed mid-run.
  const again = await locateStoredObject(fileId);
  if (again.status === 'failed') return { outcome: 'marked', reason: locateFailure(again) };
  const moved = locatedObject(again);
  if (!sameLocation(object, moved)) return { outcome: 'marked', reason: 'moved-during-purge' };
  const last = await readBlocking({
    ...sharers,
    otherFileIds: moved?.otherFileIds ?? [],
    otherAttachments: moved?.otherAttachmentCount ?? 0,
  });
  if (last === 'held') return { outcome: 'held' };
  if (last === 'row-changed') return { outcome: 'row-changed' };
  if (last === 'shared') return { outcome: 'marked', reason: 'shared' };

  const failed = await deleteFound(fileId, lookup.found, log);
  if (failed) return { outcome: 'marked', reason: failed };
  return { outcome: 'purged', locate };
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
 * Whether a place a person reports deleting by hand, the place the resolver holds (`located`) and
 * the file's recorded address all hold no version and no delete marker. The entered key must be the
 * recorded key (as written or decoded) or one the resolver holds, since a moved file keeps its key;
 * with no resolver answer, or a key it holds without a bucket, each key is also checked in every
 * allowlisted bucket. `not-allowed` when any place is outside the
 * delete allowlist; `not-checked` when a store could not answer; `key-mismatch` when the entered key
 * is not one of those keys.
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
