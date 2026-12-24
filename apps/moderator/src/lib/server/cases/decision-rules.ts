import { logToAxiom } from '../axiom';
import { readEnteredTime } from './case-time';
import type { TargetLive } from './case-target-live';
import { CaseStepRefusedError, type CaseState } from './case-state';
import type { CasesDb } from './cases.db';
import { DMCA_COUNTER_NOTICE } from './process-keys';

/** When the last known identical copy came down, or that none was found. */
export type CopiesInput = { none: true } | { downAt: string };

export type ReadLive = (t: {
  url: string;
  entity_type: string | null;
  entity_id: number | null;
}) => Promise<TargetLive>;

export type TargetRow = { id: number; state: string; acted_at: unknown };
export type LiveReads = Map<number, TargetLive>;

const LIVE_READS_AT_ONCE = 10;

/** Decisions that say nothing was removed, so none of them relies on an item being down. */
export const NOTHING_REMOVED: ReadonlySet<string> = new Set([
  'rejected',
  'not_actionable',
  'withdrawn',
]);

/** Reads every item on the live site, before the transaction, so no case row is locked meanwhile. */
export async function readTargetsLive(
  db: CasesDb,
  publicRef: string,
  readLive: ReadLive
): Promise<LiveReads> {
  const rows = await db
    .selectFrom('case_target as t')
    .innerJoin('case_record as c', 'c.id', 't.case_id')
    .select(['t.id', 't.url', 't.entity_type', 't.entity_id'])
    .where('c.public_ref', '=', publicRef)
    .execute();
  try {
    const live: LiveReads = new Map();
    for (let i = 0; i < rows.length; i += LIVE_READS_AT_ONCE)
      await Promise.all(
        rows
          .slice(i, i + LIVE_READS_AT_ONCE)
          .map(async (t) => live.set(Number(t.id), await readLive(t)))
      );
    return live;
  } catch (error) {
    logToAxiom({
      name: 'cases.step.live-read-failed',
      type: 'error',
      payload: { publicRef, error: String(error) },
    });
    throw new CaseStepRefusedError("Couldn't read the items on the live site; try again.", 503);
  }
}

export const targetsOf = async (tx: CasesDb, caseId: number): Promise<TargetRow[]> =>
  (
    await tx
      .selectFrom('case_target')
      .select(['id', 'state', 'acted_at'])
      .where('case_id', '=', caseId)
      .orderBy('id')
      .execute()
  ).map((t) => ({ ...t, id: Number(t.id) }));

const ids = (rows: TargetRow[]) => rows.map((t) => `#${t.id}`).join(', ');

/** Refuses while an item recorded Removed is up again. */
function refuseBackUp(removed: TargetRow[], live: LiveReads) {
  // An item this read never saw was added since, and `seen` refuses that page.
  const up = removed.filter((t) => live.get(t.id)?.kind === 'up');
  if (up.length)
    throw new CaseStepRefusedError(
      `Recorded Removed but live on the site now: ${ids(up)}. Take it down first.`,
      409
    );
}

export function requireTime(raw: string, what: string, receivedAt?: Date) {
  const at = readEnteredTime(raw, what);
  if (typeof at === 'string') throw new CaseStepRefusedError(at, 400);
  if (receivedAt && at < receivedAt)
    throw new CaseStepRefusedError(`The ${what} is before the case was received.`, 400);
  return at;
}

/** When the content came down: the last item, or the last identical copy if that was later. */
function contentDownAt(c: CaseState, removed: TargetRow[], copies: CopiesInput | undefined) {
  if (c.intimate && !copies)
    throw new CaseStepRefusedError(
      'Check for known identical copies first: enter when the last one came down, or that none was found.',
      400
    );
  const times = removed.map((t) => new Date(t.acted_at as string).getTime());
  if (c.intimate && copies && 'downAt' in copies)
    times.push(requireTime(copies.downAt, 'time the last copy came down', c.receivedAt).getTime());
  return new Date(Math.max(...times)).toISOString();
}

/** Every item is recorded Removed and none reads as live; returns when the content came down. */
export function requireAllDown(
  c: CaseState,
  targets: TargetRow[],
  live: LiveReads,
  copies: CopiesInput | undefined
) {
  if (!targets.length) throw new CaseStepRefusedError('This case has no items to remove.', 409);
  const left = targets.filter((t) => t.state !== 'Removed');
  if (left.length) throw new CaseStepRefusedError(`Not recorded Removed yet: ${ids(left)}.`, 409);
  refuseBackUp(targets, live);
  return contentDownAt(c, targets, copies);
}

export type DecisionInput = {
  decision: string;
  reason?: string | null;
  copies?: CopiesInput;
  /** Items marked not accepted, one by one. */
  notAccepted?: number[];
};

/** Why this Decision can't be made on the case whatever its items say; null if it can. */
export function decisionBlocked(c: CaseState, decision: string) {
  if (c.process_key === DMCA_COUNTER_NOTICE) {
    if (decision === 'removed' || decision === 'partial')
      return 'A counter-notice does not end as Removed.';
    if (c.state !== c.def?.initialState && decision !== 'withdrawn')
      return 'This counter-notice was forwarded: use the steps, or Withdrawn.';
  }
  if (decision === 'restricted' && c.intimate)
    return 'Restricted is never right on an intimate-image case.';
  return null;
}

/**
 * The rules for a Decision a person picks. A step that always means Removed only needs every item
 * down, and the key API refuses some Decisions before it gets here.
 */
export function checkDecision(
  c: CaseState,
  input: DecisionInput,
  targets: TargetRow[],
  live: LiveReads
): { contentDownAt: string | null; kept: number[]; reason: string } {
  const refuse = (message: string): never => {
    throw new CaseStepRefusedError(message, 409);
  };
  const reason = input.reason?.trim();
  if (!reason)
    throw new CaseStepRefusedError(
      'Give a reason: cover items not accepted, items still up and notices not sent.',
      400
    );
  const { decision } = input;
  const blocked = decisionBlocked(c, decision);
  if (blocked) refuse(blocked);
  if (decision === 'removed')
    return { contentDownAt: requireAllDown(c, targets, live, input.copies), kept: [], reason };
  if (decision === 'partial') {
    const removed = targets.filter((t) => t.state === 'Removed');
    const rest = targets.filter((t) => t.state !== 'Removed');
    if (!removed.length) refuse('Partly removed needs at least one item recorded Removed.');
    if (!rest.length) refuse('Every item is Removed: decide Removed.');
    const marked = new Set(input.notAccepted ?? []);
    const unmarked = rest.filter((t) => !marked.has(t.id));
    if (unmarked.length) refuse(`Mark each of these not accepted, or remove it: ${ids(unmarked)}.`);
    refuseBackUp(removed, live);
    return {
      contentDownAt: contentDownAt(c, removed, input.copies),
      kept: rest.filter((t) => t.state === 'Pending').map((t) => t.id),
      reason,
    };
  }
  if (!NOTHING_REMOVED.has(decision))
    refuseBackUp(
      targets.filter((t) => t.state === 'Removed'),
      live
    );
  return { contentDownAt: null, kept: [], reason };
}

export async function keepTargets(tx: CasesDb, caseId: number, kept: number[], actorId: number) {
  if (kept.length)
    await tx
      .updateTable('case_target')
      .set({ state: 'Kept', acted_at: new Date().toISOString(), acted_by_id: actorId })
      .where('case_id', '=', caseId)
      .where('id', 'in', kept)
      .where('state', '=', 'Pending')
      .execute();
}
