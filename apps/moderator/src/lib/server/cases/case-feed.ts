import { sql } from 'kysely';
import { logToAxiom } from '../axiom';
import { takePage } from '../keyset-page';
import { NO_STORE } from '../request-meta';
import { casesDb, type CasesDb } from './cases.db';
import { IMPORTED_TEXT, shownEntity, showsStoredText } from './cases-tables';
import { caseDataBlocked, casesStoreMessage } from './cases.service';
import { createIntakeRateLimit, IntakeRateLimitedError } from './intake-rate-limit';

// Full precision: a millisecond cursor skips or repeats rows that share a millisecond.
const US_TEXT = (col: string) =>
  sql<string>`to_char(${sql.ref(col)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export type FeedCursor = { since: string; after: string };

export type FeedQuery = {
  since?: string;
  after?: string;
  undecided?: boolean;
  state?: string;
  limit: number;
};

type FeedRow = {
  public_ref: string;
  process_key: string;
  state: string;
  is_test: boolean;
  source: string;
  imported: boolean;
  minor_flag: boolean;
  received_at: Date;
  warn_at: Date | null;
  due_at: Date | null;
  decided_at: Date | null;
  restore_earliest_at: Date | null;
  restore_latest_at: Date | null;
  updated_at: string;
  decision: string | null;
};

const selectCases = () => sql`
  SELECT v.public_ref, v.process_key, v.state, v.is_test, v.source, v.imported, v.minor_flag,
         v.received_at, v.warn_at, v.due_at, v.decided_at, v.restore_earliest_at, v.restore_latest_at,
         ${US_TEXT('v.updated_at')} AS updated_at, c.decision
  FROM case_feed_v v
  LEFT JOIN case_record c ON c.id = v.id`;

/**
 * The feed's credential carries no `cases.pii`, so it reads as a reader without it: an imported case's
 * state and process key as `IMPORTED_TEXT`, no target links, and only a known entity type.
 */
const FEED_PII = false;
const shownCase = (r: FeedRow): FeedRow =>
  showsStoredText(r.source, FEED_PII)
    ? r
    : { ...r, process_key: IMPORTED_TEXT.process, state: IMPORTED_TEXT.state };

/** Cases changed at or after `since`, oldest first; `after` resumes inside one timestamp. */
export async function caseFeed(q: FeedQuery, db: CasesDb = casesDb()) {
  const where = [sql`true`];
  if (q.since && q.after)
    where.push(sql`(v.updated_at, v.public_ref) > (${q.since}::timestamptz, ${q.after})`);
  else if (q.since) where.push(sql`v.updated_at >= ${q.since}::timestamptz`);
  if (q.undecided) where.push(sql`v.decided_at IS NULL`);
  // Matches only states a reader without `cases.pii` sees as stored, so it can't probe an import's text.
  if (q.state) where.push(sql`v.state = ${q.state} AND v.source <> 'import'`);

  const { rows } = await sql<FeedRow>`${selectCases()}
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY v.updated_at, v.public_ref
    LIMIT ${q.limit + 1}`.execute(db);
  return takePage(
    rows.map(shownCase),
    q.limit,
    (r): FeedCursor => ({ since: r.updated_at, after: r.public_ref })
  );
}

/** One case with its targets, or null. */
export async function caseByRef(ref: string, db: CasesDb = casesDb()) {
  const { rows } = await sql<FeedRow>`${selectCases()} WHERE v.public_ref = ${ref}`.execute(db);
  if (!rows[0]) return null;
  const { rows: targets } = await sql<{
    entity_type: string | null;
    entity_id: number | null;
    state: string;
    acted_at: Date | null;
  }>`
    SELECT tv.entity_type, tv.entity_id, tv.state, tv.acted_at
    FROM case_target_feed_v tv
    JOIN case_feed_v v ON v.id = tv.case_id
    WHERE v.public_ref = ${ref}
    ORDER BY tv.id`.execute(db);
  return {
    ...shownCase(rows[0]),
    targets: targets.map((t) => {
      const { entityType, entityId } = shownEntity(t.entity_type, t.entity_id, FEED_PII);
      return { ...t, entity_type: entityType, entity_id: entityId };
    }),
  };
}

// Per process, keyed on the one credential that reaches this route.
const limitReads = createIntakeRateLimit({ limit: 120, windowMs: 60_000 });

export type FeedInput = FeedQuery & { ref?: string };

/** The feed route's answer: rate limit, the PII lockdown, then the read, all `no-store`. */
export async function serveCaseFeed(
  input: FeedInput,
  {
    db = casesDb(),
    rateLimit = limitReads,
    log = (payload: Record<string, unknown>) =>
      void logToAxiom({ name: 'cases.feed.read', payload }),
  }: {
    db?: CasesDb;
    rateLimit?: (key: string) => void;
    log?: (payload: Record<string, unknown>) => void;
  } = {}
): Promise<Response> {
  try {
    rateLimit('MOD_CASES_READ_TOKEN');
  } catch (e) {
    if (e instanceof IntakeRateLimitedError)
      return Response.json({ message: 'Too many requests.' }, { status: 429, headers: NO_STORE });
    throw e;
  }
  try {
    const blocked = await caseDataBlocked(db);
    if (blocked) return Response.json({ message: blocked }, { status: 503, headers: NO_STORE });
    if (input.ref) {
      const found = await caseByRef(input.ref, db);
      log({ ref: input.ref, found: !!found });
      return found
        ? Response.json(found, { headers: NO_STORE })
        : Response.json({ message: 'No such case.' }, { status: 404, headers: NO_STORE });
    }
    const page = await caseFeed(input, db);
    log({ since: input.since, after: input.after, count: page.items.length });
    return Response.json(page, { headers: NO_STORE });
  } catch (e) {
    return Response.json({ message: casesStoreMessage(e) }, { status: 503, headers: NO_STORE });
  }
}
