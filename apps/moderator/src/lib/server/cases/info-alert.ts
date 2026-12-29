import { sql } from 'kysely';
import { caseLabel } from './case-alert';
import { isLateInfoSql } from './case-decide';
import { onThreshold, type CasesDb } from './cases.db';
import { DMCA_COUNTER_NOTICE, INTIMATE_IMAGE_REMOVAL } from './process-keys';

/** A case is emailed about at most this often, so a party can't flood the inbox. */
const GAP_MS = 60 * 60 * 1000;
/** An intimate-image entry nobody has marked reviewed is emailed a second time after this long. */
const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

/** The 48 hours an intimate-image request allows. */
const intimateDeadline = (receivedAt: Date) => new Date(receivedAt.getTime() + 48 * 60 * 60 * 1000);

const COPY_LEGAL = [INTIMATE_IMAGE_REMOVAL, DMCA_COUNTER_NOTICE];

export type InfoAlertSend = (
  subject: string,
  text: string,
  options: { copyLegal: boolean }
) => Promise<unknown>;

type EntryKind = 'new' | 'reminder';
const SENT_EVENT = { new: 'info-alerted', reminder: 'info-reminded' } as const;

const owed = (alias: string) => sql<boolean>`${sql.ref(`${alias}.data`)}->>'alertOwed' = 'true'`;

/** Whether an email about something a party sent failed and is still to go. */
export const infoAlertUnsentSql = (caseId: unknown) => sql<boolean>`EXISTS (
  SELECT 1 FROM case_event u
  JOIN case_event e ON e.case_id = u.case_id AND e.id::text = u.data->>'entry'
  WHERE u.case_id = ${caseId} AND u.type = 'info-alert-unsent'
    AND NOT EXISTS (
      SELECT 1 FROM case_event s
      WHERE s.case_id = u.case_id AND s.type = u.data->>'sends' AND s.threshold = e.id::text
    )
    AND (${isLateInfoSql('e', caseId)}
      OR (u.data->>'sends' = ${SENT_EVENT.new} AND ${owed('e')}))
)`;

/**
 * Emails what parties have sent: the case, its form and times, never the content. A review stops the
 * second email about an entry, not the first, since Legal may be copied on it. Each entry is marked on its own once its email went, so one held back by the gap or by a
 * failed send is still in the next email. If marking fails after the send, the next run sends it again:
 * a duplicate alert is acceptable, a missed one is not.
 */
export async function sendInfoAlerts(
  db: CasesDb,
  send: InfoAlertSend,
  { at, copyLegal }: { at: Date; copyLegal: boolean }
): Promise<{ alerted: number; unsent: number }> {
  const before = (ms: number) =>
    sql<Date>`${new Date(at.getTime() - ms).toISOString()}::timestamptz`;
  const marked = (type: string) => sql<boolean>`EXISTS (
    SELECT 1 FROM case_event s
    WHERE s.case_id = e.case_id AND s.type = ${type} AND s.threshold = e.id::text
  )`;
  const unread = isLateInfoSql('e', sql.ref('c.id'));
  return db.transaction().execute(async (trx) => {
    const entries = await trx
      .selectFrom('case_event as e')
      .innerJoin('case_record as c', 'c.id', 'e.case_id')
      .select([
        'e.id',
        'e.at',
        'c.id as caseId',
        'c.public_ref as publicRef',
        'c.process_key as processKey',
        'c.minor_flag as minor',
        sql<boolean>`c.decision IS NOT NULL AND e.id > COALESCE((
          SELECT max(d.id) FROM case_event d WHERE d.case_id = c.id AND d.type = 'decided'
        ), 0)`.as('afterDecision'),
        sql<EntryKind>`CASE WHEN ${marked(SENT_EVENT.new)} THEN 'reminder' ELSE 'new' END`.as(
          'kind'
        ),
      ])
      .where('c.source', '!=', 'import')
      .where('c.import_batch_id', 'is', null)
      .where('c.is_test', '=', false)
      .where('c.process_key', copyLegal ? 'in' : 'not in', COPY_LEGAL)
      .where(
        sql<boolean>`((
          NOT ${marked(SENT_EVENT.new)} AND (${unread} OR ${owed('e')})
        ) OR (
          ${marked(SENT_EVENT.new)}
          AND ${unread}
          AND c.process_key = ${INTIMATE_IMAGE_REMOVAL}
          AND e.at <= ${before(REMIND_AFTER_MS)}
          AND NOT ${marked(SENT_EVENT.reminder)}
        ))`
      )
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1 FROM case_event r
          WHERE r.case_id = c.id AND r.type IN (${sql.join(Object.values(SENT_EVENT))})
            AND r.at > ${before(GAP_MS)}
        )`
      )
      .orderBy(sql`c.process_key = ${INTIMATE_IMAGE_REMOVAL}`, 'desc')
      .orderBy('c.minor_flag', 'desc')
      .orderBy('e.id')
      .forUpdate('e')
      .skipLocked()
      .execute();
    if (!entries.length) return { alerted: 0, unsent: 0 };

    const groups = [
      ...Map.groupBy(entries, (e) => `${e.caseId}:${e.kind}:${e.afterDecision}`).values(),
    ];
    const lines = groups.map((group) => {
      const [c] = group;
      // Not the first by id: the time is taken before the case is locked, so ids can be out of order.
      const earliest = new Date(
        Math.min(...group.map((e) => new Date(e.at as unknown as string).getTime()))
      );
      const what = `${group.length} ${group.length === 1 ? 'entry' : 'entries'}`;
      return [
        `${caseLabel(c)}: ${what} ${
          c.kind === 'reminder' ? 'still not marked reviewed' : 'from a party'
        }${
          c.afterDecision ? ', sent after its Decision' : ''
        }. Earliest received ${earliest.toISOString()}.`,
        ...(c.processKey === INTIMATE_IMAGE_REMOVAL
          ? [
              `Possible second deadline: ${intimateDeadline(
                earliest
              ).toISOString()}. The case tool will not remind you.`,
            ]
          : []),
      ].join(' ');
    });
    const cases = new Set(entries.map((e) => e.caseId)).size;
    const allReminders = entries.every((e) => e.kind === 'reminder');
    try {
      await send(
        `Takedown cases: ${
          allReminders ? 'information not yet reviewed' : 'new information'
        } on ${cases}`,
        [...lines, 'Read it on the case page, and mark it reviewed there if nobody has.'].join(
          '\n'
        ),
        { copyLegal }
      );
    } catch (e) {
      const code = (e as Error)?.name || 'Error';
      // Once per case, kind, error code and oldest entry, not once per run.
      await trx
        .insertInto('case_event')
        .values(
          groups.map(([c]) => ({
            case_id: c.caseId,
            type: 'info-alert-unsent',
            threshold: `${c.kind}:${code}:${c.id}`,
            data: JSON.stringify({
              at: at.toISOString(),
              code,
              sends: SENT_EVENT[c.kind],
              entry: Number(c.id),
            }),
          }))
        )
        .onConflict(onThreshold)
        .execute();
      return { alerted: 0, unsent: lines.length };
    }
    await trx
      .insertInto('case_event')
      .values(
        entries.map((e) => ({
          case_id: e.caseId,
          at: at.toISOString(),
          type: SENT_EVENT[e.kind],
          threshold: String(e.id),
        }))
      )
      .onConflict(onThreshold)
      .execute();
    return { alerted: lines.length, unsent: 0 };
  });
}
