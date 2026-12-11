// The isolation shape every `appdata` statement must have, as a pure function so
// the static scan, the runtime recorder and the scanner's own controls share it.
//
// Rule: `$1` is the app id and `$2` the namespace. Every reference to an appdata
// table is aliased, and the statement carries `<alias>.app_id = $1` and
// `<alias>.ns = $2` for that alias; an INSERT lists `app_id, ns` first and
// writes `$1, $2` into them. A reference to an unknown appdata relation, or one
// that is not in a FROM / JOIN / UPDATE / INTO position, is itself a violation.
//
// Two exceptions. REVIEW MAINTENANCE: a SELECT or DELETE whose every alias carries
// `<alias>.ns LIKE 'rev:%'` in place of `ns = $2`. It must still carry `app_id = $1`,
// except a SELECT reading `usage_app` / `doc` (the sweep's listing). Such a statement only
// works inside the store's maintenance transaction (RLS admits nothing else);
// `isReviewMaintenanceStatement` names them so the isolation test can pin where they live.
// ACCOUNT-WIPE ENUMERATION: a SELECT on `usage_user` / `doc_mark` only, whose every alias
// carries `<alias>.user_id = $1::int` in place of the app and namespace predicates. It only
// works inside the store's account-wipe transaction; `isAccountWipeStatement` names it.
// APP-PURGE ENUMERATION: a SELECT on `usage_app` / `doc` only, whose every alias carries
// `<alias>.app_id = $1` and `<alias>.ns > $2::text` (a keyset cursor) in place of `ns = $2`. It
// only works inside the store's app-purge transaction; `isAppPurgeStatement` names it.
// RATER LOOKUP: a SELECT on `doc` only, whose every alias carries `<alias>.rating_id = $1::int`
// and `<alias>.scope_uid = 0` in place of the app and namespace predicates. It only works inside
// the store's rater-lookup transaction; `isRaterLookupStatement` names it. The rating-id sequence
// (`appdata.doc_rating_id_seq`) is named only as `nextval`'s argument, never as a relation.

/** The appdata tables the store names: every statement's table is one of these. */
export const APPDATA_TABLES = [
  'doc',
  'doc_closed',
  'doc_index',
  'doc_mark',
  'doc_tomb',
  'maint_run',
  'usage_app',
  'usage_user',
] as const;

/**
 * The tables of marks, counters and their tallies, removed from the store
 * (docs/app-storage-generic-core.md, rollout step 5). Still in the schema (and so in the RLS
 * probes and the harness) until the hand-applied cleanup drops them, but a statement naming one
 * is a violation: nothing may read or write them any more.
 */
export const APPDATA_RETIRED_TABLES = ['doc_tally', 'mark_head'] as const;

/** Every table in the `appdata` schema today: the store's and the retired ones. */
export const APPDATA_SCHEMA_TABLES = [...APPDATA_TABLES, ...APPDATA_RETIRED_TABLES] as const;

/** The RLS settings (`appdata.<name>`), which are not relations. */
const SETTING_NAMES = new Set([
  'app_id',
  'ns',
  'review_maintenance',
  'account_wipe_uid',
  'app_purge_id',
  'rater_lookup_id',
]);

/** Sequences, named only as a quoted `nextval` argument: not relations. */
const SEQUENCE_NAMES = new Set(['doc_rating_id_seq']);

/** The two tables that record which namespaces a user has rows in. */
const ACCOUNT_WIPE_TABLES = new Set(['usage_user', 'doc_mark']);

/** The two tables that record which namespaces an app has rows in. */
const APP_PURGE_TABLES = new Set(['usage_app', 'doc']);

