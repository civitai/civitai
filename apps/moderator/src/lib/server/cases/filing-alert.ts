import { sql } from 'kysely';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import type { CasesDb } from './cases.db';
import { isMinorFlagged } from './intake';
import type { IntakeValues } from './intake-values';
import { INTIMATE_IMAGE_REMOVAL } from './process-keys';

/** The filings Moderation is told about at once: a minor flag on any form, or any intimate-image request. */
export type FilingAlertKind = 'minor' | 'filing';

export const filingAlertKind = (
  def: ProcessDefinition,
  values: IntakeValues
): FilingAlertKind | null =>
  isMinorFlagged(values) ? 'minor' : def.key === INTIMATE_IMAGE_REMOVAL ? 'filing' : null;

/**
 * Intake sends its own alert just after filing. The tick leaves an owed alert alone for this long, well
 * past the mail client's timeouts, so it never sends one that intake is still sending.
 */
export const FILING_ALERT_GRACE_MS = 5 * 60 * 1000;

export async function markFilingAlerted(db: CasesDb, owed: { caseId: number; kind: string }[]) {
  await db
    .insertInto('case_event')
    .values(owed.map((o) => ({ case_id: o.caseId, type: 'filing-alerted', threshold: o.kind })))
    .onConflict((oc) =>
      oc.columns(['case_id', 'type', 'threshold']).where('threshold', 'is not', null).doNothing()
    )
    .execute();
}

/**
 * Sends the filing alerts intake could not, in one email. A decided case is included: Legal is copied on
 * these, and a decision doesn't mean Legal was told. If marking them fails after the send, the next run
 * sends them again: a duplicate alert is acceptable, a missed one is not.
 */
export async function retryFilingAlerts(
  db: CasesDb,
  alert: (subject: string, text: string) => Promise<unknown>,
  at: Date
): Promise<{ alerted: number; unsent: number }> {
  return db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('case_event as e')
      .innerJoin('case_record as c', 'c.id', 'e.case_id')
      .select([
        'c.id as caseId',
        'c.public_ref as publicRef',
        'c.process_key as processKey',
        'c.received_at as receivedAt',
        'e.threshold as kind',
      ])
      .where('e.type', '=', 'filing-alert')
      .where('c.is_test', '=', false)
      .where(
        'c.received_at',
        '<=',
        sql<Date>`${new Date(at.getTime() - FILING_ALERT_GRACE_MS).toISOString()}::timestamptz`
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('case_event as s')
              .whereRef('s.case_id', '=', 'e.case_id')
              .where('s.type', '=', 'filing-alerted')
              .whereRef('s.threshold', '=', 'e.threshold')
              .select(sql`1`.as('one'))
          )
        )
      )
      .orderBy(sql`e.threshold = 'minor'`, 'desc')
      .orderBy('e.id')
      .forUpdate('e')
      .skipLocked()
      .execute();
    if (!rows.length) return { alerted: 0, unsent: 0 };
    try {
      await alert(
        `Takedown requests filed: ${rows.length} late alert${rows.length === 1 ? '' : 's'}`,
        [
          'The first alert for these was not confirmed sent.',
          ...rows.map(
            (r) =>
              `${r.kind === 'minor' ? '[MINOR, escalate to Legal] ' : ''}${r.publicRef} (${
                r.processKey
              }) was filed ${new Date(r.receivedAt as unknown as string).toISOString()}`
          ),
        ].join('\n')
      );
    } catch {
      return { alerted: 0, unsent: rows.length };
    }
    await markFilingAlerted(
      trx as unknown as CasesDb,
      rows.map((r) => ({ caseId: Number(r.caseId), kind: r.kind! }))
    );
    return { alerted: rows.length, unsent: 0 };
  });
}
