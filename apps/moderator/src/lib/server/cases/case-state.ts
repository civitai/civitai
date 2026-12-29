import { sql } from 'kysely';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import { addBusinessDays, caseClocks, INTIMATE_CLOCK, type ClockFacts } from './case-clocks';
import type { CasesDb } from './cases.db';
import { DMCA_NOTICE, INTIMATE_IMAGE_REMOVAL } from './process-keys';

/** A refusal the page shows as is. */
export class CaseStepRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

/** Events that change what a step or a Decision was judged on; a page older than the last one is stale. */
const MATERIAL_EVENTS = [
  'step',
  'step_undone',
  'owed_closed',
  'target_removed',
  'target_removal_cleared',
  'valid_set',
  'valid_cleared',
  'verdict_set',
  'decided',
  'undecided',
  'intimate_marked',
  'intimate_unmarked',
] as const;

/** What a page must send back as `seen`. */
export const lastMaterialEventSql = (caseId: unknown) => sql<string>`(
  SELECT COALESCE(max(e.id), 0) FROM case_event e
  WHERE e.case_id = ${caseId}
    AND (e.type IN (${sql.join([...MATERIAL_EVENTS])}) OR e.data->>'partyId' IS NOT NULL)
)`;

export const refuseStale = (seen: number, current: unknown) => {
  if (Number(current) !== seen)
    throw new CaseStepRefusedError(
      'This case changed after you opened the page. Reload and read it first.',
      409
    );
};

/** Owed rows nobody has settled. `alias` is the case_event alias. */
const openOwed = (alias: string) => sql<boolean>`${sql.ref(
  `${alias}.type`
)} = 'owed' AND NOT EXISTS (
  SELECT 1 FROM case_event x WHERE x.case_id = ${sql.ref(`${alias}.case_id`)}
    AND x.type = 'owed_closed' AND x.data->>'owed' = ${sql.ref(`${alias}.id`)}::text
)`;
export const owedCountSql = (caseId: unknown) =>
  sql<number>`(SELECT count(*)::int FROM case_event o WHERE o.case_id = ${caseId} AND ${openOwed(
    'o'
  )})`;

type StepData = {
  stepId: string;
  label: string;
  from: string;
  to: string;
  contentDownAt?: string | null;
};
export type StandingStep = StepData & { eventId: number };

export type OwedItem = {
  key: string;
  label: string;
  to: string;
  since: string;
  overdueAt?: string | null;
  unsentReason?: string | null;
};
export type OpenOwed = OwedItem & { id: number; source: number };

type Row = {
  id: number;
  process_key: string;
  state: string;
  decision: string | null;
  received_at: unknown;
  decided_at: unknown;
  import_batch_id: string | null;
  source: string;
  definition_version_id: number | null;
};

/** What a case's events say now: its standing steps, its intimate-image mark and what is still owed. */
async function readFacts(db: CasesDb, c: Row) {
  const version = c.definition_version_id
    ? await db
        .selectFrom('process_definition_version')
        .select('definition')
        .where('id', '=', c.definition_version_id)
        .executeTakeFirst()
    : undefined;
  const parsed = processDefinitionSchema.safeParse(version?.definition);
  // An import carries its own state words, so no definition's steps or clocks apply to it.
  const def =
    parsed.success && c.import_batch_id === null && c.source !== 'import' ? parsed.data : null;
  const events = await db
    .selectFrom('case_event')
    .select(['id', 'type', 'data'])
    .where('case_id', '=', c.id)
    .where('type', 'in', [
      'step',
      'step_undone',
      'decided',
      'undecided',
      'intimate_marked',
      'intimate_unmarked',
    ])
    .orderBy('id')
    .execute();
  let steps: StandingStep[] = [];
  let marked = false;
  let everMarked = false;
  let decided: { eventId: number; step: number | null; kept: number[] } | null = null;
  for (const e of events) {
    const data = (e.data ?? {}) as Record<string, unknown>;
    if (e.type === 'step') steps.push({ ...(data as StepData), eventId: Number(e.id) });
    else if (e.type === 'step_undone') steps = steps.filter((s) => s.eventId !== data.step);
    else if (e.type === 'decided')
      decided = {
        eventId: Number(e.id),
        step: (data.step as number | undefined) ?? null,
        kept: (data.kept as number[] | undefined) ?? [],
      };
    else if (e.type === 'undecided') decided = null;
    else {
      marked = e.type === 'intimate_marked';
      everMarked = true;
    }
  }
  const owed = await db
    .selectFrom('case_event as o')
    .select(['o.id', 'o.data'])
    .where('o.case_id', '=', c.id)
    .where(openOwed('o'))
    .orderBy('o.id')
    .execute();
  return {
    def,
    steps,
    marked,
    everMarked,
    decided,
    owed: owed.map((o) => ({ ...(o.data as Omit<OpenOwed, 'id'>), id: Number(o.id) })),
  };
}

