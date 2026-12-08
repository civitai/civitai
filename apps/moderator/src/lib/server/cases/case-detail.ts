import { sql } from 'kysely';
import type { CaseDetailInput } from '@civitai/moderation';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import { canAccess, resolvePermissions } from '../access';
import { moderatorById } from '../mod-actions/moderator';
import { decisionAtSql } from './case-decide';
import { withCaseData } from './case-routes';
import { casesDb, type CasesDb } from './cases.db';

/** Newest-first rows kept per list; past this the answer says `truncated`. */
export const CASE_DETAIL_CAP = 500;

type CaseDetailVia = 'api' | 'page';

type Opts = { pii: boolean; actorId: number; via: CaseDetailVia; db?: CasesDb };

const iso = (t: unknown) => (t == null ? null : new Date(t as string).toISOString());

/** Newest first, at most CASE_DETAIL_CAP; the extra row fetched only says whether more exist. */
const capped = <T>(rows: T[]) => ({
  rows: rows.slice(0, CASE_DETAIL_CAP),
  truncated: rows.length > CASE_DETAIL_CAP,
});

/**
 * One case as the /cases page shows it, for a moderator who may open /cases.
 *
 * Without `pii` the answer is an allowlist: no submitter, a statement's id and label with only whether it
 * was given (a signature reads as given, never the name), no details, no notice subject or recipient,
 * and timeline rows without their data. Contact can sit in any free-text field, so nothing is shown by
 * default. Which detail fields are safe is Legal's call.
 *
 * With `pii` the case is shown as stored, and the read is recorded as one `pii_read` event. Unlike
 * `case_legal_dmca_notice_v` (cases/schema.sql), that includes an imported case's details: the same
 * grant already shows notice bodies.
 *
 * Returns null for an unknown reference.
 */
