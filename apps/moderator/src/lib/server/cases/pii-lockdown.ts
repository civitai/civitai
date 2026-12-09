import { sql, type Kysely } from 'kysely';
import { CASE_CLOSED_TABLES } from './cases-tables';

/** The read-only login agents use on the moderator database. */
export const CASES_RO_ROLE = 'internal_tools_ro';
const DEFINITION_TABLES = ['process_definition', 'process_definition_version'] as const;
/** Granted to no role, but only write grants are checked here; one not created yet is not a failure. */
const FEED_VIEWS = ['case_feed_v', 'case_target_feed_v'] as const;
/** Closed to the role like the case tables, but one not created yet is not a failure. */
const LEGAL_VIEWS = ['case_legal_dmca_notice_v'] as const;
/** The Legal desk's role: SELECT on the Legal view and nothing else. */
export const CASES_LEGAL_ROLE = 'internal_tools_legal';

export type PiiLockdown = 'ok' | 'open' | 'no-role';

/**
 * Whether the read-only role is shut out of the case tables now. This is the `ro_ok` column of the read-back
 * in `cases/schema.sql`, run by the app, because a grant made after the apply (`GRANT SELECT ON ALL
 * TABLES`, a role membership) reopens them and nothing else would notice.
 *
 * `open`: it can read a closed table or the Legal view, or write any case table or view (both feed views
 * are auto-updatable, so a write on one is a write on a closed table), directly, through PUBLIC, or
 * through a role it can SET ROLE to; or it can't read the definitions it is meant to. A view that
 * doesn't exist yet passes, so a deploy that lands before the schema re-run doesn't block case data.
 * `no-role`: the role doesn't exist, so there is nothing to be open to.
 *
 * Also `open` when the Legal role (if it exists) can read any of those tables or views but its own, or
 * write any of them, directly or through a role it can SET ROLE to: the `closed` column of the Legal
 * read-back. A new case table or view must be added to the lists here to be checked.
 */
export async function readPiiLockdown(db: Kysely<unknown>): Promise<PiiLockdown> {
  const { rows } = await sql<{ ok: boolean | null }>`
    SELECT bool_and(
      (t = ANY(${[...FEED_VIEWS, ...LEGAL_VIEWS]}::text[]) AND to_regclass(t) IS NULL) OR (
      CASE WHEN t = ANY(${[...DEFINITION_TABLES]}::text[])
        THEN COALESCE(has_table_privilege(r.oid, to_regclass(t), 'SELECT'), false)
        WHEN t = ANY(${[...FEED_VIEWS]}::text[]) THEN true
        ELSE COALESCE(NOT has_any_column_privilege(r.oid, to_regclass(t), 'SELECT'), false)
          AND NOT EXISTS (SELECT 1 FROM pg_roles g WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')
            AND has_any_column_privilege(g.oid, to_regclass(t), 'SELECT'))
      END
      -- No write, by the role or any role it can SET ROLE to. Column-level INSERT/UPDATE grants count:
      -- has_table_privilege alone misses them. A missing case table (NULL) counts as not locked down.
      AND NOT EXISTS (SELECT 1 FROM pg_roles g WHERE (g.oid = r.oid OR pg_has_role(r.oid, g.oid, 'MEMBER'))
        AND (COALESCE(has_any_column_privilege(g.oid, to_regclass(t), 'INSERT, UPDATE, REFERENCES'), true)
          OR COALESCE(has_table_privilege(g.oid, to_regclass(t), 'DELETE, TRUNCATE, TRIGGER'), true))))
    ) AS ok
    FROM pg_roles r, unnest(${[
      ...DEFINITION_TABLES,
      ...CASE_CLOSED_TABLES,
      ...FEED_VIEWS,
      ...LEGAL_VIEWS,
    ]}::text[]) t
    WHERE r.rolname = ${CASES_RO_ROLE}
  `.execute(db);
  const ok = rows[0]?.ok;
  if (ok === null || ok === undefined) return 'no-role';
  return ok && (await legalRoleConfined(db)) ? 'ok' : 'open';
}

async function legalRoleConfined(db: Kysely<unknown>): Promise<boolean> {
  const { rows } = await sql<{ open: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM pg_roles r, pg_roles g, unnest(${[
        ...DEFINITION_TABLES,
        ...CASE_CLOSED_TABLES,
        ...FEED_VIEWS,
        ...LEGAL_VIEWS,
      ]}::text[]) t
      WHERE r.rolname = ${CASES_LEGAL_ROLE} AND pg_has_role(r.oid, g.oid, 'MEMBER')
        AND to_regclass(t) IS NOT NULL
        AND (has_any_column_privilege(g.oid, to_regclass(t), 'INSERT, UPDATE, REFERENCES')
          OR has_table_privilege(g.oid, to_regclass(t), 'DELETE, TRUNCATE, TRIGGER')
          OR (t <> ALL(${[...LEGAL_VIEWS]}::text[])
            AND has_any_column_privilege(g.oid, to_regclass(t), 'SELECT')))
    ) AS open
  `.execute(db);
  return !rows[0].open;
}
