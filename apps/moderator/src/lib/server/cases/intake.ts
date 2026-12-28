import { sql } from 'kysely';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import type { CasePartyRole } from './cases-tables';
import { logAxiomError } from '../axiom';
import { casesDb, type CasesDb } from './cases.db';
import type { FilingAlertKind } from './filing-alert';
import { NO_ADDRESS } from './no-address';
import {
  checkIntakeValues,
  isEmail,
  submittedUrls,
  targetsFromUrls,
  type IntakeValues,
} from './intake-values';
import { newPublicRef } from './public-ref';
import { hashAddress } from './send-notice';

/** Thrown with every field problem, so the form can show them together. */
export class IntakeRefusedError extends Error {
  readonly status = 400;
  readonly public = true;
  constructor(readonly fieldErrors: Record<string, string>) {
    super('The request has problems: ' + Object.keys(fieldErrors).join(', '));
    this.name = 'IntakeRefusedError';
  }
}

/** Who files each form: the uploader answers with a counter-notice; everyone else is a claimant. */
export const SUBMITTER_ROLE: Record<string, CasePartyRole> = { 'dmca-counter-notice': 'uploader' };
export const submitterRole = (key: string): CasePartyRole => SUBMITTER_ROLE[key] ?? 'claimant';

/**
 * The submitter says the person shown is or was a minor. Raised in code whatever
 * the definition does with it: the case is flagged and moderation alerted at submit.
 */
export const MINOR_FIELD = 'minor';
export const isMinorFlagged = (values: IntakeValues) => values[MINOR_FIELD] === true;

/** Contact details: held apart so erasure and the read-only lockdown can find them. */
const CONTACT_IDS = new Set(['name', 'email', 'contact', 'address', 'phone']);

/**
 * Adds whole weekdays (Monday to Friday, UTC). Holidays are not counted out; a deadline that must
 * skip them is Legal's call.
 */
export function addBusinessDays(from: Date, days: number) {
  const d = new Date(from);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d;
}

/** The earliest deadline among the clocks that run from receipt, and its warning time. */
export function receiptDeadline(def: ProcessDefinition, receivedAt: Date) {
  let due: Date | null = null;
  let warn: Date | null = null;
  for (const c of def.clocks) {
    if (c.startsOn !== 'receipt') continue;
    const at =
      c.hours !== undefined
        ? new Date(receivedAt.getTime() + c.hours * 3_600_000)
        : addBusinessDays(receivedAt, c.businessDays ?? 0);
    if (!due || at < due) {
      due = at;
      warn = c.warnBeforeHours ? new Date(at.getTime() - c.warnBeforeHours * 3_600_000) : null;
    }
  }
  return { due, warn };
}

/**
 * Where the receipt goes: the form's email field or, on a form without one, a `contact` that is an
 * email address.
 * Null files the case without one, for a person to contact by hand.
 */
function submitterAddress(def: ProcessDefinition, values: IntakeValues) {
  const field =
    def.fields.find((f) => f.kind === 'email' && typeof values[f.id] === 'string') ??
    (def.fields.some((f) => f.kind === 'email')
      ? undefined
      : def.fields.find((f) => f.id === 'contact'));
  const value = field && values[field.id];
  return isEmail(value) ? value.trim() : null;
}

/** The case an earlier call with this submission id filed. Its receipt was that call's to send. */
async function existingSubmission(db: Pick<CasesDb, 'selectFrom'>, submissionId: string) {
  const row = await db
    .selectFrom('case_record as c')
    .innerJoin('case_party as p', 'p.case_id', 'c.id')
    .select(['c.id', 'c.public_ref', 'p.id as party_id'])
    .where('c.submission_id', '=', submissionId)
    .orderBy('p.id')
    .executeTakeFirst();
  return row
    ? {
        caseId: Number(row.id),
        publicRef: row.public_ref,
        partyId: Number(row.party_id),
        address: null,
        duplicate: true,
      }
    : null;
}

/**
 * Files one public request as a case: the record, a target per URL, the submitting party and a
 * `received` event, in one transaction. The values are checked against the definition first; nothing
 * is written for a refused request. Returns the case's public reference and the party's id (its link
 * token is minted against that id).
 */
