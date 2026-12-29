import { sql } from 'kysely';
import type { CaseDetailInput } from '@civitai/moderation';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import { canAccess, resolvePermissions } from '../access';
import { namedModerator } from '../mod-actions/moderator';
import { decisionAtSql, lateInfoSql } from './case-decide';
import { isBackdated } from './case-time';
import { linkedCases } from './case-link';
import { lastMaterialEventSql } from './case-state';
import { withCaseData } from './case-routes';
import { casesDb, type CasesDb } from './cases.db';
import { IMPORTED_TEXT, shownEntity, showsStoredText } from './cases-tables';
import { noAddressSql } from './no-address';
import { DMCA_NOTICE, LIKENESS_CLAIM } from './process-keys';

/**
 * Detail fields a reader without `pii` sees, by form and field id, as Legal listed them. Only a field
 * the form defines as a select is shown, and only as its option label. Anything unlisted is hidden.
 */
const SHOWN_WITHOUT_PII: Record<string, readonly string[]> = {
  [DMCA_NOTICE]: ['relationship'],
  [LIKENESS_CLAIM]: ['relationship', 'claim-action'],
};

/** Newest-first rows kept per list. */
export const CASE_DETAIL_CAP = 500;

type CaseDetailVia = 'api' | 'page';

type Opts = { pii: boolean; actorId: number; via: CaseDetailVia; db?: CasesDb };

const iso = (t: unknown) => (t == null ? null : new Date(t as string).toISOString());

/** Fetched as CAP + 1 rows; the extra only says whether more exist. */
const capped = <T>(rows: T[]) => ({
  rows: rows.slice(0, CASE_DETAIL_CAP),
  truncated: rows.length > CASE_DETAIL_CAP,
});

/**
 * What every reader sees of an event without the pii-gated `data`: the times entered, what a clear
 * undid, and the label of a step or owed item.
 */
function timingOf(type: string, data: unknown, at: unknown) {
  const d = (data ?? {}) as {
    actedAt?: unknown;
    validAt?: unknown;
    was?: { actedAt?: unknown; validAt?: unknown; actedBy?: unknown; setBy?: unknown };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const entered = (v: unknown) => {
    const enteredAt = str(v);
    return { enteredAt, backdated: isBackdated(enteredAt, at as string) };
  };
  if (type === 'target_removed') return entered(d.actedAt);
  if (type === 'valid_set') return entered(d.validAt);
  if (type === 'step' || type === 'step_undone' || type === 'owed')
    return { subject: str((data as { label?: unknown } | null)?.label) };
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  if (type === 'target_removal_cleared')
    return { clearedAt: str(d.was?.actedAt), clearedEntryBy: num(d.was?.actedBy) };
  if (type === 'valid_cleared')
    return { clearedAt: str(d.was?.validAt), clearedEntryBy: num(d.was?.setBy) };
  return {};
}

/**
 * One case as the /cases page shows it. Without `pii` nothing free-text is shown, since contact can
 * sit in any field; which fields are safe is Legal's call. With `pii` the case is shown as stored,
 * imported details included (unlike `case_legal_dmca_notice_v`), and the read is logged as one
 * `pii_read` event. Returns null for an unknown reference.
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
      'c.decided_at',
      decisionAtSql(sql.ref('c.id')).as('decision_at'),
      lateInfoSql(sql.ref('c.id'), sql.ref('c.decision')).as('late_info'),
      sql<
        string | null
      >`(SELECT r.public_ref FROM case_record r WHERE r.id = c.related_case_id)`.as('related_ref'),
      lastMaterialEventSql(sql.ref('c.id')).as('seen'),
      noAddressSql(sql.ref('c.id')).as('no_address'),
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

  const [linked, targets, notices, events] = await Promise.all([
    linkedCases(caseId, db),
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
  const shownDetails = () => {
    const out: Record<string, { label: string; value: string }> = {};
    if (c.source === 'import' || !definition) return out;
    for (const fieldId of SHOWN_WITHOUT_PII[c.process_key] ?? []) {
      const field = definition.fields.find((f) => f.id === fieldId);
      const option =
        field?.kind === 'select' && field.options?.find((o) => o.value === details[fieldId]);
      if (field && option) out[fieldId] = { label: field.label, value: option.label };
    }
    return out;
  };
  const storedText = showsStoredText(c.source, pii);
  const timeline = capped(events);
  const noticeRows = capped(notices);

  const detail = {
    ref: c.public_ref,
    /** Sent back with a Decision, so one made from an older view is refused. */
    seen: Number(c.seen),
    process: storedText ? c.process_key : IMPORTED_TEXT.process,
    title: definition?.title ?? null,
    state: !storedText
      ? { id: null, label: IMPORTED_TEXT.state }
      : {
          id: c.state,
          label: definition?.states.find((s) => s.id === c.state)?.label ?? c.state,
        },
    source: c.source,
    imported: c.import_batch_id !== null,
    noAddress: c.no_address,
    receivedAt: iso(c.received_at),
    validAt: iso(c.valid_at),
    dueAt: iso(c.due_at),
    warnAt: iso(c.warn_at),
    closed: c.decided_at !== null,
    restoreWindow:
      c.restore_earliest_at || c.restore_latest_at
        ? { earliest: iso(c.restore_earliest_at), latest: iso(c.restore_latest_at) }
        : null,
    minor: c.minor_flag,
    isTest: c.is_test,
    decision: c.decision,
    decisionAt: iso(c.decision_at),
    lateInfoEventId: c.late_info === null ? null : Number(c.late_info),
    handledById: c.handled_by_id,
    relatedCaseRef: c.related_ref,
    linkedCases: linked,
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
    details: pii ? details : shownDetails(),
    targets: targets.map((t) => {
      return {
        id: Number(t.id),
        url: pii ? t.url : null,
        ...shownEntity(t.entity_type, t.entity_id, pii),
        state: t.state,
        actedAt: iso(t.acted_at),
        keptUntil: iso(t.kept_until),
        // Who uploaded the item, and the strike against them, name a party to the case: personal data.
        ...(pii ? { uploaderUserId: t.uploader_user_id, strikeId: t.strike_id } : {}),
      };
    }),
    notices: noticeRows.rows.map((n) => ({
      id: Number(n.id),
      noticeId: storedText ? n.notice_id : null,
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
      ...timingOf(e.type, e.data, e.at),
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
 * The main app's read of one case for the moderator it names, held to what /cases holds them to.
 * Grants are resolved from the id, never taken from the caller.
 */
export async function serveCaseDetail({ ref, userId }: CaseDetailInput): Promise<CaseDetailAnswer> {
  const named = await namedModerator(userId);
  if (!named.ok) return { ok: false, status: 403, message: named.message };
  const { moderator } = named;
  if (!canAccess(moderator, '/cases'))
    return { ok: false, status: 403, message: 'Reading cases needs access to the /cases page.' };
  const pii = !!resolvePermissions(moderator)['cases.pii'];
  const read = await withCaseData(() => loadCaseDetail(ref, { pii, actorId: userId, via: 'api' }));
  if (!read.ok) return { ok: false, status: 503, message: read.message };
  if (!read.value) return { ok: false, status: 404, message: 'No case has that reference.' };
  return { ok: true, detail: read.value };
}
