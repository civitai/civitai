import { sql } from 'kysely';
import { caseDecisionLabel, type CaseDecision } from '@civitai/moderation';
import { isTerminalState } from '@civitai/moderation/process-definition';
import { logToAxiom } from '../axiom';
import { casesDb, type CasesDb } from './cases.db';
import {
  addEvent,
  decisionOwes,
  dropOwed,
  lastMaterialEvent,
  lockCase,
  moveCase,
  owe,
  readCase,
  refuseStale,
  unkeep,
} from './case-state';
import {
  checkDecision,
  keepTargets,
  NOTHING_REMOVED,
  readTargetsLive,
  targetsOf,
  type DecisionInput,
  type ReadLive,
} from './decision-rules';
import { readEnteredTime } from './case-time';
import { isRemovalClaimProcess } from './process-keys';

/** A refusal the page shows as is. */
export class CaseDecideRefusedError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

/** A Valid refusal the page shows as is; kept apart so the decide API's statuses stay what they were. */
export class CaseValidityRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

type Deps = { actorId: number; db?: CasesDb };

type DecideInput = DecisionInput & { decision: CaseDecision; seen?: number };
/** `api`: the caller can't answer for identical copies or for items one by one. */
type DecideDeps = Deps & { readLive: ReadLive; via?: 'page' | 'api' };

/**
 * Records the moderator's outcome. The case's state is left to its definition, so the actions open to
 * the parties stay open; a set `decided_at` is what stops its clocks. A case with
 * no definition to check against, such as an import, skips the Decision rules.
 */
export async function decideCase(
  publicRef: string,
  input: DecideInput,
  { actorId, db = casesDb(), readLive, via = 'page' }: DecideDeps
) {
  const { decision } = input;
  // A case with no definition skips the Decision rules, so a failed read must not refuse it.
  const live =
    NOTHING_REMOVED.has(decision) || !(await readCase(db, publicRef))?.def
      ? new Map()
      : await readTargetsLive(db, publicRef, readLive);
  await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    if (c.decision) throw new CaseDecideRefusedError('This case is already decided.', 409);
    const { open } = await tx
      .selectFrom('case_record')
      .select(
        sql<boolean>`(restore_earliest_at IS NOT NULL OR restore_latest_at IS NOT NULL)
          AND (restore_latest_at IS NULL OR restore_latest_at > now())`.as('open')
      )
      .where('id', '=', c.id)
      .executeTakeFirstOrThrow();
    if (open) throw new CaseDecideRefusedError('A restore window is open on this case.', 409);
    let checked: ReturnType<typeof checkDecision> | null = null;
    if (c.def) {
      if (via === 'api' && (decision === 'partial' || (decision === 'removed' && c.intimate)))
        throw new CaseDecideRefusedError(
          `Decide ${caseDecisionLabel(decision)} on the case page: it asks about the items.`,
          409
        );
      if (input.seen === undefined)
        throw new CaseDecideRefusedError(
          'Send `seen`, the value the case read returned, with a Decision.',
          409
        );
      refuseStale(input.seen, await lastMaterialEvent(tx, c.id));
      checked = checkDecision(c, input, await targetsOf(tx, c.id), live);
    }
    const eventId = await addEvent(tx, c.id, actorId, 'decided', {
      decision,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      ...(checked && { kept: checked.kept, copies: input.copies }),
    });
    if (checked) {
      await keepTargets(tx, c.id, checked.kept, actorId);
      await owe(tx, c, eventId, decisionOwes(c, decision, checked.contentDownAt), actorId);
    }
    await moveCase(tx, c, { decision }, { actorId });
  });
  logToAxiom({ name: 'cases.decide', payload: { publicRef, decision, actorId } });
}

