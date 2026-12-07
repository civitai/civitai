import { sql } from 'kysely';
import type { CaseDecision } from '@civitai/moderation';
import { isTerminalState, processDefinitionSchema } from '@civitai/moderation/process-definition';
import { logToAxiom } from '../axiom';
import { casesDb, type CasesDb } from './cases.db';

/** A refusal the page shows as is. */
export class CaseDecideRefusedError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

type Deps = { actorId: number; db?: CasesDb };

/**
 * Records the moderator's outcome. The case's state is left to its definition, so the actions open to
 * the parties stay open; a set `decided_at` is what stops its clocks.
 */
export async function decideCase(
  publicRef: string,
  decision: CaseDecision,
  { actorId, db = casesDb() }: Deps
) {
  await db.transaction().execute(async (tx) => {
    const c = await tx
      .selectFrom('case_record')
      .select([
        'id',
        'decision',
        sql<boolean>`(restore_earliest_at IS NOT NULL OR restore_latest_at IS NOT NULL)
          AND (restore_latest_at IS NULL OR restore_latest_at > now())`.as('restoreOpen'),
      ])
      .where('public_ref', '=', publicRef)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new CaseDecideRefusedError('No such case.', 404);
    if (c.decision) throw new CaseDecideRefusedError('This case is already decided.', 409);
    if (c.restoreOpen)
      throw new CaseDecideRefusedError('A restore window is open on this case.', 409);

    // A party action may already have set decided_at by moving to a terminal state; that time stands.
    const updated = await tx
      .updateTable('case_record')
      .set({
        decision,
        decided_at: sql`COALESCE(decided_at, now())`,
        handled_by_id: actorId,
        updated_at: sql`now()`,
      })
      .where('id', '=', c.id)
      .where('decision', 'is', null)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`decideCase: no row updated for ${publicRef}`);
    await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        actor_id: actorId,
        type: 'decided',
        data: JSON.stringify({ decision }),
      })
      .execute();
  });
  logToAxiom({ name: 'cases.decide', payload: { publicRef, decision, actorId } });
}

/** Clears a decision; the clocks run again unless a party ended the case. The reason is kept only in the `undecided` event. */
export async function reopenCase(
  publicRef: string,
  reason: string,
  { actorId, db = casesDb() }: Deps
) {
  const result = await db.transaction().execute(async (tx) => {
    const c = await tx
      .selectFrom('case_record')
      .select(['id', 'decision', 'state', 'definition_version_id'])
      .where('public_ref', '=', publicRef)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new CaseDecideRefusedError('No such case.', 404);
    if (!c.decision) throw new CaseDecideRefusedError('This case is not decided.', 409);
    const version = c.definition_version_id
      ? await tx
          .selectFrom('process_definition_version')
          .select('definition')
          .where('id', '=', c.definition_version_id)
          .executeTakeFirst()
      : undefined;
    const def = processDefinitionSchema.safeParse(version?.definition);
    // A case a party moved to a terminal state stays closed.
    const partyEnded = def.success && isTerminalState(def.data, c.state);

    const updated = await tx
      .updateTable('case_record')
      .set({
        decision: null,
        ...(partyEnded ? {} : { decided_at: null }),
        updated_at: sql`now()`,
      })
      .where('id', '=', c.id)
      .where('decision', 'is not', null)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`reopenCase: no row updated for ${publicRef}`);
    const notified = await tx
      .selectNoFrom(partyNotifiedSql(c.id).as('notified'))
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        actor_id: actorId,
        type: 'undecided',
        data: JSON.stringify({ reason }),
      })
      .execute();
    return { decision: c.decision, partyNotified: notified.notified, partyEnded };
  });
  logToAxiom({ name: 'cases.reopen', payload: { publicRef, decision: result.decision, actorId } });
  return { partyNotified: result.partyNotified, partyEnded: result.partyEnded };
}

/** When the moderator decided: `decided_at` may be older, kept from a party ending the case. */
export const decisionAtSql = (caseId: unknown) =>
  sql<
    string | null
  >`(SELECT max(e.at) FROM case_event e WHERE e.case_id = ${caseId} AND e.type = 'decided')`;

/** Whether a notice to anyone was sent at or after the case's latest `decided` event. */
export const partyNotifiedSql = (caseId: unknown) => sql<boolean>`EXISTS (
  SELECT 1 FROM case_notice n
  WHERE n.case_id = ${caseId} AND n.sent_at IS NOT NULL AND n.sent_at >= ${decisionAtSql(caseId)}
)`;