const NOT_AN_ALIAS = new Set([
  'where',
  'set',
  'on',
  'using',
  'join',
  'left',
  'inner',
  'values',
  'select',
  'returning',
  'order',
  'group',
  'limit',
  'for',
  'as',
]);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function scanStatement(sql: string): string[] {
  const violations: string[] = [];
  // Spellings that would reach the tables without matching the patterns below.
  if (/"appdata"|appdata\s*\.\s*"/i.test(sql)) violations.push('quoted appdata identifier');
  if (/search_path/i.test(sql)) violations.push('search_path change');
  if (
    /\bappdata\b/i.test(
      sql
        .replace(/appdata\.(?:[a-z_]+)/g, '')
        .replace(
          /'appdata\.(?:app_id|ns|review_maintenance|account_wipe_uid|app_purge_id|rater_lookup_id)'/g,
          ''
        )
    )
  ) {
    violations.push('appdata referenced in a non-canonical spelling');
  }
  if (/--|\/\*/.test(sql)) violations.push('comment inside an appdata statement');
  for (const m of sql.matchAll(/appdata\.([a-z_]+)_seq\b/g)) {
    if (!SEQUENCE_NAMES.has(`${m[1]}_seq`)) violations.push(`unknown appdata sequence ${m[1]}_seq`);
    else if (!new RegExp(`nextval\\('appdata\\.${m[1]}_seq'\\)`).test(sql)) {
      violations.push(`appdata sequence ${m[1]}_seq named outside nextval`);
    }
  }
  const all = [...sql.matchAll(/appdata\.([a-z_]+)/g)].filter(
    (m) => !SETTING_NAMES.has(m[1]) && !SEQUENCE_NAMES.has(m[1])
  );
  const refs = [
    ...sql.matchAll(
      /\b(FROM|JOIN|UPDATE|INTO)\s+appdata\.([a-z_]+)\b(?:\s+AS)?(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/gi
    ),
  ];
  if (all.length !== refs.length) {
    violations.push(
      `appdata referenced ${all.length} time(s) but only ${refs.length} in a FROM/JOIN/UPDATE/INTO position`
    );
  }
  for (const m of refs) {
    const keyword = m[1].toUpperCase();
    const table = m[2];
    const alias = m[3] && !NOT_AN_ALIAS.has(m[3].toLowerCase()) ? m[3] : null;
    if ((APPDATA_RETIRED_TABLES as readonly string[]).includes(table)) {
      violations.push(`retired appdata relation ${table}: no statement may name it`);
      continue;
    }
    if (!(APPDATA_TABLES as readonly string[]).includes(table)) {
      violations.push(`unknown appdata relation ${table}`);
      continue;
    }
    if (keyword === 'INTO') {
      const rest = sql.slice((m.index ?? 0) + m[0].length);
      if (!/^\s*\(\s*app_id\s*,\s*ns\s*,/.test(rest)) {
        violations.push(`INSERT into ${table} does not list app_id, ns first`);
      }
      if (!/(VALUES\s*\(\s*\$1\s*,\s*\$2\s*,|SELECT\s+\$1\s*,\s*\$2\s*,)/.test(rest)) {
        violations.push(`INSERT into ${table} does not write $1, $2 into app_id, ns`);
      }
      continue;
    }
    if (!alias) {
      violations.push(`${keyword} appdata.${table} has no alias`);
      continue;
    }
    const a = escape(alias);
    if (new RegExp(`\\b${a}\\.ns\\s+LIKE\\s+'rev:%'`).test(sql)) {
      // Review maintenance: read or delete only, and keyed on the request unless it is the
      // usage_app-only listing.
      if (!/^\s*(WITH\s+gone\s+AS\s+\(\s*DELETE|SELECT)\b/i.test(sql)) {
        violations.push(`maintenance statement on appdata.${table} is not a SELECT or DELETE`);
      }
      const listing = /^\s*SELECT\b/i.test(sql) && (table === 'usage_app' || table === 'doc');
      if (!listing && !new RegExp(`\\b${a}\\.app_id\\s*=\\s*\\$1(?![0-9])`).test(sql)) {
        violations.push(`appdata.${table} ${alias} lacks ${alias}.app_id = $1`);
      }
      continue;
    }
    if (
      new RegExp(
        `\\(\\s*${a}\\.app_id\\s*,\\s*${a}\\.ns\\s*\\)\\s*>\\s*\\(\\$2::text\\s*,\\s*\\$3::text\\)`
      ).test(sql) &&
      table === 'maint_run'
    ) {
      // Account-wipe enumeration of the maintenance runs: read only, keyed on the user by the
      // runs' content (`maintRunNamesUser`), which the wipe policy on `maint_run` admits.
      if (!/^\s*SELECT\b/i.test(sql)) {
        violations.push(`account-wipe statement on appdata.${table} is not a SELECT`);
      }
      continue;
    }
    if (new RegExp(`\\b${a}\\.user_id\\s*=\\s*\\$1::int\\b`).test(sql)) {
      // Account-wipe enumeration: read only, and only the two per-user tables.
      if (!/^\s*SELECT\b/i.test(sql)) {
        violations.push(`account-wipe statement on appdata.${table} is not a SELECT`);
      }
      if (!ACCOUNT_WIPE_TABLES.has(table)) {
        violations.push(`account-wipe statement reads appdata.${table}`);
      }
      continue;
    }
    if (new RegExp(`\\b${a}\\.ns\\s*>\\s*\\$2::text\\b`).test(sql)) {
      // App-purge enumeration: read only, only the two per-app tables, keyed on the app.
      if (!/^\s*SELECT\b/i.test(sql)) {
        violations.push(`app-purge statement on appdata.${table} is not a SELECT`);
      }
      if (!APP_PURGE_TABLES.has(table)) {
        violations.push(`app-purge statement reads appdata.${table}`);
      }
      if (!new RegExp(`\\b${a}\\.app_id\\s*=\\s*\\$1(?![0-9])`).test(sql)) {
        violations.push(`appdata.${table} ${alias} lacks ${alias}.app_id = $1`);
      }
      continue;
    }
    if (new RegExp(`\\b${a}\\.rating_id\\s*=\\s*\\$1::int\\b`).test(sql)) {
      // Rater lookup: read only, only `doc`, only shared rows.
      if (!/^\s*SELECT\b/i.test(sql)) {
        violations.push(`rater-lookup statement on appdata.${table} is not a SELECT`);
      }
      if (table !== 'doc') violations.push(`rater-lookup statement reads appdata.${table}`);
      if (!new RegExp(`\\b${a}\\.scope_uid\\s*=\\s*0\\b`).test(sql)) {
        violations.push(`appdata.${table} ${alias} lacks ${alias}.scope_uid = 0`);
      }
      continue;
    }
    if (!new RegExp(`\\b${a}\\.app_id\\s*=\\s*\\$1(?![0-9])`).test(sql)) {
      violations.push(`appdata.${table} ${alias} lacks ${alias}.app_id = $1`);
    }
    if (!new RegExp(`\\b${a}\\.ns\\s*=\\s*\\$2(?![0-9])`).test(sql)) {
      violations.push(`appdata.${table} ${alias} lacks ${alias}.ns = $2`);
    }
  }
  return violations;
}

/** A statement written in the review-maintenance shape (`ns LIKE 'rev:%'`). */
export function isReviewMaintenanceStatement(sql: string): boolean {
  return /\.ns\s+LIKE\s+'rev:%'/.test(sql);
}

/**
 * A statement written in the account-wipe enumeration shape: `user_id = $1::int`, or the
 * maintenance runs' `(app_id, ns) > ($2::text, $3::text)` keyset over `maint_run`.
 */
export function isAccountWipeStatement(sql: string): boolean {
  return (
    /\.user_id\s*=\s*\$1::int\b/.test(sql) ||
    /FROM\s+appdata\.maint_run\s+\w+[\s\S]*\(\s*\w+\.app_id\s*,\s*\w+\.ns\s*\)\s*>\s*\(\$2::text\s*,\s*\$3::text\)/.test(
      sql
    )
  );
}

/** A statement written in the app-purge enumeration shape (`ns > $2::text`). */
export function isAppPurgeStatement(sql: string): boolean {
  return /\.ns\s*>\s*\$2::text\b/.test(sql);
}

/** A statement written in the rater-lookup shape (`rating_id = $1::int`). */
export function isRaterLookupStatement(sql: string): boolean {
  return /\.rating_id\s*=\s*\$1::int\b/.test(sql);
}
