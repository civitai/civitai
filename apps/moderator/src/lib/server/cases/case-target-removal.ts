import { sql } from 'kysely';
import { caseDecisionLabel } from '@civitai/moderation';
import { logToAxiom } from '../axiom';
import { lockCase, removalStep } from './case-state';
import { NOTHING_REMOVED } from './decision-rules';
import { casesDb, type CasesDb } from './cases.db';
import { lockRemovalClaim } from './case-decide';
import { readEnteredTime } from './case-time';
import { ownerStatusNote } from '$lib/cases/owner-status';
import type { TargetLive, readTargetLive } from './case-target-live';

export class CaseTargetRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

export type RemovalInput = {
  /** The target state the page showed. */
  seen: string;
  actedAt: string;
  note: string;
  beforeValidReason?: string | null;
};

type Deps = { actorId: number; db?: CasesDb };

async function lockTarget(tx: CasesDb, publicRef: string, targetId: number) {
  const c = await lockRemovalClaim(tx, publicRef, {
    Error: CaseTargetRefusedError,
    process: 'Only cases that ask for an item to come down record a removal here.',
  });
  const t = await tx
    .selectFrom('case_target')
    .select(['id', 'state', 'url', 'entity_type', 'entity_id', 'acted_at', 'acted_by_id'])
    .where('id', '=', targetId)
    .where('case_id', '=', c.id)
    .forUpdate()
    .executeTakeFirst();
  if (!t) throw new CaseTargetRefusedError('No such target on this case.', 404);
  return { c, t };
}

const touchCase = (tx: CasesDb, caseId: number) =>
  // /api/cases/feed pages on updated_at, so a target-only change must move it.
  tx
    .updateTable('case_record')
    .set({ updated_at: sql`now()` })
    .where('id', '=', caseId)
    .execute();

/**
 * Records a removal already made in the mod tools: the page does not remove anything or send notices.
 * The live site is read first, and a target still up is refused, so the record can't say Removed while
 * the item is live. A type this can't read is allowed only on the note's word.
 */