export async function loadCaseDetail(ref: string, { pii, actorId, via, db = casesDb() }: Opts) {
  const c = await db
    .selectFrom('case_record as c')
    .leftJoin('process_definition_version as v', 'v.id', 'c.definition_version_id')
    .select([
      'c.id',
      'c.public_ref',
      'c.process_key',
      'c.state',
      'c.source',
      'c.import_batch_id',
      'c.received_at',
      'c.valid_at',
      'c.due_at',
      'c.warn_at',
      'c.restore_earliest_at',
      'c.restore_latest_at',
      'c.minor_flag',
      'c.is_test',
      'c.handled_by_id',
      'c.decision',
      decisionAtSql(sql.ref('c.id')).as('decision_at'),
      sql<
        string | null
      >`(SELECT r.public_ref FROM case_record r WHERE r.id = c.related_case_id)`.as('related_ref'),
      'c.submitter',
      'c.statements',
      'c.details',
      'v.definition',
    ])
    .where('c.public_ref', '=', ref)
    .executeTakeFirst();
  if (!c) return null;
  const caseId = Number(c.id);

  const def = c.definition ? processDefinitionSchema.safeParse(c.definition) : null;
  const definition = def?.success ? def.data : null;

  const [targets, notices, events] = await Promise.all([
    db
      .selectFrom('case_target')
      .select([
        'id',
        'url',
        'entity_type',
        'entity_id',
        'uploader_user_id',
        'state',
        'acted_at',
        'strike_id',
        'kept_until',
      ])
      .where('case_id', '=', caseId)
      .orderBy('id')
      .execute(),
    db
      .selectFrom('case_notice')
      .select([
        'id',
        'notice_id',
        'recipient_role',
        'recipient_address',
        'status',
        'sent_at',
        'subject_snapshot',
        'body_snapshot',
      ])
      .where('case_id', '=', caseId)
      .orderBy('id', 'desc')
      .limit(CASE_DETAIL_CAP + 1)
      .execute(),
    db
      .selectFrom('case_event')
      .select(['id', 'at', 'type', 'actor_id', 'case_target_id', 'data'])
      .where('case_id', '=', caseId)
      .orderBy('id', 'desc')
      .limit(CASE_DETAIL_CAP + 1)
      .execute(),
  ]);

  const statements = Array.isArray(c.statements)
    ? (c.statements as { id: string; label: string; value: unknown }[])
    : [];
  const details = (c.details ?? {}) as Record<string, unknown>;
  const timeline = capped(events);
  const noticeRows = capped(notices);

  const detail = {
    ref: c.public_ref,
    process: c.process_key,
    title: definition?.title ?? null,
    state: {
      id: c.state,
      label: definition?.states.find((s) => s.id === c.state)?.label ?? c.state,
    },
    source: c.source,
    imported: c.import_batch_id !== null,
    receivedAt: iso(c.received_at),
    validAt: iso(c.valid_at),
    dueAt: iso(c.due_at),
    warnAt: iso(c.warn_at),
    restoreWindow:
      c.restore_earliest_at || c.restore_latest_at
        ? { earliest: iso(c.restore_earliest_at), latest: iso(c.restore_latest_at) }
        : null,
    minor: c.minor_flag,
    isTest: c.is_test,
    decision: c.decision,
    decisionAt: iso(c.decision_at),
    handledById: c.handled_by_id,
    relatedCaseRef: c.related_ref,
    pii,
    submitter: pii ? c.submitter : null,
    statements: statements.map((s) =>
      pii
        ? { id: s.id, label: s.label, value: s.value }
        : {
            id: s.id,
            label: s.label,
            given: s.value !== false && s.value != null && s.value !== '',
          }
    ),
    details: pii ? details : {},
    targets: targets.map((t) => ({
      id: Number(t.id),
      url: t.url,
      entityType: t.entity_type,
      entityId: t.entity_id,
      state: t.state,
      actedAt: iso(t.acted_at),
      strikeId: t.strike_id,
      keptUntil: iso(t.kept_until),
      ...(pii ? { uploaderUserId: t.uploader_user_id } : {}),
    })),
    notices: noticeRows.rows.map((n) => ({
      id: Number(n.id),
      noticeId: n.notice_id,
      role: n.recipient_role,
      status: n.status,
      sentAt: iso(n.sent_at),
      ...(pii
        ? { to: n.recipient_address, subject: n.subject_snapshot, body: n.body_snapshot }
        : {}),
    })),
    noticesTruncated: noticeRows.truncated,
    timeline: timeline.rows.map((e) => ({
      id: Number(e.id),
      at: iso(e.at),
      type: e.type,
      actorId: e.actor_id,
      targetId: e.case_target_id,
      ...(pii ? { data: e.data } : {}),
    })),
    timelineTruncated: timeline.truncated,
  };

  if (pii)
    await db
      .insertInto('case_event')
      .values({
        case_id: caseId,
        actor_id: actorId,
        type: 'pii_read',
        data: JSON.stringify({ via }),
      })
      .execute();
  return detail;
}

export type CaseDetail = NonNullable<Awaited<ReturnType<typeof loadCaseDetail>>>;

type CaseDetailAnswer =
  | { ok: true; detail: CaseDetail }
  | { ok: false; status: 403 | 404 | 503; message: string };

/**
 * The main app's read of one case for the moderator it names. That moderator is held here to what the
 * /cases page holds them to (an active moderator, the page grant, `cases.pii` for contact), resolved
 * from the id rather than taken from the caller.
 */
export async function serveCaseDetail({ ref, userId }: CaseDetailInput): Promise<CaseDetailAnswer> {
  let moderator: Awaited<ReturnType<typeof moderatorById>>;
  try {
    moderator = await moderatorById(userId);
  } catch (e) {
    const err = e as { status?: number; public?: boolean; message: string };
    if (err.public && err.status === 403) return { ok: false, status: 403, message: err.message };
    throw e;
  }
  if (!canAccess(moderator, '/cases'))
    return { ok: false, status: 403, message: 'Reading cases needs access to the /cases page.' };
  const pii = !!resolvePermissions(moderator)['cases.pii'];
  const read = await withCaseData(() => loadCaseDetail(ref, { pii, actorId: userId, via: 'api' }));
  if (!read.ok) return { ok: false, status: 503, message: read.message };
  if (!read.value) return { ok: false, status: 404, message: 'No case has that reference.' };
  return { ok: true, detail: read.value };
}
