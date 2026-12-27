import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { caseAlert, caseLabel, filingAlert } from './case-alert';
import { isLateInfoSql, lateInfoSql } from './case-decide';
import { casesDb, onThreshold, type CasesDb } from './cases.db';
import { retryFilingAlerts } from './filing-alert';

/** The clocks a case can carry, in the order a moderator should read them. */
const CLOCKS = [
  { column: 'due_at', kind: 'overdue', label: 'past its deadline' },
  { column: 'warn_at', kind: 'warn', label: 'near its deadline' },
  { column: 'restore_latest_at', kind: 'restore-latest', label: 'past its latest restore date' },
  { column: 'restore_earliest_at', kind: 'restore-earliest', label: 'open for restore' },
] as const;

const LATE_INFO = {
  kind: 'late-info',
  label: 'holding new information sent after its Decision',
} as const;
/** A decided case is alerted at most this often, so a party can't flood the inbox. */
const LATE_INFO_ALERT_GAP_MS = 60 * 60 * 1000;

const ALERT_KINDS = [...CLOCKS, LATE_INFO];
type AlertKind = (typeof ALERT_KINDS)[number]['kind'];

/** A restarted clock gets a new key, so the same deadline alerts again. The count is per case, not per clock. */
const clockKey = (kind: AlertKind, restarts: number, when: Date) =>
  `${kind}${restarts ? `~${restarts}` : ''}@${when.toISOString()}`;

/** `unsent` counts the alert lines that could not be sent this run; they are retried next run. */
export type CaseTickResult = {
  evaluated: number;
  alerted: number;
  overdue: number;
  unsent: number;
};

/** The last run, kept in the main DB's KeyValue so a gap in the schedule shows on the next run. */
export const CASE_TICK_HEARTBEAT_KEY = 'case-tick-heartbeat';
/** A gap this long between runs is reported, since no alert could fire while the tick was down. */
export const CASE_TICK_MAX_GAP_MS = 2 * 60 * 60 * 1000;

export type CaseTickHeartbeat = { at: string } & CaseTickResult;

export type CaseTickDeps = {
  db: CasesDb;
  alert: (subject: string, text: string) => Promise<unknown>;
  filingAlert: (subject: string, text: string) => Promise<unknown>;
  heartbeat: {
    read: () => Promise<CaseTickHeartbeat | null>;
    write: (beat: CaseTickHeartbeat) => Promise<unknown>;
  };
  now?: () => Date;
};

/**
 * Evaluates the clocks of open, non-test, non-imported cases and records each crossed threshold once
 * (the unique case_event threshold key makes a rerun a no-op). Alerts on every recorded threshold not
 * yet alerted, plus a note when the schedule has a gap. Thresholds whose alert failed are retried on the
 * next run; the gap note is not, though a failed one counts in `unsent`.
 * A decided case has no clocks, so it is read only for information a party sent since its Decision.
 * `evaluated` counts the open cases read, so a run that saw nothing reports 0 instead of looking healthy.
 */