export async function recordTargetRemoval(
  publicRef: string,
  targetId: number,
  input: RemovalInput,
  { actorId, db = casesDb(), readLive }: Deps & { readLive: typeof readTargetLive }
) {
  const note = input.note.trim();
  if (!note) throw new CaseTargetRefusedError('Say how the removal was made.', 400);
  const beforeValidReason = input.beforeValidReason?.trim() || null;
  const actedAt = readEnteredTime(input.actedAt, 'removal time');
  if (typeof actedAt === 'string') throw new CaseTargetRefusedError(actedAt, 400);

  // Read before the transaction, so the case row is not held locked across the main-site read.
  const target = await db
    .selectFrom('case_target as t')
    .innerJoin('case_record as c', 'c.id', 't.case_id')
    .select(['t.url', 't.entity_type', 't.entity_id'])
    .where('c.public_ref', '=', publicRef)
    .where('t.id', '=', targetId)
    .executeTakeFirst();
  if (!target) throw new CaseTargetRefusedError('No such target on this case.', 404);
  let live: TargetLive;
  try {
    live = await readLive(target);
  } catch (error) {
    logToAxiom({
      name: 'cases.removal.live-read-failed',
      type: 'error',
      payload: { publicRef, targetId, error: String(error) },
    });
    throw new CaseTargetRefusedError("Couldn't confirm the item is down; try again.", 503);
  }
  if (live.kind === 'up')
    throw new CaseTargetRefusedError(
      live.ownerStatus
        ? `This item is ${ownerStatusNote(live.ownerStatus)} Take it down in the mod tools first.`
        : 'This item is still live on the site; remove it in the mod tools first. If you just did, wait a minute and try again.',
      409
    );

  const recorded = await db.transaction().execute(async (tx) => {
    const { c, t } = await lockTarget(tx, publicRef, targetId);
    if (t.state !== input.seen)
      throw new CaseTargetRefusedError(
        `This target is ${t.state} now, not ${input.seen}. Reload to see it.`,
        409
      );
    if (t.state !== 'Pending')
      throw new CaseTargetRefusedError(
        `This target is ${t.state}; only Pending can be marked Removed.`,
        409
      );
    if (actedAt < new Date(c.received_at))
      throw new CaseTargetRefusedError(
        `The removal time is before the case was received (${new Date(
          c.received_at
        ).toISOString()}).`,
        400
      );
    if (c.valid_at && actedAt < new Date(c.valid_at) && !beforeValidReason)
      throw new CaseTargetRefusedError(
        `The removal time is before the validity ruling (${new Date(
          c.valid_at
        ).toISOString()}). Say why it was removed first.`,
        400
      );

    const updated = await tx
      .updateTable('case_target')
      .set({ state: 'Removed', acted_at: actedAt.toISOString(), acted_by_id: actorId })
      .where('id', '=', t.id)
      .where('state', '=', 'Pending')
      .executeTakeFirst();
    if (!updated.numUpdatedRows)
      throw new Error(`recordTargetRemoval: no row updated for ${targetId}`);
    await touchCase(tx, c.id);
    const event = await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        case_target_id: t.id,
        actor_id: actorId,
        type: 'target_removed',
        data: JSON.stringify({
          actedAt: actedAt.toISOString(),
          confirmedBy: live.kind === 'down' ? 'live-read' : 'note',
          note,
          beforeValidReason,
        }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { eventId: Number(event.id), confirmedBy: live.kind === 'down' ? 'live-read' : 'note' };
  });
  logToAxiom({
    name: 'cases.removal',
    payload: { publicRef, targetId, actorId, type: 'target_removed' },
  });
  return recorded;
}

/**
 * Puts a wrongly recorded removal back to Pending. It changes only the record, never the site; on a
 * copyright case the target takes copy verdicts again.
 */
export async function clearTargetRemoval(
  publicRef: string,
  targetId: number,
  input: { reason: string },
  { actorId, db = casesDb() }: Deps
) {
  const reason = input.reason.trim();
  if (!reason) throw new CaseTargetRefusedError('Say why the removal is being cleared.', 400);
  const eventId = await db.transaction().execute(async (tx) => {
    const { c, t } = await lockTarget(tx, publicRef, targetId);
    if (t.state !== 'Removed')
      throw new CaseTargetRefusedError(
        `This target is ${t.state}; only Removed can be cleared.`,
        409
      );
    const state = await lockCase(tx, publicRef);
    const removal = removalStep(state);
    if (removal) throw new CaseTargetRefusedError(`Undo the step "${removal.label}" first.`, 409);
    if (state.def && state.decision && !NOTHING_REMOVED.has(state.decision))
      throw new CaseTargetRefusedError(
        `The Decision is ${caseDecisionLabel(
          state.decision
        )}. Reopen the case, or undo the step that made the Decision, first.`,
        409
      );
    const updated = await tx
      .updateTable('case_target')
      .set({ state: 'Pending', acted_at: null, acted_by_id: null })
      .where('id', '=', t.id)
      .where('state', '=', 'Removed')
      .executeTakeFirst();
    if (!updated.numUpdatedRows)
      throw new Error(`clearTargetRemoval: no row updated for ${targetId}`);
    await touchCase(tx, c.id);
    const event = await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        case_target_id: t.id,
        actor_id: actorId,
        type: 'target_removal_cleared',
        data: JSON.stringify({
          reason,
          was: {
            actedAt: t.acted_at ? new Date(t.acted_at).toISOString() : null,
            actedBy: t.acted_by_id,
          },
        }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return Number(event.id);
  });
  logToAxiom({
    name: 'cases.removal',
    payload: { publicRef, targetId, actorId, type: 'target_removal_cleared' },
  });
  return { eventId };
}
