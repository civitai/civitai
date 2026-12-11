import { sql, type Kysely } from 'kysely';
import { sendEmailStrict } from '@civitai/email';
import type { DB } from '@civitai/db-schema/kysely';
import { escapeHtml } from '@civitai/shared/html-escape';
import { RESOLUTION_REASONS } from '@civitai/shared/resolution-reasons';
import { env } from '$env/dynamic/private';
import { logToAxiom } from '../axiom';
import { casesDb, type CasesDb } from './cases.db';
import { claimedWorkUrls } from './claimed-work';
import { targetEntityType } from './cases-tables';

/** Imported DMCA cases carry `dmca`; filed ones the form's key. */
export const TAKEDOWN_PROCESSES = ['dmca', 'dmca-notice'] as const;
const isTakedownProcess = (key: string) => (TAKEDOWN_PROCESSES as readonly string[]).includes(key);

export const VERDICTS = ['near_copy', 'style_only', 'unsure'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const TAKEDOWN_COPY_QUESTION = 'takedown.dmca.copy';

/** A refusal the page shows as is. */
export class CaseVerdictRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

/**
 * `seen` is the verdict event the reviewer's page showed (null: none). When given, a verdict recorded
 * since then refuses this one, so a second reviewer never overrides a verdict unseen.
 */
export type VerdictInput = {
  verdict: string;
  reason: string;
  note?: string | null;
  seen?: number | null;
};

/** `mainDb` is the main-site writer, passed in as intake does, so this module never opens it at import. */
type Deps = { actorId: number; origin: string; db?: CasesDb; mainDb: Kysely<DB> };

/**
 * Whether a target takes a verdict: only while Pending. Once intake has kept, removed or restored it,
 * a verdict no longer applies. The /cases queues state the same rule in SQL.
 */
export const isOpenForVerdict = (state: string) => state === 'Pending';

/** A label event answering the verdict event `e`, for a subquery aliased `l`. */
const answersVerdict = sql`l.case_target_id = e.case_target_id
          AND l.type IN ('label_saved', 'label_skipped')
          AND (l.data->>'verdictEventId')::bigint = e.id`;

export type LabelOutcome = 'saved' | 'skipped' | 'pending';

function checkInput({ verdict, reason, note }: VerdictInput) {
  if (!(VERDICTS as readonly string[]).includes(verdict))
    throw new CaseVerdictRefusedError('Pick a verdict.', 400);
  const reasons = RESOLUTION_REASONS.takedown[verdict as Verdict];
  if (!reasons.some((r) => r.value === reason))
    throw new CaseVerdictRefusedError('Pick a reason for this verdict.', 400);
  const trimmed = note?.trim() || null;
  if (verdict === 'unsure' && !trimmed)
    throw new CaseVerdictRefusedError('Say why you are unsure; Legal reads the note.', 400);
  return { verdict: verdict as Verdict, reason, note: trimmed };
}

/**
 * Records a moderator's copy verdict on one takedown target. The case_event is the record; the label
 * store gets a copy afterwards, so a label problem never loses or blocks a verdict.
 *
 * A verdict never changes the target or the case (Legal, 2026-12-11): style_only can support a decline
 * but is never one. Intake reads the notice, records the decision, and can overrule the verdict or send
 * it to Legal. Removal is likewise a separate approved run.
 */
export async function recordVerdict(
  publicRef: string,
  targetId: number,
  input: VerdictInput,
  { actorId, origin, db = casesDb(), mainDb }: Deps
) {
  const { verdict, reason, note } = checkInput(input);
  const recorded = await db.transaction().execute(async (tx) => {
    const c = await tx
      .selectFrom('case_record')
      .select(['id', 'process_key', 'decision', 'is_test'])
      .where('public_ref', '=', publicRef)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new CaseVerdictRefusedError('No such case.', 404);
    if (!isTakedownProcess(c.process_key))
      throw new CaseVerdictRefusedError('Only takedown cases take a copy verdict.', 409);
    if (c.decision)
      throw new CaseVerdictRefusedError(
        'This case is decided; reopen it to record a verdict.',
        409
      );
    const t = await tx
      .selectFrom('case_target')
      .select(['id', 'state', 'entity_type', 'entity_id'])
      .where('id', '=', targetId)
      .where('case_id', '=', c.id)
      .forUpdate()
      .executeTakeFirst();
    if (!t) throw new CaseVerdictRefusedError('No such target on this case.', 404);
    const last = await latestVerdict(tx, t.id);
    if (input.seen !== undefined && (last?.eventId ?? null) !== input.seen)
      throw new CaseVerdictRefusedError(
        'Someone recorded a verdict on this target since you loaded the page. Reload to see it.',
        409
      );
    if (!isOpenForVerdict(t.state))
      throw new CaseVerdictRefusedError(
        `This target is ${t.state}; a verdict no longer applies.`,
        409
      );

    const event = await tx
      .insertInto('case_event')
      .values({
        case_id: c.id,
        case_target_id: t.id,
        actor_id: actorId,
        type: 'verdict_set',
        data: JSON.stringify({ verdict, reason, note }),
      })
      .returning(['id', 'at'])
      .executeTakeFirstOrThrow();
    if (verdict === 'unsure')
      await tx
        .insertInto('case_event')
        .values({
          case_id: c.id,
          case_target_id: t.id,
          actor_id: actorId,
          type: 'escalated_to_legal',
          data: JSON.stringify({ verdictEventId: Number(event.id) }),
        })
        .execute();
    return {
      caseId: c.id,
      isTest: c.is_test,
      target: t,
      eventId: Number(event.id),
      at: new Date(event.at),
    };
  });

  // The verdict is committed: nothing after this may fail the action, or the page would hide it.
  let legalMailed: boolean | null = null;
  if (verdict === 'unsure') {
    legalMailed = await mailLegal(publicRef, origin, recorded.isTest);
    if (!legalMailed)
      await db
        .insertInto('case_event')
        .values({
          case_id: recorded.caseId,
          case_target_id: recorded.target.id,
          actor_id: actorId,
          type: 'legal_mail_failed',
          data: JSON.stringify({ verdictEventId: recorded.eventId }),
        })
        .execute()
        .catch((error) =>
          logToAxiom({
            name: 'cases.verdict.legal-mail-failed-unrecorded',
            type: 'error',
            payload: { publicRef, targetId, error: String(error) },
          })
        );
  }

  const job: LabelJob = {
    caseId: recorded.caseId,
    targetId: recorded.target.id,
    entityType: recorded.target.entity_type,
    entityId: recorded.target.entity_id,
    eventId: recorded.eventId,
    at: recorded.at,
    verdict,
    reason,
    actorId,
  };
  // A test case's target can be a real creator's image, and labels are permanent.
  const label = await (recorded.isTest
    ? skipLabel(db, job, 'test-case')
    : labelVerdict(job, { db, mainDb })
  ).catch((error): LabelOutcome => {
    logToAxiom({
      name: 'cases.verdict.label-error',
      type: 'error',
      payload: { targetId, eventId: recorded.eventId, error: String(error) },
    });
    return 'pending';
  });
  logToAxiom({
    name: 'cases.verdict',
    payload: { publicRef, targetId, verdict, actorId, label, legalMailed },
  });
  return { eventId: recorded.eventId, label, legalMailed };
}

/** Records the label again for a target whose latest verdict has no label event yet. */
export async function retryVerdictLabel(
  publicRef: string,
  targetId: number,
  { db = casesDb(), mainDb }: Omit<Deps, 'actorId' | 'origin'>
): Promise<LabelOutcome> {
  const row = await db
    .selectFrom('case_target as t')
    .innerJoin('case_record as c', 'c.id', 't.case_id')
    .select(['c.id as caseId', 't.id', 't.entity_type', 't.entity_id'])
    .where('c.public_ref', '=', publicRef)
    .where('t.id', '=', targetId)
    .executeTakeFirst();
  if (!row) throw new CaseVerdictRefusedError('No such target on this case.', 404);
  const last = await latestVerdict(db, row.id);
  if (!last) throw new CaseVerdictRefusedError('This target has no verdict.', 409);
  if (last.labelled) return 'saved';
  return labelVerdict(
    {
      caseId: row.caseId,
      targetId: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      eventId: last.eventId,
      at: last.at,
      verdict: last.verdict,
      reason: last.reason,
      actorId: last.actorId,
    },
    { db, mainDb }
  );
}

/** The target's latest verdict, and whether a label event answers it. */
async function latestVerdict(db: CasesDb, targetId: number) {
  const row = await db
    .selectFrom('case_event as e')
    .select([
      'e.id',
      'e.at',
      'e.actor_id',
      sql<Verdict>`e.data->>'verdict'`.as('verdict'),
      sql<string>`e.data->>'reason'`.as('reason'),
      sql<boolean>`EXISTS (
        SELECT 1 FROM case_event l
        WHERE ${answersVerdict}
      )`.as('labelled'),
    ])
    .where('e.case_target_id', '=', targetId)
    .where('e.type', '=', 'verdict_set')
    .orderBy('e.id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!row) return undefined;
  return {
    eventId: Number(row.id),
    at: new Date(row.at),
    actorId: row.actor_id as number,
    verdict: row.verdict,
    reason: row.reason,
    labelled: row.labelled,
  };
}

type LabelJob = {
  caseId: number;
  targetId: number;
  entityType: string | null;
  entityId: number | null;
  eventId: number;
  at: Date;
  verdict: Verdict;
  reason: string;
  actorId: number;
};

/** Opaque ids only: labels_feed shows the ref to readers outside the case PII lockdown. */
export const verdictSourceRef = (targetId: number, eventId: number) =>
  `CaseTarget:${targetId}:verdict:${eventId}`;

/**
 * Copies a verdict into the label store, for image targets only. reasonNote stays NULL and the snapshot
 * empty (Legal's condition): the note and anything about the claimant stay in the case. No `rule` row
 * exists for the question, so these labels never become trainable.
 */
async function labelVerdict(job: LabelJob, { db, mainDb }: { db: CasesDb; mainDb: Kysely<DB> }) {
  const skip = (reason: string) => skipLabel(db, job, reason);
  if (targetEntityType(job.entityType) !== 'Image' || job.entityId == null)
    return skip('not-an-image');

  const ref = verdictSourceRef(job.targetId, job.eventId);
  let recorded: { labelId: string | null; hasImage: boolean };
  let after: { exists: boolean; erased: boolean } | undefined;
  try {
    const { rows } = await sql<typeof recorded>`
      SELECT i."id" IS NOT NULL AS "hasImage",
        CASE WHEN i."id" IS NOT NULL THEN label_store.record_label(
          p_subject_type => 'image',
          p_subject_id => i."id"::text,
          p_content_hash => label_store.text_hash(i."url"),
          p_family => 'takedown',
          p_question => ${TAKEDOWN_COPY_QUESTION},
          p_value => ${job.verdict},
          p_labeller_kind => 'moderator',
          p_source_ref => ${ref},
          p_labelled_at => ${job.at.toISOString()}::timestamptz,
          p_labeller_user_id => ${job.actorId}::int,
          p_reason => ${job.reason},
          p_snapshot => '{}'::jsonb
        ) END::text AS "labelId"
      FROM (SELECT 1) one
      LEFT JOIN "Image" i ON i."id" = ${job.entityId}::int
    `.execute(mainDb);
    recorded = rows[0];
    // A statement does not see what record_label wrote inside it, so this is read after.
    if (recorded.hasImage && recorded.labelId == null) {
      const { rows: why } = await sql<NonNullable<typeof after>>`
        SELECT EXISTS (SELECT 1 FROM label_store.label l WHERE l."sourceRef" = ${ref}) AS "exists",
          COALESCE((
            SELECT f."error" LIKE '%was erased'
            FROM label_store.record_failure f
            WHERE f."sourceRef" = ${ref}
            ORDER BY f."id" DESC LIMIT 1
          ), false) AS "erased"
      `.execute(mainDb);
      after = why[0];
    }
  } catch (error) {
    // A raise (a missing grant, the store down) is not recorded by record_label itself.
    await sql`SELECT label_store.note_failure(${ref}, ${String(error)})`
      .execute(mainDb)
      .catch(() => undefined);
    logToAxiom({
      name: 'cases.verdict.label-error',
      type: 'error',
      payload: { targetId: job.targetId, eventId: job.eventId, error: String(error) },
    });
    return 'pending';
  }
  if (!recorded.hasImage) return skip('no-image');
  if (recorded.labelId != null || after?.exists) {
    await appendLabelEvent(db, job, 'label_saved', {});
    return 'saved';
  }
  if (after?.erased) return skip('erased');
  logToAxiom({
    name: 'cases.verdict.label-pending',
    payload: { targetId: job.targetId, eventId: job.eventId },
  });
  return 'pending';
}

async function skipLabel(db: CasesDb, job: LabelJob, reason: string): Promise<LabelOutcome> {
  await appendLabelEvent(db, job, 'label_skipped', { reason });
  logToAxiom({
    name: 'cases.verdict.label-skipped',
    payload: { targetId: job.targetId, eventId: job.eventId, reason },
  });
  return 'skipped';
}

function appendLabelEvent(
  db: CasesDb,
  job: LabelJob,
  type: 'label_saved' | 'label_skipped',
  data: Record<string, unknown>
) {
  return db
    .insertInto('case_event')
    .values({
      case_id: job.caseId,
      case_target_id: job.targetId,
      actor_id: job.actorId,
      type,
      data: JSON.stringify({ ...data, verdictEventId: job.eventId }),
    })
    .execute();
}

/**
 * Tells Legal's compliance inbox an Unsure verdict waits. The body is the case link and nothing else
 * (Legal, 2026-12-11): the notice and claimant details stay behind the case's own access.
 */
async function mailLegal(publicRef: string, origin: string, isTest: boolean) {
  const to = env.CASES_UNSURE_EMAIL;
  const link = `${origin}/cases/${publicRef}`;
  try {
    if (!to) throw new Error('CASES_UNSURE_EMAIL is not set');
    await sendEmailStrict({
      to,
      subject: `${isTest ? '[Test case] ' : ''}Takedown verdict: Unsure`,
      text: link,
      html: `<a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`,
      tags: { template: 'cases-unsure', mailClass: 'transactional' },
    });
    return true;
  } catch (error) {
    logToAxiom({
      name: 'cases.verdict.legal-mail-failed',
      type: 'error',
      payload: { publicRef, error: String(error) },
    });
    return false;
  }
}

export type TargetVerdict = {
  eventId: number;
  verdict: Verdict;
  reason: string;
  note: string | null;
  at: string;
  actorId: number | null;
  label: LabelOutcome;
  legalMailFailed: boolean;
};

/**
 * Whether the case takes copy verdicts, and each target's latest one, as the case page shows them. The
 * note is the moderator's free text beside the case: it is returned only with `cases.pii`.
 */
export async function loadTargetVerdicts(
  publicRef: string,
  { pii, db = casesDb() }: { pii: boolean; db?: CasesDb }
) {
  const c = await db
    .selectFrom('case_record')
    .select(['id', 'process_key', 'decision', sql<unknown>`details->'work'`.as('work')])
    .where('public_ref', '=', publicRef)
    .executeTakeFirst();
  if (!c || !isTakedownProcess(c.process_key)) return { takedown: false as const };
  const rows = await db
    .selectFrom('case_event as e')
    .select([
      'e.id',
      'e.case_target_id',
      'e.at',
      'e.actor_id',
      sql<Verdict>`e.data->>'verdict'`.as('verdict'),
      sql<string>`e.data->>'reason'`.as('reason'),
      sql<string | null>`e.data->>'note'`.as('note'),
      sql<string | null>`(
        SELECT l.type FROM case_event l
        WHERE ${answersVerdict}
        ORDER BY l.id DESC LIMIT 1
      )`.as('labelType'),
      sql<boolean>`EXISTS (
        SELECT 1 FROM case_event m
        WHERE m.case_target_id = e.case_target_id AND m.type = 'legal_mail_failed'
          AND (m.data->>'verdictEventId')::bigint = e.id
      )`.as('legalMailFailed'),
    ])
    .where('e.case_id', '=', c.id)
    .where('e.type', '=', 'verdict_set')
    .distinctOn('e.case_target_id')
    .orderBy('e.case_target_id')
    .orderBy('e.id', 'desc')
    .execute();
  const verdicts: Record<number, TargetVerdict> = {};
  for (const r of rows) {
    if (r.case_target_id == null) continue;
    verdicts[Number(r.case_target_id)] = {
      eventId: Number(r.id),
      verdict: r.verdict,
      reason: r.reason,
      note: pii ? r.note : null,
      at: new Date(r.at).toISOString(),
      actorId: r.actor_id,
      label:
        r.labelType === 'label_saved'
          ? 'saved'
          : r.labelType === 'label_skipped'
          ? 'skipped'
          : 'pending',
      legalMailFailed: r.legalMailFailed,
    };
  }
  // Without pii, only the web links in the claimed work (Legal, 2026-12-11); with it, the page shows details whole.
  // links is null when the case has no work answer at all: imports keep the claim in the original notice.
  return {
    takedown: true as const,
    decided: c.decision != null,
    verdicts,
    claimedWork: pii ? null : { links: claimedWorkUrls(c.work) },
  };
}

/** Rows per queue list; at a few targets a week, more means something is stuck. */
export const VERDICT_QUEUE_LIMIT = 100;

const latestVerdictSql = sql`LEFT JOIN LATERAL (
  SELECT e.data->>'verdict' AS verdict, e.at, e.actor_id
  FROM case_event e
  WHERE e.case_target_id = t.id AND e.type = 'verdict_set'
  ORDER BY e.id DESC LIMIT 1
) lv ON true`;

/**
 * The two verdict lists on /cases. Needs verdict: open takedown cases with an image or model target
 * still Pending and no verdict, or an Unsure one. Awaiting intake: Pending targets with a near-copy or
 * style-only verdict, which intake turns into a decision (or a removal run), with each verdict's author.
 */
export async function listVerdictQueues({ db = casesDb() }: { db?: CasesDb } = {}) {
  const takedown = sql.join(TAKEDOWN_PROCESSES.map((p) => sql`${p}`));
  const [needs, awaiting] = await Promise.all([
    sql<{ publicRef: string; receivedAt: Date; isTest: boolean; waiting: number; unsure: number }>`
      SELECT c.public_ref AS "publicRef", c.received_at AS "receivedAt", c.is_test AS "isTest",
        count(*)::int AS waiting, count(*) FILTER (WHERE lv.verdict = 'unsure')::int AS unsure
      FROM case_record c
      JOIN case_target t ON t.case_id = c.id
      ${latestVerdictSql}
      WHERE c.process_key IN (${takedown}) AND c.decision IS NULL
        AND t.state = 'Pending' AND lower(t.entity_type) IN ('image', 'model')
        AND (lv.verdict IS NULL OR lv.verdict = 'unsure')
      GROUP BY c.id
      ORDER BY c.received_at
      LIMIT ${VERDICT_QUEUE_LIMIT}
    `.execute(db),
    sql<{
      publicRef: string;
      isTest: boolean;
      targetId: number;
      verdict: Verdict;
      at: Date;
      actorId: number | null;
    }>`
      SELECT c.public_ref AS "publicRef", c.is_test AS "isTest", t.id::int AS "targetId", lv.verdict, lv.at,
        lv.actor_id AS "actorId"
      FROM case_record c
      JOIN case_target t ON t.case_id = c.id
      ${latestVerdictSql}
      WHERE c.process_key IN (${takedown}) AND c.decision IS NULL
        AND t.state = 'Pending' AND lv.verdict IN ('near_copy', 'style_only')
      ORDER BY lv.at
      LIMIT ${VERDICT_QUEUE_LIMIT}
    `.execute(db),
  ]);
  return {
    needsVerdict: needs.rows.map((r) => ({
      ...r,
      receivedAt: new Date(r.receivedAt).toISOString(),
    })),
    awaitingIntake: awaiting.rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() })),
  };
}