export async function caseTick({
  db,
  alert,
  filingAlert,
  heartbeat,
  now = () => new Date(),
}: CaseTickDeps): Promise<CaseTickResult> {
  const at = now();
  // A database error on either side must not hold back the other's alerts, so this one is thrown last.
  const filings = await retryFilingAlerts(db, filingAlert, at).catch((error: unknown) => ({
    alerted: 0,
    unsent: 0,
    error,
  }));
  // The heartbeat is only for the gap note; a failed read must not stop the clocks.
  const last = await heartbeat.read().catch(() => null);
  const filed = db
    .selectFrom('case_record as c')
    .select([
      'c.id',
      'c.public_ref as publicRef',
      'c.process_key as processKey',
      'c.minor_flag as minor',
    ])
    .where('c.source', '!=', 'import')
    .where('c.import_batch_id', 'is', null)
    .where('c.is_test', '=', false);
  const open = await filed
    .select([
      'c.due_at as due_at',
      'c.warn_at as warn_at',
      'c.restore_earliest_at as restore_earliest_at',
      'c.restore_latest_at as restore_latest_at',
      sql<number>`(SELECT count(*)::int FROM case_event r WHERE r.case_id = c.id AND r.type = 'clock_restarted')`.as(
        'restarts'
      ),
    ])
    .where('c.decided_at', 'is', null)
    // A party action or a step can move a case to a terminal state without a decision; such a case is closed.
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('process_definition_version as v')
            .whereRef('v.id', '=', 'c.definition_version_id')
            .where(
              sql<boolean>`v.definition->'states' @> jsonb_build_array(jsonb_build_object('id', c.state, 'terminal', true))`
            )
            .select(sql`1`.as('one'))
        )
      )
    )
    // A fixed lock order, so two overlapping runs wait on each other instead of deadlocking.
    .orderBy('c.id')
    .execute();

  const lateInfo = await filed
    // Joined on the id alone, so the newest late event is looked up once per case.
    .innerJoin('case_event as e', (j) =>
      j.on(sql<boolean>`e.id = ${lateInfoSql(sql.ref('c.id'), sql.ref('c.decision'))}`)
    )
    .select([
      'e.at as sentAt',
      // By event id, not time: a party's time comes from the app's clock and a Decision's from the database's.
      sql<string[]>`(SELECT json_agg(p.at) FROM case_event p
        WHERE ${isLateInfoSql('p', sql.ref('c.id'))})`.as('unread'),
    ])
    .where('c.decision', 'is not', null)
    .orderBy('c.id')
    .execute();

  // Thresholds are recorded first and committed on their own, so a failed alert can't undo them.
  const overdue = await db.transaction().execute(async (trx) => {
    let overdue = 0;
    for (const c of open) {
      for (const clock of CLOCKS) {
        const value = c[clock.column];
        if (!value) continue;
        const when = new Date(value as unknown as string);
        if (when > at) continue;
        if (clock.kind === 'warn' && c.due_at && new Date(c.due_at as unknown as string) <= at)
          continue;
        if (clock.kind === 'overdue') overdue++;
        await trx
          .insertInto('case_event')
          .values({
            case_id: c.id,
            type: 'clock',
            threshold: clockKey(clock.kind, c.restarts, when),
            data: JSON.stringify({ at: at.toISOString(), owed: true }),
          })
          .onConflict(onThreshold)
          .execute();
      }
    }
    for (const c of lateInfo) {
      const recent = await trx
        .selectFrom('case_event')
        .select('id')
        .where('case_id', '=', c.id)
        .where('type', '=', 'clock')
        .where('threshold', 'like', `${LATE_INFO.kind}@%`)
        .where(
          sql<boolean>`(data->>'at')::timestamptz > ${new Date(
            at.getTime() - LATE_INFO_ALERT_GAP_MS
          ).toISOString()}::timestamptz`
        )
        .executeTakeFirst();
      if (recent) continue;
      await trx
        .insertInto('case_event')
        .values({
          case_id: c.id,
          type: 'clock',
          threshold: `${LATE_INFO.kind}@${new Date(c.sentAt as unknown as string).toISOString()}`,
          data: JSON.stringify({ at: at.toISOString(), owed: true }),
        })
        .onConflict(onThreshold)
        .execute();
    }
    return overdue;
  });

  const gap = last ? at.getTime() - new Date(last.at).getTime() : 0;
  const gapNote =
    last && gap > CASE_TICK_MAX_GAP_MS
      ? [
          `No clock check completed from ${
            last.at
          } until ${at.toISOString()}; anything below crossed during that gap.`,
        ]
      : [];

  // Every threshold marked `owed` without a `clock-alerted` event is still owed an alert, whichever run
  // recorded it. Unmarked thresholds predate the marker: they were only ever committed together with
  // a sent alert, so they are done. A marker rather than a date cutoff, so no deploy time or clock
  // skew decides it. The rows are claimed for the send, so an overlapping run skips them.
  const cases = new Map([...open, ...lateInfo].map((c) => [Number(c.id), c]));
  const stillTrue = new Map<number, (threshold: string) => boolean>([
    ...open.map((c) => {
      const keys = CLOCKS.flatMap((k) => {
        const value = c[k.column] as unknown as string | null;
        return value ? [clockKey(k.kind, c.restarts, new Date(value))] : [];
      });
      return [Number(c.id), (t: string) => keys.includes(t)] as const;
    }),
    ...lateInfo.map((c) => {
      const keys = c.unread.map((at) => `${LATE_INFO.kind}@${new Date(at).toISOString()}`);
      return [Number(c.id), (t: string) => keys.includes(t)] as const;
    }),
  ]);
  let alerted = filings.alerted;
  let unsent = filings.unsent;
  // Written on every path, so a failure while recording an alert never makes the clocks look stopped.
  try {
    const failed = await db.transaction().execute(async (trx) => {
      const owed = cases.size
        ? await trx
            .selectFrom('case_event as e')
            .select(['e.id', 'e.case_id as caseId', 'e.threshold'])
            .where('e.type', '=', 'clock')
            .where(sql<string>`e.data->>'owed'`, '=', 'true')
            .where('e.case_id', 'in', [...cases.keys()])
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom('case_event as s')
                    .whereRef('s.case_id', '=', 'e.case_id')
                    .where('s.type', '=', 'clock-alerted')
                    .whereRef('s.threshold', '=', 'e.threshold')
                    .select(sql`1`.as('one'))
                )
              )
            )
            .orderBy('e.id')
            .forUpdate()
            .skipLocked()
            .execute()
        : [];
      // A deadline left unsent is moot once its clock stops or restarts, and so is late information
      // once a person has read it or reopened the case.
      const pending = owed.filter((p) => stillTrue.get(Number(p.caseId))?.(p.threshold ?? ''));
      const lines = pending.map((p) => {
        const c = cases.get(Number(p.caseId))!;
        const [key, iso] = (p.threshold ?? '').split(/@(.*)/s);
        const kind = key.replace(/~\d+$/, '') as AlertKind;
        const clock = ALERT_KINDS.find((k) => k.kind === kind);
        const hours = Math.round(((at.getTime() - new Date(iso).getTime()) / 36e5) * 10) / 10;
        return {
          minor: c.minor,
          kind,
          text: `${caseLabel(c)} is ${clock?.label ?? kind}: ${iso} (${hours}h ago)`,
        };
      });
      const rank = (kind: AlertKind) => ALERT_KINDS.findIndex((k) => k.kind === kind);
      lines.sort((a, b) => Number(b.minor) - Number(a.minor) || rank(a.kind) - rank(b.kind));
      if (!lines.length && !gapNote.length) return null;

      try {
        await alert(
          lines.length && lines.every((l) => l.kind === LATE_INFO.kind)
            ? `Takedown cases: new information after a Decision on ${lines.length}`
            : lines.length
            ? `Takedown clocks: ${lines.length} case threshold${
                lines.length === 1 ? '' : 's'
              } crossed`
            : `Takedown clocks: no clock check completed for over ${
                CASE_TICK_MAX_GAP_MS / 36e5
              } hours`,
          [...gapNote, ...lines.map((l) => l.text)].join('\n')
        );
      } catch (e) {
        unsent += lines.length + gapNote.length;
        return { code: (e as Error)?.name || 'Error', pending };
      }
      alerted += lines.length;
      // If this insert fails after the send, the next run sends the same lines again: a duplicate
      // alert is acceptable, a missed one is not.
      if (pending.length)
        await trx
          .insertInto('case_event')
          .values(
            pending.map((p) => ({
              case_id: p.caseId,
              type: 'clock-alerted',
              threshold: p.threshold,
              data: JSON.stringify({ at: at.toISOString() }),
            }))
          )
          .onConflict(onThreshold)
          .execute();
      return null;
    });

    // One unsent event per case and error code for as long as its oldest owed threshold stays unsent,
    // not one per run.
    if (failed) {
      const oldest = new Map<number, string | null>();
      for (const p of failed.pending)
        if (!oldest.has(Number(p.caseId))) oldest.set(Number(p.caseId), p.threshold);
      if (oldest.size)
        await db
          .insertInto('case_event')
          .values(
            [...oldest].map(([caseId, threshold]) => ({
              case_id: caseId,
              type: 'clock-alert-unsent',
              threshold: `${failed.code}:${threshold}`,
              data: JSON.stringify({ at: at.toISOString(), code: failed.code }),
            }))
          )
          .onConflict(onThreshold)
          .execute();
    }
  } finally {
    await heartbeat.write({
      at: at.toISOString(),
      evaluated: open.length,
      alerted,
      overdue,
      unsent,
    });
  }
  if ('error' in filings) throw filings.error;
  return { evaluated: open.length, alerted, overdue, unsent };
}

export const keyValueHeartbeat = (mainDb: Kysely<DB>): CaseTickDeps['heartbeat'] => ({
  read: async () => {
    const row = await mainDb
      .selectFrom('KeyValue')
      .select('value')
      .where('key', '=', CASE_TICK_HEARTBEAT_KEY)
      .executeTakeFirst();
    return (row?.value as CaseTickHeartbeat | undefined) ?? null;
  },
  write: (beat) =>
    mainDb
      .insertInto('KeyValue')
      .values({ key: CASE_TICK_HEARTBEAT_KEY, value: JSON.stringify(beat) })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: JSON.stringify(beat) }))
      .execute(),
});

export const defaultCaseTickDeps = (mainDb: Kysely<DB>): CaseTickDeps => ({
  db: casesDb(),
  alert: (subject, text) => caseAlert(subject, text, 'caseTickAlert'),
  filingAlert,
  heartbeat: keyValueHeartbeat(mainDb),
});