/** Clears a decision; the clocks run again, except any a standing step stopped, unless the case's state ends it. The reason is kept only in the `undecided` event. */
export async function reopenCase(
  publicRef: string,
  reason: string,
  { actorId, db = casesDb() }: Deps
) {
  const result = await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    if (!c.decision) throw new CaseDecideRefusedError('This case is not decided.', 409);
    if (c.steps.some((s) => s.eventId === c.decided?.step))
      throw new CaseDecideRefusedError(
        'A step made this Decision. Undo the step on the case page instead.',
        409
      );
    const { notified } = await tx
      .selectNoFrom(partyNotifiedSql(c.id).as('notified'))
      .executeTakeFirstOrThrow();
    const eventId = await addEvent(tx, c.id, actorId, 'undecided', { reason });
    if (c.decided)
      await owe(tx, c, eventId, await dropOwed(tx, c, c.decided.eventId, actorId), actorId);
    await unkeep(tx, c);
    await moveCase(tx, c, { decision: null }, { actorId });
    return {
      decision: c.decision,
      partyNotified: notified,
      // A case a party or a step moved to a terminal state stays closed.
      partyEnded: !!c.def && isTerminalState(c.def, c.state),
    };
  });
  logToAxiom({ name: 'cases.reopen', payload: { publicRef, decision: result.decision, actorId } });
  return { partyNotified: result.partyNotified, partyEnded: result.partyEnded };
}

/** Records that a person read what a party sent after the Decision; the Decision stands. */
export async function reviewLateInfo(
  publicRef: string,
  { seen }: { seen: number },
  { actorId, db = casesDb() }: Deps
) {
  await db.transaction().execute(async (tx) => {
    const c = await tx
      .selectFrom('case_record')
      .select(['id', 'decision'])
      .where('public_ref', '=', publicRef)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new CaseDecideRefusedError('No such case.', 404);
    const { latest } = await tx
      .selectNoFrom(lateInfoSql(c.id, sql`${c.decision}::text`).as('latest'))
      .executeTakeFirstOrThrow();
    if (latest === null)
      throw new CaseDecideRefusedError('There is no new information to review.', 409);
    if (Number(latest) !== seen)
      throw new CaseDecideRefusedError(
        'Something newer arrived after you opened this page. Reload and read it first.',
        409
      );
    await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        actor_id: actorId,
        type: 'late-info-reviewed',
        data: JSON.stringify({ seen }),
      })
      .execute();
  });
  logToAxiom({ name: 'cases.review-late-info', payload: { publicRef, actorId } });
}

const RULING_REF = /\b\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{8}\b|\bhub:(?:decision|request):[\w-]+/i;

type Refusal = new (message: string, status: 404 | 409) => Error;

export async function lockRemovalClaim(
  tx: CasesDb,
  publicRef: string,
  refuse: { Error: Refusal; process: string } = {
    Error: CaseValidityRefusedError,
    process: 'Only cases that ask for an item to come down record Valid here.',
  }
) {
  const c = await tx
    .selectFrom('case_record')
    .select(['id', 'process_key', 'received_at', 'valid_at'])
    .where('public_ref', '=', publicRef)
    .forUpdate()
    .executeTakeFirst();
  if (!c) throw new refuse.Error('No such case.', 404);
  if (!isRemovalClaimProcess(c.process_key)) throw new refuse.Error(refuse.process, 409);
  return c;
}

/** Enters the time Legal ruled the notice valid. Keep it out of deadline maths: it can be backdated. */
export async function recordValidity(
  publicRef: string,
  input: { validAt: string; note: string },
  { actorId, db = casesDb() }: Deps
) {
  const note = input.note.trim();
  if (!RULING_REF.test(note))
    throw new CaseValidityRefusedError('Name the ruling by its mail or decision id.', 400);
  const validAt = readEnteredTime(input.validAt, 'ruling time');
  if (typeof validAt === 'string') throw new CaseValidityRefusedError(validAt, 400);

  const eventId = await db.transaction().execute(async (tx) => {
    const c = await lockRemovalClaim(tx, publicRef);
    if (c.valid_at)
      throw new CaseValidityRefusedError(
        `Valid is already recorded (${new Date(c.valid_at).toISOString()}). Clear it first.`,
        409
      );
    if (validAt < new Date(c.received_at))
      throw new CaseValidityRefusedError(
        `The ruling time is before the case was received (${new Date(
          c.received_at
        ).toISOString()}).`,
        400
      );
    // Removal forms ask for a before-Valid reason only while Valid is set, so one recorded before any has none.
    const early = await tx
      .selectFrom('case_target')
      .select(['id', 'acted_at'])
      .where('case_id', '=', c.id)
      .where('state', '=', 'Removed')
      .where('acted_at', '<', validAt)
      .where(
        sql<boolean>`coalesce((
          SELECT e.data->>'beforeValidReason' FROM case_event e
          WHERE e.case_target_id = case_target.id AND e.type = 'target_removed'
          ORDER BY e.id DESC LIMIT 1
        ), '') = ''`
      )
      .executeTakeFirst();
    if (early)
      throw new CaseValidityRefusedError(
        `A target was recorded Removed at ${new Date(
          early.acted_at!
        ).toISOString()}, before this ruling. Clear that removal, record Valid, then record the removal again with its reason.`,
        409
      );

    const updated = await tx
      .updateTable('case_record')
      .set({ valid_at: validAt.toISOString(), updated_at: sql`now()` })
      .where('id', '=', c.id)
      .where('valid_at', 'is', null)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`recordValidity: no row updated for ${publicRef}`);
    const event = await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        actor_id: actorId,
        type: 'valid_set',
        data: JSON.stringify({ validAt: validAt.toISOString(), note }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return Number(event.id);
  });
  logToAxiom({ name: 'cases.validity', payload: { publicRef, actorId, type: 'valid_set' } });
  return { eventId };
}

