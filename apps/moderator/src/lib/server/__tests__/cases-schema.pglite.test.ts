import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import { executableSchemaSql, pgliteDialect } from './abuse-detection-pglite.harness';
import { readPiiLockdown } from '../cases/pii-lockdown';
import { IMPORTED_TEXT, shownEntity, showsStoredText } from '../cases/cases-tables';
import {
  CASE_NOTICE_STATUSES,
  CASE_PARTY_ROLES,
  CASE_CLOSED_TABLES,
  CASE_SOURCES,
  CASE_TARGET_STATES,
  CASES_COLUMNS,
} from '../cases/cases-tables';

/** `apps/moderator/cases/schema.sql`, applied to a real in-process Postgres. */

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = readFileSync(join(HERE, '../../../../cases/schema.sql'), 'utf8');
const DDL = executableSchemaSql(RAW);
const TABLES = Object.keys(CASES_COLUMNS);

let db: PGlite;
beforeEach(async () => {
  db = await freshPglite();
});
afterEach(async () => {
  await db.close();
});

async function seedCase(publicRef = 'TD-26-AAAAAA') {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO case_record (public_ref, process_key, state, source, received_at)
     VALUES ($1, 'backlog-2026-11', 'Open', 'import', now()) RETURNING id`,
    [publicRef]
  );
  return rows[0].id;
}

const insertNotice = (caseId: string, targetKey = 0) =>
  db.query(
    `INSERT INTO case_notice (case_id, target_key, notice_id, recipient_role, recipient_address,
       address_hash, subject_snapshot, body_snapshot)
     VALUES ($1, $2, 'T4', 'uploader', 'a@example.test', 'h', 's', 'b')`,
    [caseId, targetKey]
  );

const lockdown = () => readPiiLockdown(new Kysely<unknown>({ dialect: pgliteDialect(db) }));

/** The header's read-back query, as an applier would paste it. */
const HEADER_QUERY = (() => {
  const block = RAW.match(/-- Read back after applying[^\n]*\n((?:-- {3}.*\n)+)/);
  return block![1]
    .split('\n')
    .map((l) => l.replace(/^-- {3}/, ''))
    .join('\n');
})();
// count(*) is bigint; compare as numbers.
const headerReadBack = async () =>
  (await db.query<unknown[]>(HEADER_QUERY, [], { rowMode: 'array' })).rows[0].map((v) =>
    typeof v === 'bigint' ? Number(v) : v
  );

describe('cases/schema.sql', () => {
  it('stops psql on the first error', () => {
    // The harness strips psql meta-commands to run the file, so their presence is checked as text.
    expect(RAW).toMatch(/^\\set ON_ERROR_STOP on$/m);
  });

  it('applies twice without error (re-runnable)', async () => {
    await db.exec(DDL);
    await db.exec(DDL);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [TABLES]
    );
    expect(rows[0].n).toBe(TABLES.length);
  });

  it('has exactly the columns cases-tables.ts declares, and the header states their count', async () => {
    await db.exec(DDL);
    const { rows } = await db.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [TABLES]
    );
    const actual = Object.fromEntries(
      TABLES.map((t) => [
        t,
        rows
          .filter((r) => r.table_name === t)
          .map((r) => r.column_name)
          .sort(),
      ])
    );
    const declared = Object.fromEntries(
      Object.entries(CASES_COLUMNS).map(([t, cols]) => [t, [...cols].sort()])
    );
    expect(actual).toEqual(declared);

    const total = Object.values(CASES_COLUMNS).reduce((n, cols) => n + cols.length, 0);
    expect(rows).toHaveLength(total);
    // The read-back in the file's header prints this count as its 5th column.
    const header = RAW.match(/Expected: 8 \| 8 \| 2 \| t \| (\d+)/);
    expect(header?.[1]).toBe(String(total));
  });

  it('refuses a second notice with the same case, target, notice and recipient', async () => {
    await db.exec(DDL);
    const caseId = await seedCase();
    await insertNotice(caseId);
    await expect(insertNotice(caseId)).rejects.toThrow(/case_notice_idem_key/);
    await insertNotice(caseId, 1); // another target is another notice
  });

  it('refuses a second case with the same public reference, or the same submission', async () => {
    await db.exec(DDL);
    await seedCase('TD-26-BBBBBB');
    await expect(seedCase('TD-26-BBBBBB')).rejects.toThrow(/case_record_public_ref_key/);

    const submit = (ref: string) =>
      db.query(
        `INSERT INTO case_record (public_ref, process_key, state, source, received_at, submission_id)
         VALUES ($1, 'dmca', 'Open', 'form', now(), 'sub-1')`,
        [ref]
      );
    await submit('TD-26-CCCCCC');
    await expect(submit('TD-26-DDDDDD')).rejects.toThrow(/submission_id/);
  });

  it('writes one removal attempt once', async () => {
    await db.exec(DDL);
    const caseId = await seedCase();
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO case_target (case_id, url) VALUES ($1, 'https://example.test/i/1') RETURNING id`,
      [caseId]
    );
    const started = (attempt: number) =>
      db.query(
        `INSERT INTO case_event (case_id, case_target_id, type, attempt)
         VALUES ($1, $2, 'action_started', $3)`,
        [caseId, rows[0].id, attempt]
      );
    await started(1);
    await expect(started(1)).rejects.toThrow(/case_event_attempt_key/);
    await started(2);
  });

  // Each value set in cases-tables.ts must be exactly what its CHECK admits.
  it.each([
    ['case_record', 'source', CASE_SOURCES, 'case_record_source_check'],
    ['case_target', 'state', CASE_TARGET_STATES, 'case_target_state_check'],
    ['case_notice', 'status', CASE_NOTICE_STATUSES, 'case_notice_status_check'],
    ['case_party', 'role', CASE_PARTY_ROLES, 'case_party_role_check'],
  ] as const)('%s.%s admits exactly its declared values', async (_t, _c, values, constraint) => {
    await db.exec(DDL);
    const { rows } = await db.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
      [constraint]
    );
    const admitted = [...rows[0].def.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(admitted).toEqual([...values].sort());
  });

  it('leaves the read-only role the definitions and nothing else, whatever it was granted before', async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    // A broad default set up earlier is the case the REVOKE exists for: without it, every new table
    // would be readable and writable.
    await db.exec(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO internal_tools_ro`);
    await db.exec(DDL);
    const { rows } = await db.query<{ t: string; can_read: boolean; can_write: boolean }>(
      `SELECT t, has_any_column_privilege('internal_tools_ro', t, 'SELECT') AS can_read,
              has_table_privilege('internal_tools_ro', t, 'INSERT, UPDATE, DELETE, TRUNCATE') AS can_write
       FROM unnest($1::text[]) t`,
      [TABLES]
    );
    const closed = new Set<string>(CASE_CLOSED_TABLES);
    expect(rows.map((r) => [r.t, r.can_read, r.can_write])).toEqual(
      TABLES.map((t) => [t, !closed.has(t), false])
    );
    expect(await lockdown()).toBe('ok');
  });

  it.each(CASE_CLOSED_TABLES)("the header's read-back reports a read grant on %s", async (t) => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    await db.exec(`GRANT SELECT ON ${t} TO internal_tools_ro`);
    expect((await headerReadBack())[3]).toBe(false);
    await db.exec(DDL);
    expect((await headerReadBack())[3]).toBe(true);
  });

  it('gives PUBLIC nothing on any case table', async () => {
    await db.exec(`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC`);
    await db.exec(DDL);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM unnest($1::text[]) t
       WHERE has_table_privilege('public', t, 'SELECT')`,
      [TABLES]
    );
    expect(rows[0].n).toBe(0);
  });

  it('reports the lockdown open when the role can SET ROLE to one that reads a closed table', async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    expect(await lockdown()).toBe('ok');
    await db.exec(`CREATE ROLE readers; GRANT SELECT ON case_notice TO readers`);
    await db.exec(`GRANT readers TO internal_tools_ro WITH INHERIT FALSE`);
    expect(await lockdown()).toBe('open');
    expect((await headerReadBack())[3]).toBe(false);
  });

  it.each([
    ['to the role', `GRANT SELECT ON ALL TABLES IN SCHEMA public TO internal_tools_ro`],
    ['to PUBLIC', `GRANT SELECT ON case_notice TO PUBLIC`],
  ])('reports a read grant made after the apply %s as open', async (_, grant) => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    expect(await lockdown()).toBe('ok');
    await db.exec(grant);
    expect(await lockdown()).toBe('open');
    expect((await headerReadBack())[3]).toBe(false);
  });

  it('reports a write grant made after the apply, and a re-run removes it', async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    await db.exec(`GRANT UPDATE ON case_event TO internal_tools_ro`);
    expect(await lockdown()).toBe('open');
    await db.exec(DDL);
    expect(await lockdown()).toBe('ok');
  });

  it('reports a column-level write grant as open', async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    await db.exec(`GRANT UPDATE (state) ON case_record TO internal_tools_ro`);
    expect(await lockdown()).toBe('open');
    expect((await headerReadBack())[3]).toBe(false);
  });

  it('keeps the old CHECK when re-adding it fails, because each pair runs as one statement', async () => {
    await db.exec(DDL);
    await seedCase(); // source 'import'
    // The source block exactly as written, with 'import' narrowed out: psql runs it as one statement.
    const block = RAW.match(
      /DO \$\$\nBEGIN\n {2}ALTER TABLE case_record DROP CONSTRAINT IF EXISTS case_record_source_check;[\s\S]*?END \$\$;/
    )![0];
    await expect(db.exec(block.replace("'report', 'import'", "'report'"))).rejects.toThrow();
    const { rows } = await db.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'case_record_source_check'`
    );
    expect(rows).toHaveLength(1);
  });

  it('reports a write the role can reach through SET ROLE as open', async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    await db.exec(DDL);
    await db.exec(`CREATE ROLE writers; GRANT UPDATE ON case_event TO writers`);
    await db.exec(`GRANT writers TO internal_tools_ro WITH INHERIT FALSE`);
    expect(await lockdown()).toBe('open');
    expect((await headerReadBack())[3]).toBe(false);
  });

  it('reports no-role when the read-only role does not exist', async () => {
    await db.exec(DDL);
    expect(await lockdown()).toBe('no-role');
  });

  it('refuses a removal attempt with no target', async () => {
    await db.exec(DDL);
    const caseId = await seedCase();
    await expect(
      db.query(`INSERT INTO case_event (case_id, type, attempt) VALUES ($1, 'action_started', 1)`, [
        caseId,
      ])
    ).rejects.toThrow(/case_event_attempt_target_check/);
  });

  it('brings a changed value set back to the file on a re-run', async () => {
    await db.exec(DDL);
    await db.exec(`ALTER TABLE case_record DROP CONSTRAINT case_record_source_check;
      ALTER TABLE case_record ADD CONSTRAINT case_record_source_check CHECK (source IN ('form'))`);
    await db.exec(DDL);
    await expect(seedCase()).resolves.toBeDefined(); // source 'import' is admitted again
  });

  describe('case feed views', () => {
    // The disclosure to the read-only role, as the case owners agreed it. Never the submitter, the
    // parties, a target's url, an uploader or the content's hash.
    const FEED_COLUMNS = {
      case_feed_v: [
        'id',
        'public_ref',
        'process_key',
        'state',
        'is_test',
        'source',
        'imported',
        'minor_flag',
        'received_at',
        'warn_at',
        'due_at',
        'decided_at',
        'restore_earliest_at',
        'restore_latest_at',
        'updated_at',
      ],
      case_target_feed_v: ['id', 'case_id', 'entity_type', 'entity_id', 'state', 'acted_at'],
    };
    const VIEWS = Object.keys(FEED_COLUMNS);

    const VIEWS_QUERY = (() => {
      const block = RAW.match(/-- Read back the feed views[^\n]*\n((?:-- {3}.*\n)+)/);
      return block![1]
        .split('\n')
        .map((l) => l.replace(/^-- {3}/, ''))
        .join('\n');
    })();
    const MASK_QUERY = (() => {
      const block = RAW.match(/-- Read back the mask[^\n]*\n((?:-- {3}.*\n)+)/);
      return block![1]
        .split('\n')
        .map((l) => l.replace(/^-- {3}/, ''))
        .join('\n');
    })();
    const viewsReadBack = async () =>
      (await db.query<unknown[]>(VIEWS_QUERY, [], { rowMode: 'array' })).rows[0].map((v) =>
        typeof v === 'bigint' ? Number(v) : v
      );

    /** Run `sql` as the read-only role, as an agent on that login would. */
    const asRo = async <T>(sql: string) => {
      await db.exec('SET ROLE internal_tools_ro');
      try {
        return (await db.query<T>(sql)).rows;
      } finally {
        await db.exec('RESET ROLE');
      }
    };

    beforeEach(async () => {
      await db.exec(`CREATE ROLE internal_tools_ro`);
      await db.exec(DDL);
    });

    it('expose exactly the agreed columns', async () => {
      const { rows } = await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = ANY($1)`,
        [VIEWS]
      );
      const actual = Object.fromEntries(
        VIEWS.map((v) => [
          v,
          rows
            .filter((r) => r.table_name === v)
            .map((r) => r.column_name)
            .sort(),
        ])
      );
      expect(actual).toEqual(
        Object.fromEntries(Object.entries(FEED_COLUMNS).map(([v, c]) => [v, [...c].sort()]))
      );
    });

    it('give the read-only role neither the views nor the tables behind them', async () => {
      await seedCase('TD-26-FEEDAA');
      for (const t of ['case_feed_v', 'case_target_feed_v', 'case_record', 'case_target'])
        await expect(asRo(`SELECT 1 FROM ${t}`)).rejects.toThrow(/permission denied/);
      expect(await lockdown()).toBe('ok');
      // PGlite connects as postgres, so `owned` reads 0 here and 2 under internal_tools.
      expect(await viewsReadBack()).toEqual([false, 0]);
    });

    it('show nothing an import file said, and a form case as stored', async () => {
      const canary = 'CANARY Jane Doe';
      const { rows } = await db.query<{ id: string; public_ref: string }>(
        `INSERT INTO case_record (public_ref, process_key, state, source, received_at)
         VALUES ('TD-26-IMPAAA', $1, $1, 'import', now()), ('TD-26-FORMAA', 'dmca-notice', 'Open', 'form', now())
         RETURNING id, public_ref`,
        [canary]
      );
      const imported = rows.find((r) => r.public_ref === 'TD-26-IMPAAA')!.id;
      await db.query(
        `INSERT INTO case_target (case_id, url, entity_type, entity_id, uploader_user_id, p_hash)
         VALUES ($1, $2, $2, 9, 2, 'ph')`,
        [imported, `https://elsewhere.test/${canary}`]
      );
      const cases = (
        await db.query<Record<string, unknown>>(`SELECT * FROM case_feed_v ORDER BY public_ref`)
      ).rows;
      const targets = (await db.query<Record<string, unknown>>(`SELECT * FROM case_target_feed_v`))
        .rows;
      expect(JSON.stringify([cases, targets])).not.toContain('CANARY');
      const shown = (source: string, process: string, state: string) =>
        showsStoredText(source, false)
          ? [process, state]
          : [IMPORTED_TEXT.process, IMPORTED_TEXT.state];
      expect(cases.map((c) => [c.public_ref, c.process_key, c.state])).toEqual([
        ['TD-26-FORMAA', ...shown('form', 'dmca-notice', 'Open')],
        ['TD-26-IMPAAA', ...shown('import', canary, canary)],
      ]);
      expect(targets.map((t) => [t.entity_type, t.entity_id])).toEqual([[null, null]]);
    });

    it('show a target item by the same rule as shownEntity', async () => {
      const caseId = await seedCase();
      // 'İmage': a locale-aware lower() folds it onto 'image'; toLowerCase() and COLLATE "C" don't.
      // PGlite runs in the C locale, so this row alone can't catch a lost COLLATE "C": checked below.
      const types = ['Model', 'image', 'POST', 'Article', 'Civitai', 'İmage', '', null];
      for (const [i, type] of types.entries())
        await db.query(
          `INSERT INTO case_target (case_id, url, entity_type, entity_id, uploader_user_id, p_hash)
           VALUES ($1, 'https://example.test/' || $3::int, $2, $3, 2, 'ph')`,
          [caseId, type, i + 1]
        );
      const { rows } = await db.query<{
        entity_type: string | null;
        entity_id: string | number | null;
      }>(`SELECT entity_type, entity_id FROM case_target_feed_v ORDER BY id`);
      expect(
        rows.map((r) => [r.entity_type, r.entity_id === null ? null : Number(r.entity_id)])
      ).toEqual(
        types.map((type, i) => {
          const { entityType, entityId } = shownEntity(type, i + 1, false);
          return [entityType, entityId];
        })
      );
      const { rows: def } = await db.query<{ d: string }>(
        `SELECT pg_get_viewdef('case_target_feed_v'::regclass) AS d`
      );
      expect(def[0].d.match(/COLLATE "C"/g)).toHaveLength(2);
    });

    it('the mask read-back counts no unmasked row, with imported cases present', async () => {
      const caseId = await seedCase();
      await db.query(
        `INSERT INTO case_target (case_id, url, entity_type, entity_id, uploader_user_id, p_hash)
         VALUES ($1, 'https://elsewhere.test/x', 'gallery', 5, 2, 'ph')`,
        [caseId]
      );
      const counts = async () =>
        Object.values((await db.query<Record<string, bigint | number>>(MASK_QUERY)).rows[0]).map(
          Number
        );
      expect(await counts()).toEqual([0, 0, 1]);

      // The same views unmasked, as an older copy of this file made them: the read-back must see both.
      await db.exec(`
        CREATE OR REPLACE VIEW case_feed_v AS
          SELECT id, public_ref, process_key, state, is_test, source,
                 (import_batch_id IS NOT NULL) AS imported, minor_flag, received_at, warn_at, due_at,
                 decided_at, restore_earliest_at, restore_latest_at, updated_at
          FROM case_record;
        CREATE OR REPLACE VIEW case_target_feed_v AS
          SELECT id, case_id, entity_type, entity_id, state, acted_at FROM case_target;`);
      expect(await counts()).toEqual([1, 1, 1]);
    });

    it('lose a grant made after the apply on a re-run', async () => {
      await db.exec(`GRANT SELECT, UPDATE ON case_feed_v TO internal_tools_ro`);
      expect((await headerReadBack())[3]).toBe(false);
      expect((await viewsReadBack())[0]).toBe(true);
      await db.exec(DDL);
      expect((await headerReadBack())[3]).toBe(true);
      expect((await viewsReadBack())[0]).toBe(false);
      await expect(asRo(`SELECT 1 FROM case_feed_v`)).rejects.toThrow(/permission denied/);
    });

    // Both views are auto-updatable: a write grant on one writes the closed table behind it.
    it.each([
      ['to the role', `GRANT UPDATE ON case_feed_v TO internal_tools_ro`],
      ['to PUBLIC', `GRANT DELETE ON case_target_feed_v TO PUBLIC`],
      [
        'through SET ROLE',
        `CREATE ROLE writers; GRANT INSERT ON case_target_feed_v TO writers;
         GRANT writers TO internal_tools_ro WITH INHERIT FALSE`,
      ],
    ])('report a write grant on one made %s as open', async (_, grant) => {
      expect(await lockdown()).toBe('ok');
      await db.exec(grant);
      expect(await lockdown()).toBe('open');
      expect((await headerReadBack())[3]).toBe(false);
    });

    it.each([
      ['directly', `GRANT SELECT ON case_target_feed_v TO internal_tools_ro`],
      [
        'through SET ROLE',
        `CREATE ROLE feedreaders; GRANT SELECT ON case_feed_v TO feedreaders;
         GRANT feedreaders TO internal_tools_ro WITH INHERIT FALSE`,
      ],
    ])('a read grant on either view made %s is reported by every check', async (_, grant) => {
      expect(await lockdown()).toBe('ok');
      await db.exec(grant);
      expect(await viewsReadBack()).toEqual([true, 0]);
      expect(await lockdown()).toBe('open');
      expect((await headerReadBack())[3]).toBe(false);
    });

    it('stop a re-run, naming the view, when another role owns one', async () => {
      await db.exec(
        `CREATE ROLE someone_else; ALTER VIEW case_target_feed_v OWNER TO someone_else`
      );
      await expect(db.exec(DDL)).rejects.toThrow(/case_target_feed_v \(someone_else\)/);
    });

    it('do not open the lockdown before the re-run creates them', async () => {
      await db.exec(`DROP VIEW case_feed_v, case_target_feed_v`);
      expect(await lockdown()).toBe('ok');
      expect((await headerReadBack())[3]).toBe(true);
    });

    it('give PUBLIC nothing, and a re-run takes back a grant made since', async () => {
      await db.exec(`GRANT SELECT ON case_feed_v, case_target_feed_v TO PUBLIC`);
      await db.exec(DDL);
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM unnest($1::text[]) v
         WHERE has_table_privilege('public', v, 'SELECT')`,
        [VIEWS]
      );
      expect(rows[0].n).toBe(0);
    });
  });

  describe('Legal DMCA notice view', () => {
    // Never a target's uploader, a content hash, the parties or the messages: a column added here is
    // disclosed to the Legal desk. Decided in civitai/civitai#11759.
    const LEGAL_COLUMNS = [
      'case_id',
      'public_ref',
      'process_key',
      'state',
      'received_at',
      'due_at',
      'submitter',
      'statements',
      'details',
      'target_id',
      'target_url',
      'entity_type',
      'entity_id',
    ];

    const LEGAL_QUERY = (() => {
      const block = RAW.match(/-- Read back the Legal view[^\n]*\n((?:-- {3}.*\n)+)/);
      return block![1]
        .split('\n')
        .map((l) => l.replace(/^-- {3}/, ''))
        .join('\n');
    })();
    const legalReadBack = async () =>
      (await db.query<unknown[]>(LEGAL_QUERY, [], { rowMode: 'array' })).rows[0].map((v) =>
        typeof v === 'bigint' ? Number(v) : v
      );

    const as = async <T>(role: string, sql: string) => {
      await db.exec(`SET ROLE ${role}`);
      try {
        return (await db.query<T>(sql)).rows;
      } finally {
        await db.exec('RESET ROLE');
      }
    };

    /** A form whose only non-contact field is `works`. */
    const formVersion = async () => {
      const { rows } = await db.query<{ id: string }>(
        `WITH d AS (INSERT INTO process_definition (key) VALUES ('form-' || gen_random_uuid()) RETURNING id)
         INSERT INTO process_definition_version (definition_id, definition, created_by_id)
         SELECT id, '{"fields": [{"id": "name"}, {"id": "works"}]}', 1 FROM d RETURNING id`
      );
      return rows[0].id;
    };

    // Details carry a key the form doesn't have, as an import or a stray write could.
    const fileCase = async (
      publicRef: string,
      processKey: string,
      { isTest = false, imported = false } = {}
    ) => {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO case_record (public_ref, process_key, state, source, received_at, is_test,
           definition_version_id, submitter, statements, details)
         VALUES ($1, $2, 'Open', $3, now(), $4, $5, '{"name": "C", "email": "c@example.test"}',
           '[{"id": "good_faith", "label": "Good faith", "value": true, "ip_hash": "x"}]',
           '{"works": "My work", "uploader_email": "u@example.test"}')
         RETURNING id`,
        [
          publicRef,
          processKey,
          imported ? 'import' : 'form',
          isTest,
          imported ? null : await formVersion(),
        ]
      );
      await db.query(
        `INSERT INTO case_target (case_id, url, entity_type, entity_id, uploader_user_id, p_hash)
         VALUES ($1, 'https://example.test/i/1', 'Image', 1, 2, 'ph')`,
        [rows[0].id]
      );
      return rows[0].id;
    };

    beforeEach(async () => {
      await db.exec(`CREATE ROLE internal_tools_ro; CREATE ROLE internal_tools_legal`);
      await db.exec(DDL);
    });

    it('exposes exactly the agreed columns', async () => {
      const { rows } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'case_legal_dmca_notice_v'`
      );
      expect(rows.map((r) => r.column_name).sort()).toEqual([...LEGAL_COLUMNS].sort());
    });

    it("gives the Legal role a DMCA notice's and counter-notice's fields, and no other case", async () => {
      await fileCase('TD-26-NOTICE', 'dmca-notice');
      await fileCase('TD-26-COUNTR', 'dmca-counter-notice');
      await fileCase('TD-26-OTHERR', 'backlog-2026-11');
      await fileCase('TD-26-TESTTT', 'dmca-notice', { isTest: true });
      await fileCase('TD-26-TESTCN', 'dmca-counter-notice', { isTest: true });
      const row = {
        submitter: { name: 'C', email: 'c@example.test' },
        statements: [{ id: 'good_faith', label: 'Good faith', value: true }],
        details: { works: 'My work' },
        target_url: 'https://example.test/i/1',
        entity_id: 1,
      };
      expect(
        await as(
          'internal_tools_legal',
          `SELECT public_ref, process_key, submitter, statements, details, target_url, entity_id
           FROM case_legal_dmca_notice_v ORDER BY public_ref`
        )
      ).toEqual([
        { public_ref: 'TD-26-COUNTR', process_key: 'dmca-counter-notice', ...row },
        { public_ref: 'TD-26-NOTICE', process_key: 'dmca-notice', ...row },
      ]);
    });

    it('shows no details of an imported notice, which has no form to vouch for its keys', async () => {
      await fileCase('TD-26-IMPORT', 'dmca-notice', { imported: true });
      expect(
        await as('internal_tools_legal', `SELECT public_ref, details FROM case_legal_dmca_notice_v`)
      ).toEqual([{ public_ref: 'TD-26-IMPORT', details: {} }]);
    });

    it('shuts the Legal role out of everything else', async () => {
      for (const t of ['case_record', 'case_target', 'case_party', 'case_feed_v'])
        await expect(as('internal_tools_legal', `SELECT 1 FROM ${t}`)).rejects.toThrow(
          /permission denied/
        );
      expect(await legalReadBack()).toEqual([true, true, 0]);
    });

    it('is closed to the read-only role, and a grant on it reads as open until a re-run', async () => {
      await expect(
        as('internal_tools_ro', `SELECT 1 FROM case_legal_dmca_notice_v`)
      ).rejects.toThrow(/permission denied/);
      expect(await lockdown()).toBe('ok');
      await db.exec(`GRANT SELECT ON case_legal_dmca_notice_v TO internal_tools_ro`);
      expect(await lockdown()).toBe('open');
      expect((await headerReadBack())[3]).toBe(false);
      await db.exec(DDL);
      expect(await lockdown()).toBe('ok');
    });

    it.each(CASE_CLOSED_TABLES)(
      'reports a grant on %s to the Legal role, and a re-run takes it back',
      async (t) => {
        await db.exec(`GRANT SELECT ON ${t} TO internal_tools_legal`);
        expect((await legalReadBack())[1]).toBe(false);
        await db.exec(DDL);
        expect(await legalReadBack()).toEqual([true, true, 0]);
      }
    );

    it.each([
      ['a read of a case table', `GRANT SELECT ON case_record TO internal_tools_legal`],
      ['a write on its view', `GRANT UPDATE ON case_legal_dmca_notice_v TO internal_tools_legal`],
      // The read-only role may read the definitions, so only the Legal check can call this one open.
      ['a read through PUBLIC', `GRANT SELECT ON process_definition TO PUBLIC`],
      [
        'a read through SET ROLE',
        `CREATE ROLE readers; GRANT SELECT ON case_target TO readers;
         GRANT readers TO internal_tools_legal WITH INHERIT FALSE`,
      ],
    ])('reports %s by the Legal role as open, in the app and the read-back', async (_, grant) => {
      expect(await lockdown()).toBe('ok');
      await db.exec(grant);
      expect(await lockdown()).toBe('open');
      expect((await legalReadBack())[1]).toBe(false);
    });

    // A cheap function in a query is planned before the view's filter unless the view is a barrier.
    it('never lets a function in a query see the cases the filter drops', async () => {
      await fileCase('TD-26-NOTICE', 'dmca-notice');
      await fileCase('TD-26-OTHERR', 'backlog-2026-11');
      await db.exec(`
        CREATE TABLE seen (ref text);
        CREATE FUNCTION peek(ref text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER COST 0.0000001
          AS $$ BEGIN INSERT INTO seen VALUES (ref); RETURN true; END $$;
        GRANT EXECUTE ON FUNCTION peek(text) TO internal_tools_legal`);
      const seenRefs = async () => {
        await db.exec(`TRUNCATE seen`);
        // A seq scan, as on a large table: an index on the filtered column would hide the leak.
        await db.exec(`SET enable_indexscan = off; SET enable_bitmapscan = off`);
        await as(
          'internal_tools_legal',
          `SELECT 1 FROM case_legal_dmca_notice_v WHERE peek(public_ref)`
        );
        return (await db.query<{ ref: string }>(`SELECT ref FROM seen ORDER BY ref`)).rows.map(
          (r) => r.ref
        );
      };
      expect(await seenRefs()).toEqual(['TD-26-NOTICE']);
      // The control: without the barrier the same query sees the other case.
      await db.exec(`ALTER VIEW case_legal_dmca_notice_v RESET (security_barrier)`);
      expect(await seenRefs()).toContain('TD-26-OTHERR');
    });

    it('applies without the Legal role, giving the view no reader', async () => {
      await db.exec(`DROP VIEW case_legal_dmca_notice_v`);
      await db.exec(`DROP OWNED BY internal_tools_legal; DROP ROLE internal_tools_legal`);
      await db.exec(DDL);
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants
         WHERE table_name = 'case_legal_dmca_notice_v' AND grantee <> current_user`
      );
      expect(rows[0].n).toBe(0);
    });

    it('does not open the lockdown before the re-run creates it', async () => {
      await db.exec(`DROP VIEW case_legal_dmca_notice_v`);
      expect(await lockdown()).toBe('ok');
      expect((await headerReadBack())[3]).toBe(true);
    });
  });

  // The read-back in the header is what an applier runs in production; run it here, as written.
  it("the header's read-back tells an unapplied database from an applied one", async () => {
    await db.exec(`CREATE ROLE internal_tools_ro`);
    expect(await headerReadBack()).toEqual([0, 0, 0, false, 0]);
    await db.exec(DDL);
    // PGlite connects as postgres, so the owner column reads 0 here and 8 under internal_tools.
    expect(await headerReadBack()).toEqual([8, 0, 2, true, 88]);
    expect(await lockdown()).toBe('ok');
  });
});
