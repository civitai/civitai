import { sql } from 'kysely';
import { logToAxiom } from '../axiom';
import { CaseDecideRefusedError } from './case-decide';
import { UNDONE_STATE } from './backlog-import';
import { casesDb, type CasesDb } from './cases.db';

type Deps = { actorId: number; db?: CasesDb };

/**
 * The cases a moderator linked to this one, by hand. Kept apart from `related_case_id`, which filing
 * sets for a possible duplicate. The newest event per case says whether it is linked now. An undone
 * import is left out: it was emptied, and the corrected file gives the case a new reference.
 */
export async function linkedCases(caseId: number, db: CasesDb) {
  const { rows } = await sql<{ ref: string; at: string; actor_id: number | null }>`
    SELECT l.ref, l.at, l.actor_id FROM (
      SELECT DISTINCT ON (e.data->>'ref') e.data->>'ref' AS ref, e.at, e.actor_id, e.type
      FROM case_event e
      WHERE e.case_id = ${caseId} AND e.type IN ('case_linked', 'case_unlinked')
      ORDER BY e.data->>'ref', e.id DESC
    ) l
    JOIN case_record r ON r.public_ref = l.ref AND r.state <> ${UNDONE_STATE}
    WHERE l.type = 'case_linked'
    ORDER BY l.ref`.execute(db);
  return rows.map((l) => ({
    ref: l.ref,
    at: new Date(l.at).toISOString(),
    actorId: l.actor_id,
  }));
}

/** Links two cases, or removes the link, with one event on each so both pages say the same. */
async function setLink(
  publicRef: string,
  otherRef: string,
  link: boolean,
  { actorId, db = casesDb() }: Deps
) {
  if (publicRef === otherRef)
    throw new CaseDecideRefusedError('That is this case. Enter the other case.', 409);
  const type = link ? 'case_linked' : 'case_unlinked';
  await db.transaction().execute(async (tx) => {
    // In id order, so linking A to B and B to A at once cannot deadlock. NO KEY, so it does not block
    // the event inserts of the clock tick, which visits cases in its own order.
    const pair = await tx
      .selectFrom('case_record')
      .select(['id', 'public_ref'])
      .where('public_ref', 'in', [publicRef, otherRef])
      .where('state', '<>', UNDONE_STATE)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
    const self = pair.find((c) => c.public_ref === publicRef);
    const other = pair.find((c) => c.public_ref === otherRef);
    if (!self) throw new CaseDecideRefusedError('No such case.', 404);
    if (!other) throw new CaseDecideRefusedError(`No case has the reference ${otherRef}.`, 404);
    const linked = (await linkedCases(Number(self.id), tx)).some((l) => l.ref === otherRef);
    if (linked === link)
      throw new CaseDecideRefusedError(
        link ? `${otherRef} is already linked.` : `${otherRef} is not linked.`,
        409
      );
    await tx
      .insertInto('case_event')
      .values(
        [
          { case_id: self.id, ref: other.public_ref },
          { case_id: other.id, ref: self.public_ref },
        ].map(({ case_id, ref }) => ({
          case_id,
          actor_id: actorId,
          type,
          data: JSON.stringify({ ref }),
        }))
      )
      .execute();
  });
  logToAxiom({ name: 'cases.link', payload: { publicRef, otherRef, actorId, type } });
}

export const linkCase = (publicRef: string, otherRef: string, deps: Deps) =>
  setLink(publicRef, otherRef, true, deps);

export const unlinkCase = (publicRef: string, otherRef: string, deps: Deps) =>
  setLink(publicRef, otherRef, false, deps);