const RECORD = [
  'id',
  'process_key',
  'state',
  'decision',
  'received_at',
  'decided_at',
  'import_batch_id',
  'source',
  'definition_version_id',
] as const;

const withFacts = async (db: CasesDb, row: Row) => {
  const c = { ...row, id: Number(row.id), receivedAt: new Date(row.received_at as string) };
  const facts = await readFacts(db, c);
  return {
    ...c,
    ...facts,
    /** The 48 hours, and the check for identical copies, apply. */
    intimate: facts.marked || c.process_key === INTIMATE_IMAGE_REMOVAL,
  };
};
export type CaseState = Awaited<ReturnType<typeof withFacts>>;

/** The step that recorded the content as down, if one stands. */
export const removalStep = (c: CaseState) => c.steps.find((s) => s.contentDownAt);

/** The case and what its events say, with its row locked, so two presses can't both pass a check. */
export async function lockCase(tx: CasesDb, publicRef: string): Promise<CaseState> {
  const row = await tx
    .selectFrom('case_record')
    .select(RECORD)
    .where('public_ref', '=', publicRef)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new CaseStepRefusedError('No such case.', 404);
  return withFacts(tx, row);
}

/** The same, unlocked, for the page. */
export async function readCase(db: CasesDb, publicRef: string) {
  const row = await db
    .selectFrom('case_record')
    .select([...RECORD, lastMaterialEventSql(sql.ref('case_record.id')).as('seen')])
    .where('public_ref', '=', publicRef)
    .executeTakeFirst();
  return row ? { ...(await withFacts(db, row)), seen: Number(row.seen) } : null;
}

export async function lastMaterialEvent(tx: CasesDb, caseId: number) {
  const { last } = await tx
    .selectNoFrom(lastMaterialEventSql(caseId).as('last'))
    .executeTakeFirstOrThrow();
  return Number(last);
}

export async function addEvent(
  tx: CasesDb,
  caseId: number,
  actorId: number | null,
  type: string,
  data: Record<string, unknown> = {}
) {
  const e = await tx
    .insertInto('case_event')
    .values({ case_id: caseId, actor_id: actorId, type, data: JSON.stringify(data) })
    .returning('id')
    .executeTakeFirstOrThrow();
  return Number(e.id);
}

const clockFacts = (c: CaseState): ClockFacts => ({
  receivedAt: c.receivedAt,
  state: c.state,
  decision: c.decision,
  standingSteps: c.steps.map((s) => s.stepId),
  treatedAsIntimate: c.marked,
});

/**
 * The one writer of a filed case's state, Decision and deadlines, apart from the revert script. The
 * deadlines come from `caseClocks`, never from what was stored before, so an undo can't bring back a
 * stale one; `decided_at` keeps its first value while the case stays closed. A clock that runs again
 * writes `clock_restarted`, so case-tick can alert on the same deadline again.
 */
export async function moveCase(
  tx: CasesDb,
  c: CaseState,
  change: {
    state?: string;
    decision?: string | null;
    steps?: StandingStep[];
    marked?: boolean;
  },
  { actorId, at = new Date() }: { actorId: number | null; at?: Date }
) {
  const next: CaseState = { ...c, ...change };
  const set: Record<string, unknown> = {
    state: next.state,
    decision: next.decision,
    updated_at: sql`now()`,
  };
  if (actorId !== null && change.decision) set.handled_by_id = actorId;
  if (c.def) {
    const before = caseClocks(c.def, clockFacts(c));
    const after = caseClocks(c.def, clockFacts(next));
    set.due_at = after.due?.toISOString() ?? null;
    set.warn_at = after.warn?.toISOString() ?? null;
    set.decided_at = after.closed
      ? sql`COALESCE(decided_at, ${at.toISOString()}::timestamptz)`
      : null;
    const restarted = after.running.filter(
      (id) =>
        !before.running.includes(id) &&
        !(id === INTIMATE_CLOCK && !c.everMarked) &&
        // Taking the mark off brings back a deadline that never stopped, so it is no restart.
        change.marked !== false
    );
    if (restarted.length)
      await addEvent(tx, c.id, actorId, 'clock_restarted', { clocks: restarted });
  } else
    set.decided_at = next.decision
      ? sql`COALESCE(decided_at, ${at.toISOString()}::timestamptz)`
      : null;
  const updated = await tx
    .updateTable('case_record')
    .set(set)
    .where('id', '=', c.id)
    .executeTakeFirst();
  if (!updated.numUpdatedRows) throw new Error(`moveCase: no row updated for case ${c.id}`);
}

type Settled = { sentAt: string; id: string } | { reason: string };