/** Clears a recorded Valid; the event keeps what was cleared, and by whom it had been entered. */
export async function clearValidity(
  publicRef: string,
  input: { reason: string },
  { actorId, db = casesDb() }: Deps
) {
  const reason = input.reason.trim();
  if (!reason) throw new CaseValidityRefusedError('Say why Valid is being cleared.', 400);
  const eventId = await db.transaction().execute(async (tx) => {
    const c = await lockRemovalClaim(tx, publicRef);
    if (!c.valid_at) throw new CaseValidityRefusedError('Valid is not recorded on this case.', 409);
    const setBy = await tx
      .selectFrom('case_event')
      .select('actor_id')
      .where('case_id', '=', c.id)
      .where('type', '=', 'valid_set')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const updated = await tx
      .updateTable('case_record')
      .set({ valid_at: null, updated_at: sql`now()` })
      .where('id', '=', c.id)
      .where('valid_at', 'is not', null)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`clearValidity: no row updated for ${publicRef}`);
    const event = await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        actor_id: actorId,
        type: 'valid_cleared',
        data: JSON.stringify({
          reason,
          was: { validAt: new Date(c.valid_at).toISOString(), setBy: setBy?.actor_id ?? null },
        }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return Number(event.id);
  });
  logToAxiom({ name: 'cases.validity', payload: { publicRef, actorId, type: 'valid_cleared' } });
  return { eventId };
}

/** When the moderator decided: `decided_at` may be older, kept from a party or a step ending the case. */
export const decisionAtSql = (caseId: unknown) =>
  sql<
    string | null
  >`(SELECT max(e.at) FROM case_event e WHERE e.case_id = ${caseId} AND e.type = 'decided')`;

/** An event (`alias`) a party sent since the Decision was made or its new information last reviewed. */
export const isLateInfoSql = (alias: string, caseId: unknown) => sql<boolean>`(
  ${sql.ref(`${alias}.case_id`)} = ${caseId} AND ${sql.ref(`${alias}.data`)}->>'partyId' IS NOT NULL
  AND ${sql.ref(`${alias}.id`)} > (SELECT COALESCE(max(d.id), 0) FROM case_event d
    WHERE d.case_id = ${caseId} AND d.type IN ('decided', 'late-info-reviewed'))
)`;

/**
 * The newest thing a party sent since the Decision was made or its new information last reviewed; null
 * for none, or an undecided case. The value is the event id, for `reviewLateInfo` to check against.
 */
export const lateInfoSql = (caseId: unknown, decision: unknown) => sql<string | null>`(
  SELECT max(e.id) FROM case_event e
  WHERE ${decision} IS NOT NULL AND ${isLateInfoSql('e', caseId)}
)`;

/** Whether a notice to anyone was sent at or after the case's latest `decided` event. */
export const partyNotifiedSql = (caseId: unknown) => sql<boolean>`EXISTS (
  SELECT 1 FROM case_notice n
  WHERE n.case_id = ${caseId} AND n.sent_at IS NOT NULL AND n.sent_at >= ${decisionAtSql(caseId)}
)`;
