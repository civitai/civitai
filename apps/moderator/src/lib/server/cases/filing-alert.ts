import { sql } from 'kysely';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import { caseLabel, type CaseAlertSend } from './case-alert';
import { onThreshold, type CasesDb } from './cases.db';
import { isMinorFlagged } from './intake';
import type { IntakeValues } from './intake-values';
import { noAddressSql, receiptUnsentSql } from './no-address';
import {
  DMCA_COUNTER_NOTICE,
  DMCA_NOTICE,
  INTIMATE_IMAGE_REMOVAL,
  LEGAL_COPY_PROCESSES,
} from './process-keys';

export type FilingAlertKind = 'minor' | 'filing';

/** The forms whose every filing is alerted. The name goes in the subject unless the minor flag takes it. */
export const ALERTED_FORMS: Record<string, string> = {
  [INTIMATE_IMAGE_REMOVAL]: 'Intimate image request',
  [DMCA_NOTICE]: 'Copyright notice',
  [DMCA_COUNTER_NOTICE]: 'Copyright counter-notice',
};

export const filingAlertKind = (
  def: ProcessDefinition,
  values: IntakeValues
): FilingAlertKind | null =>
  isMinorFlagged(values) ? 'minor' : def.key in ALERTED_FORMS ? 'filing' : null;

export const filingAlertCopiesLegal = (kind: FilingAlertKind, processKey: string) =>
  kind === 'minor' || LEGAL_COPY_PROCESSES.includes(processKey);

export const NO_EMAIL_LINE = 'No email address: contact them by hand.';
export const NO_RECEIPT_LINE = 'Receipt not sent.';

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
 * Sends the filing alerts intake could not, in one email, copied to Legal if any case in it calls for
 * that. A decided case is included: a decision doesn't mean anyone was told. If marking them fails
 * after the send, the next run sends them again: a duplicate alert is acceptable, a missed one is not.
 */
export async function retryFilingAlerts(
  db: CasesDb,
  alert: CaseAlertSend,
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
        noAddressSql(sql.ref('c.id')).as('noAddress'),
        receiptUnsentSql(sql.ref('c.id')).as('receiptUnsent'),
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
              ).toISOString()}${
                r.noAddress ? `. ${NO_EMAIL_LINE}` : r.receiptUnsent ? `. ${NO_RECEIPT_LINE}` : ''
              }`
          ),
        ].join('\n'),
        { copyLegal: rows.some((r) => filingAlertCopiesLegal(r.kind, r.processKey)) }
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