export const closeOwed = (
  tx: CasesDb,
  c: CaseState,
  actorId: number,
  owed: number,
  outcome:
    | { how: 'done'; sentAt: string; id: string }
    | { how: 'skipped'; reason: string }
    | { how: 'undone' }
) => addEvent(tx, c.id, actorId, 'owed_closed', { owed, ...outcome });

/** Lists what the event `source` leaves to do by hand; one already sent is settled at once. */
export async function owe(
  tx: CasesDb,
  c: CaseState,
  source: number,
  items: (OwedItem & { settled?: Settled })[],
  actorId: number
) {
  for (const { settled, ...item } of items) {
    const id = await addEvent(tx, c.id, actorId, 'owed', {
      ...item,
      source,
      ...(settled && 'reason' in settled ? { unsentReason: settled.reason } : {}),
    });
    if (settled && 'sentAt' in settled)
      await closeOwed(tx, c, actorId, id, { how: 'done', ...settled });
  }
}

const UPLOADER_REMOVED = 'to-uploader-removed';
const UPLOADER_KEY = `notice:${UPLOADER_REMOVED}`;

/**
 * Drops what `source` still owed, and asks for a correction if a notice of it already went out. While a
 * removal step stands the uploader must still be told, so that notice moves to the step instead.
 */
export async function dropOwed(tx: CasesDb, c: CaseState, source: number, actorId: number) {
  const removal = removalStep(c)?.eventId;
  const heir = removal === source ? undefined : removal;
  for (const { id, source: from, ...item } of c.owed) {
    if (from !== source) continue;
    await closeOwed(tx, c, actorId, id, { how: 'undone' });
    if (heir && item.key === UPLOADER_KEY) await owe(tx, c, heir, [item], actorId);
  }
  const { rows } = await sql<{
    item: OwedItem & { source: number };
    sent: { sentAt: string; id: string };
  }>`
    SELECT o.data AS item, x.data AS sent
    FROM case_event o JOIN case_event x ON x.case_id = o.case_id
      AND x.type = 'owed_closed' AND x.data->>'owed' = o.id::text AND x.data->>'how' = 'done'
    WHERE o.case_id = ${c.id} AND o.type = 'owed' AND o.data->>'source' = ${String(source)}
      AND o.data->>'key' LIKE 'notice:%'
    ORDER BY o.id`.execute(tx);
  const corrections: OwedItem[] = [];
  for (const { item, sent } of rows) {
    const { source: _, ...owed } = item;
    if (heir && owed.key === UPLOADER_KEY)
      await owe(tx, c, heir, [{ ...owed, settled: { sentAt: sent.sentAt, id: sent.id } }], actorId);
    else
      corrections.push({
        key: `correction:${owed.label}`,
        label: `Send a correction for: ${owed.label}`,
        to: owed.to,
        since: new Date().toISOString(),
      });
  }
  return corrections;
}

/** Puts items a Decision marked not accepted back to Pending. */
export async function unkeep(tx: CasesDb, c: CaseState) {
  if (!c.decided?.kept.length) return { numUpdatedRows: 0n };
  return tx
    .updateTable('case_target')
    .set({ state: 'Pending', acted_at: null, acted_by_id: null })
    .where('case_id', '=', c.id)
    .where('id', 'in', c.decided.kept)
    .where('state', '=', 'Kept')
    .executeTakeFirstOrThrow();
}

/** The by-hand item for one of the definition's notices. */
export function noticeOwed(
  c: CaseState,
  noticeId: string,
  since: string,
  contentDownAt: string | null
): OwedItem {
  const role = c.def?.notices.find((n) => n.id === noticeId)?.recipientRole ?? 'party';
  return {
    key: `notice:${noticeId}`,
    label: `Send the ${role} the notice "${noticeId}"`,
    to: role,
    since,
    overdueAt:
      c.process_key === DMCA_NOTICE && noticeId === UPLOADER_REMOVED && contentDownAt
        ? addBusinessDays(new Date(contentDownAt), 1).toISOString()
        : null,
  };
}

/** Items came down on a copyright case with no removal step to say so: their uploader must be told. */
export const uploaderOwed = (c: CaseState, since: string, contentDownAt: string | null) =>
  c.process_key === DMCA_NOTICE && !removalStep(c)
    ? [noticeOwed(c, UPLOADER_REMOVED, since, contentDownAt)]
    : [];

/** What a Decision made without a step leaves to do by hand. */
export function decisionOwes(c: CaseState, decision: string, contentDownAt: string | null) {
  const since = new Date().toISOString();
  const items: OwedItem[] = [
    { key: 'notice:outcome', label: 'Tell the parties the outcome', to: 'parties', since },
  ];
  const removed = decision === 'removed' || decision === 'partial';
  return removed ? [...items, ...uploaderOwed(c, since, contentDownAt)] : items;
}
