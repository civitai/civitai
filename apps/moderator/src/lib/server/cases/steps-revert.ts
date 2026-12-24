import { sql } from 'kysely';
import { caseClocks } from './case-clocks';
import { addEvent, lockCase, unkeep, type CaseState } from './case-state';
import type { CasesDb } from './cases.db';

/** The code before steps alerts once per case and deadline, so the same deadline would stay silent. */
const nudge = (d: Date | null) => (d ? new Date(d.getTime() + 1000).toISOString() : null);

export type RevertLine = {
  publicRef: string;
  isTest: boolean;
  /** `prepared`: ready for the old code. `person`: its state is left as it is, for someone to handle. */
  outcome: 'prepared' | 'person';
  why?: string;
  state: string;
  decision: string | null;
  dueAt: string | null;
  /** Items put back to Pending. */
  unkept: number;
  /** What is still to do by hand; the old code has no list of it. */
  owed: string[];
};

/** Why a person has to look at this case, or null when its steps can be taken back here. */
function needsPerson(c: CaseState) {
  if (!c.decision) {
    if (c.marked) return 'no Decision, treated as intimate image';
    if (c.steps.length) return 'no Decision, with steps';
    return c.owed.length ? 'no Decision, with work owed' : null;
  }
  let from = c.steps[0]?.from;
  for (const s of c.steps) {
    if (s.from !== from) return 'its state moved between steps';
    from = s.to;
  }
  return c.steps.length && c.state !== from ? 'its state moved after its last step' : null;
}

/**
 * Prepares the case tables for the code before steps, which can't undo one. Run it only once that code
 * is live. A decided case gets its state from before its steps and keeps its Decision, so the old Reopen
 * works on it; if something else moved it too, it is left for a person. No case is reopened. Each step
 * taken back is recorded as undone, so a second run leaves the case alone.
 */
export async function revertSteps(tx: CasesDb, { actorId }: { actorId: number }) {
  const refs = await tx
    .selectFrom('case_record as c')
    .select(['c.public_ref', 'c.is_test'])
    .where(
      sql<boolean>`EXISTS (SELECT 1 FROM case_event e WHERE e.case_id = c.id
        AND (e.type IN ('step', 'intimate_marked', 'owed')
          OR (e.type = 'decided' AND jsonb_array_length(COALESCE(e.data->'kept', '[]')) > 0)))`
    )
    .orderBy('c.id')
    .execute();
  const lines: RevertLine[] = [];
  for (const { public_ref: publicRef, is_test: isTest } of refs) {
    const c = await lockCase(tx, publicRef);
    const why = needsPerson(c);
    const { numUpdatedRows: unkept } = await unkeep(tx, c);
    const line = { publicRef, isTest, decision: c.decision, unkept: Number(unkept) };
    const owed = c.owed.map((o) => o.label);
    if (why || !c.def || !c.steps.length) {
      const { due_at } = await tx
        .selectFrom('case_record')
        .select('due_at')
        .where('id', '=', c.id)
        .executeTakeFirstOrThrow();
      const dueAt = due_at ? new Date(due_at as unknown as string).toISOString() : null;
      if (why) lines.push({ ...line, outcome: 'person', why, state: c.state, dueAt, owed });
      else if (unkept || owed.length)
        lines.push({ ...line, outcome: 'prepared', state: c.state, dueAt, owed });
      continue;
    }

    const state = c.steps[0].from;
    const clocks = caseClocks(c.def, {
      receivedAt: c.receivedAt,
      state,
      decision: c.decision,
      standingSteps: [],
      treatedAsIntimate: c.marked,
    });
    const dueAt = nudge(clocks.due);
    const updated = await tx
      .updateTable('case_record')
      .set({ state, due_at: dueAt, warn_at: nudge(clocks.warn), updated_at: sql`now()` })
      .where('id', '=', c.id)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`revertSteps: no row updated for ${publicRef}`);
    for (const s of [...c.steps].reverse())
      await addEvent(tx, c.id, actorId, 'step_undone', {
        step: s.eventId,
        reason: 'The release with case steps was reverted.',
      });
    lines.push({ ...line, outcome: 'prepared', state, dueAt, owed });
  }
  return lines;
}