export async function fileIntakeCase(
  input: {
    definition: ProcessDefinition;
    versionId: number;
    values: IntakeValues;
    submissionId?: string;
    submitterUserId?: number;
    isTest?: boolean;
    receivedAt?: Date;
    /** The site the form was filed on (Turnstile's hostname), so the case shows which platform it is for. */
    originHost?: string;
    /** Written with the case so the tick can retry an unsent alert; test cases are not retried. */
    owedAlert?: FilingAlertKind | null;
  },
  { db = casesDb() }: { db?: CasesDb } = {}
) {
  const { definition: def, values } = input;
  const fieldErrors = checkIntakeValues(def, values);
  if (Object.keys(fieldErrors).length) throw new IntakeRefusedError(fieldErrors);

  const submitter: Record<string, unknown> = {};
  const statements: { id: string; label: string; value: unknown }[] = [];
  const details: Record<string, unknown> = {};
  for (const f of def.fields) {
    const v = values[f.id];
    if (v === undefined) continue;
    if (f.kind === 'checkbox' || f.kind === 'signature')
      statements.push({ id: f.id, label: f.label, value: v });
    else if (f.kind === 'email' || CONTACT_IDS.has(f.id)) submitter[f.id] = v;
    else details[f.id] = v;
  }
  const address = submitterAddress(def, values);
  const receivedAt = input.receivedAt ?? new Date();
  const { due, warn } = receiptDeadline(def, receivedAt);
  const targets = targetsFromUrls(submittedUrls(def, values));

  if (input.submissionId) {
    const seen = await existingSubmission(db, input.submissionId);
    if (seen) return seen;
  }

  return db.transaction().execute(async (tx) => {
    const related = address
      ? await findRelatedCase(tx as unknown as CasesDb, {
          addressHash: hashAddress(address),
          targets,
        })
      : null;
    const record = await tx
      .insertInto('case_record')
      .values({
        public_ref: newPublicRef(receivedAt),
        submission_id: input.submissionId ?? null,
        process_key: def.key,
        definition_version_id: input.versionId,
        state: def.initialState,
        source: 'form',
        received_at: receivedAt.toISOString(),
        due_at: due?.toISOString() ?? null,
        warn_at: warn?.toISOString() ?? null,
        is_test: input.isTest ?? false,
        minor_flag: isMinorFlagged(values),
        submitter_user_id: input.submitterUserId ?? null,
        submitter: JSON.stringify(submitter),
        statements: JSON.stringify(statements),
        details: JSON.stringify(details),
        related_case_id: related?.id ?? null,
      })
      .onConflict((oc) => oc.column('submission_id').doNothing())
      .returning(['id', 'public_ref'])
      .executeTakeFirst();
    // The same submission won a race with this one: answer with that case, writing nothing.
    if (!record) return (await existingSubmission(tx, input.submissionId!))!;
    for (const t of targets)
      await tx
        .insertInto('case_target')
        .values({
          case_id: record.id,
          url: t.url,
          entity_type: t.entityType,
          entity_id: t.entityId,
        })
        .execute();
    const party = await tx
      .insertInto('case_party')
      .values({
        case_id: record.id,
        role: submitterRole(def.key),
        user_id: input.submitterUserId ?? null,
        address_hash: address ? hashAddress(address) : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('case_event')
      .values({
        case_id: record.id,
        type: 'received',
        data: JSON.stringify({
          source: 'form',
          version: input.versionId,
          targets: targets.length,
          origin: input.originHost ?? null,
          ...(related && { related: related.ref }),
        }),
      })
      .execute();
    if (!address) {
      // The savepoint keeps a refused mark from taking the case with it.
      await sql`SAVEPOINT no_address_mark`.execute(tx);
      try {
        await tx
          .insertInto('case_event')
          .values({
            case_id: record.id,
            type: 'receipt-unsent',
            data: JSON.stringify({ reason: NO_ADDRESS }),
          })
          .execute();
        await sql`RELEASE SAVEPOINT no_address_mark`.execute(tx);
      } catch (e) {
        await sql`ROLLBACK TO SAVEPOINT no_address_mark`.execute(tx);
        void logAxiomError(e, { name: 'case-no-address-mark', publicRef: record.public_ref });
      }
    }
    if (input.owedAlert)
      await tx
        .insertInto('case_event')
        .values({ case_id: record.id, type: 'filing-alert', threshold: input.owedAlert })
        .execute();
    return {
      caseId: Number(record.id),
      publicRef: record.public_ref,
      partyId: Number(party.id),
      address,
      duplicate: false,
    };
  });
}

type RelatedTarget = { entityType: string | null; entityId: number | null };

/** Rows read per lookup, newest first: far above any real per-item case count; an older match is missed. */
export const RELATED_SCAN_LIMIT = 200;

/**
 * The newest case about any of the same items from the same submitter address, if one exists.
 * A moderator-only hint ("possible duplicate"): the address is unverified on both sides.
 *
 * A form case's submitter address is its submitter party's hash; an imported case has no party, so
 * its submitter email is hashed here. A case with neither never matches.
 */
export async function findRelatedCase(
  tx: CasesDb,
  { addressHash, targets }: { addressHash: string; targets: RelatedTarget[] }
) {
  const entities = targets.filter(
    (t): t is { entityType: string; entityId: number } =>
      t.entityType !== null && t.entityId !== null
  );
  if (!entities.length) return null;

  const rows = await tx
    .selectFrom('case_record as c')
    .leftJoin('case_party as p', 'p.case_id', 'c.id')
    .select([
      'c.id',
      'c.public_ref',
      'c.process_key',
      'p.role',
      'p.address_hash',
      sql<string | null>`c.submitter->>'email'`.as('email'),
    ])
    .where('c.is_test', '=', false)
    .where('c.id', 'in', (qb) =>
      qb
        .selectFrom('case_target')
        .select('case_id')
        .where((eb) =>
          eb.or(
            entities.map((t) =>
              eb.and([eb('entity_type', '=', t.entityType), eb('entity_id', '=', t.entityId)])
            )
          )
        )
    )
    .orderBy('c.received_at', 'desc')
    .orderBy('c.id', 'desc')
    .limit(RELATED_SCAN_LIMIT)
    .execute();

  const parties = new Map<number, string | null>();
  for (const r of rows)
    if (r.role === submitterRole(r.process_key)) parties.set(Number(r.id), r.address_hash);
  for (const r of rows) {
    const key = parties.has(Number(r.id))
      ? parties.get(Number(r.id))
      : r.email
      ? hashAddress(r.email)
      : null;
    if (key === addressHash) return { id: Number(r.id), ref: r.public_ref };
  }
  return null;
}
