import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  V3_CLICKHOUSE_TABLE,
  deleteExpiredV3Batch,
  deleteV3SubjectBatch,
  erasedV3SubjectPage,
  v3StoreApplied,
  v3SubjectPage,
} from '@civitai/db-queries/v3-shadow';

/** How long V3 predictions live in label_store; the ClickHouse table's TTL matches. */
const V3_RETENTION_DAYS = 180;
/** Erasures are read from this long before the last success; a ClickHouse delete is idempotent. */
const V3_ERASURE_OVERLAP_DAYS = 2;
/** A gap between successful runs longer than this fails the job. */
const V3_MAX_GAP_HOURS = 48;
const DAY_MS = 24 * 60 * 60 * 1000;
// Each subject on a page runs the full allow-list in one statement, so pages stay small.
const ALLOW_PAGE = 500;

export type V3Subject = { subjectType: string; subjectId: string };

/**
 * The ClickHouse delete of these subjects' V3 rows. Two parallel Array(String) params zipped in SQL, not one
 * Array(Tuple): that needs the client's TupleParam, which fails `instanceof` when the shared client comes from
 * another bundle's copy of the package.
 */
export function v3ClickHouseSubjectDelete(subjects: V3Subject[]) {
  return {
    query: `DELETE FROM ${V3_CLICKHOUSE_TABLE} WHERE (subjectType, subjectId) IN (
      SELECT arrayJoin(arrayZip({subjectTypes:Array(String)}, {subjectIds:Array(String)})))`,
    query_params: {
      subjectTypes: subjects.map((s) => s.subjectType),
      subjectIds: subjects.map((s) => s.subjectId),
    },
  };
}

export type V3SweepDeps = {
  db: Kysely<DB>;
  /** Deletes these subjects' rows from the V3 ClickHouse table. */
  deleteClickHouse: (subjects: V3Subject[]) => Promise<void>;
  lastSuccess: () => Promise<Date | null>;
  /** When the sweep first ran against an applied store: stored on the first call, then returned as stored. */
  firstRun: (now: Date) => Promise<Date>;
  recordSuccess: (at: Date) => Promise<void>;
  now: () => Date;
  /** Subjects per page; tests set it small to cross pages. */
  pageSize?: number;
};

/**
 * Deletes V3 shadow predictions, in label_store and ClickHouse, for subjects no longer routed to general or
 * erased with their owner, and label_store rows past retention. Every statement is bounded; each loop runs until
 * its pages are empty. Throws, after doing the work, when the previous success is too old for the erasure window
 * to have covered the gap.
 */
export async function sweepV3Shadow(deps: V3SweepDeps) {
  const { db, pageSize = ALLOW_PAGE } = deps;
  if (!(await v3StoreApplied(db))) return { restricted: 0, expired: 0, erased: 0 };
  const now = deps.now();
  // With no success yet, the gap runs from the first attempt: a sweep that failed from the start still
  // reaches back over every erasure since producers could write.
  const lastSuccess = await deps.lastSuccess();
  const last = lastSuccess ?? (await deps.firstRun(now));

  let restricted = 0;
  for (let after = '0'; ; ) {
    const page = await v3SubjectPage(db, after, pageSize);
    if (!page.length) break;
    after = page[page.length - 1].id;
    // Anything but 'general', unknown values included, leaves the general store.
    const refused = page
      .filter((s) => s.route !== 'general')
      .map(({ subjectType, subjectId }) => ({ subjectType, subjectId }));
    if (!refused.length) continue;
    // ClickHouse first: until label_store lets go, the next run finds the subject again.
    await deps.deleteClickHouse(refused);
    for (const [subjectType, ids] of groupIds(refused))
      while (true) {
        const n = await deleteV3SubjectBatch(db, subjectType, ids);
        restricted += n;
        if (n === 0) break;
      }
  }

  let expired = 0;
  const before = new Date(now.getTime() - V3_RETENTION_DAYS * DAY_MS);
  while (true) {
    const n = await deleteExpiredV3Batch(db, before);
    expired += n;
    if (n === 0) break;
  }

  // Reaches back over any gap, so nothing is missed; the gap still fails the run below. Until a run succeeds, every
  // erasure is read: producers may have written before the sweep's first attempt.
  const since = lastSuccess
    ? new Date(lastSuccess.getTime() - V3_ERASURE_OVERLAP_DAYS * DAY_MS)
    : new Date(0);
  let erased = 0;
  for (let after: V3Subject = { subjectType: '', subjectId: '' }; ; ) {
    const page = await erasedV3SubjectPage(db, since, after, pageSize);
    if (!page.length) break;
    after = page[page.length - 1];
    await deps.deleteClickHouse(page);
    erased += page.length;
  }

  await deps.recordSuccess(now);
  if (now.getTime() - last.getTime() > V3_MAX_GAP_HOURS * 60 * 60 * 1000)
    throw new Error(
      `V3 shadow sweep: last success (or first attempt) ${last.toISOString()} is over ${V3_MAX_GAP_HOURS}h ago; erasures were swept from ${since.toISOString()}`
    );
  return { restricted, expired, erased };
}

function groupIds(subjects: V3Subject[]) {
  const byType = new Map<string, string[]>();
  for (const s of subjects) {
    const ids = byType.get(s.subjectType);
    if (ids) ids.push(s.subjectId);
    else byType.set(s.subjectType, [s.subjectId]);
  }
  return byType;
}
