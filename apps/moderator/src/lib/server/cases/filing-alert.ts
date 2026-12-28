import { sql } from 'kysely';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import { caseLabel } from './case-alert';
import { onThreshold, type CasesDb } from './cases.db';
import { isMinorFlagged } from './intake';
import type { IntakeValues } from './intake-values';
import { INTIMATE_IMAGE_REMOVAL } from './process-keys';

export type FilingAlertKind = 'minor' | 'filing';

export const filingAlertKind = (
  def: ProcessDefinition,
  values: IntakeValues
): FilingAlertKind | null =>
  isMinorFlagged(values) ? 'minor' : def.key === INTIMATE_IMAGE_REMOVAL ? 'filing' : null;

/**
 * Counted from receipt: long enough that intake's own send, bounded by the mail client's default
 * timeouts, has normally finished.
 */
const FILING_ALERT_GRACE_MS = 5 * 60 * 1000;

export const markFilingAlerted = (db: CasesDb, sent: { caseId: number; kind: FilingAlertKind }[]) =>
  db
    .insertInto('case_event')
    .values(sent.map((o) => ({ case_id: o.caseId, type: 'filing-alerted', threshold: o.kind })))
    .onConflict(onThreshold)
    .execute();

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
        sql<FilingAlertKind>`e.threshold`.as('kind'),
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
              `${caseLabel({ ...r, minor: r.kind === 'minor' })} was filed ${new Date(
                r.receivedAt as unknown as string
              ).toISOString()}`
          ),
        ].join('\n')
      );
    } catch (e) {
      const code = (e as Error)?.name || 'Error';
      // Once per case and error code, not once per run.
      await trx
        .insertInto('case_event')
        .values(
          rows.map((r) => ({
            case_id: r.caseId,
            type: `${r.kind}-alert-unsent`,
            threshold: `${code}:retry`,
            data: JSON.stringify({ reason: code }),
          }))
        )
        .onConflict(onThreshold)
        .execute();
      return { alerted: 0, unsent: rows.length };
    }
    await markFilingAlerted(
      trx as unknown as CasesDb,
      rows.map((r) => ({ caseId: Number(r.caseId), kind: r.kind }))
    );
    return { alerted: rows.length, unsent: 0 };
  });
}
