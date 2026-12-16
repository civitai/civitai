import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The recipe runner loop is shadow only (pipe `mode: shadow`, platform-wire § 7): it writes
 * data.civitai.com and the runner's own ledger, never civitai.com's moderation state (a Report, the
 * mod queue, ModActivity, an enforcement action, a notification). The loop, its reconciler and every
 * module they reach are scanned here: the tables each file's SQL names and the modules it imports.
 * A table or module named by a variable fails, since the scan cannot read it. Letting a recipe run
 * act is a design change: make it there first, then update these lists.
 *
 * Known limit: comments are stripped before scanning, so a string containing a comment opener
 * hides the code after it up to the next comment close.
 */
const SCANNED: Record<string, { tables: string[]; imports: string[] }> = {
  'src/server/services/blocks/recipe-runner-loop.service.ts': {
    tables: ['runner_run_attempts'],
    imports: [
      '@civitai/db-queries/recipe-runner',
      '~/server/services/blocks/recipe-runs.client',
      '~/server/services/blocks/recipe-runs.read',
      '~/server/services/blocks/runner-ledger.service',
      '~/server/services/blocks/runner-mint.service',
    ],
  },
  'src/server/services/blocks/runner-reconcile.service.ts': {
    tables: [],
    imports: [
      '~/server/services/blocks/attempt-ledger.service',
      '~/server/services/blocks/recipe-runner-loop.service',
      '~/server/services/blocks/runner-ledger.service',
    ],
  },
  // The consent lock, state move and settle the runner ledger shares with the delegate one.
  'src/server/services/blocks/attempt-ledger.service.ts': {
    tables: ['OauthConsent', 'app_blocks', 'block_delegate_attempts', 'runner_run_attempts'],
    imports: [],
  },
  'src/server/services/blocks/recipe-runs.read.ts': {
    tables: [],
    imports: [
      '~/server/registry-client/subscribe-read',
      '~/server/services/blocks/recipe-runs.origin-sig',
    ],
  },
  'src/server/registry-client/subscribe-read.ts': {
    tables: [],
    imports: ['~/server/services/blocks/recipe-runs.origin-sig'],
  },
  'src/server/services/blocks/recipe-runs.origin-sig.ts': {
    // `advanced` is the seq upsert's CTE, not a table.
    tables: ['RecipeRunSeq', 'advanced'],
    imports: ['~/server/registry-adapter/release'],
  },
  'src/server/registry-adapter/release.ts': {
    tables: [],
    imports: ['~/server/registry-adapter/urn'],
  },
  'src/server/registry-adapter/urn.ts': { tables: [], imports: [] },
  'src/server/services/blocks/recipe-runs.client.ts': { tables: [], imports: [] },
  'src/server/services/blocks/runner-ledger.service.ts': {
    tables: ['runner_run_attempts'],
    imports: [
      '@civitai/db-queries/recipe-runner',
      '~/server/services/blocks/attempt-ledger.service',
      '~/server/services/blocks/runner-mint.service',
    ],
  },
  'src/server/services/blocks/runner-mint.service.ts': {
    tables: [],
    imports: ['@civitai/db-queries/recipe-runner'],
  },
  'packages/civitai-db-queries/src/recipe-runner.db.ts': {
    tables: [
      'OauthClient',
      'OauthConsent',
      'app_blocks',
      'runner_client_bindings',
      'runner_run_attempts',
      'runner_run_authorizations',
    ],
    imports: [],
  },
};
/** The scanned module each local specifier resolves to. */
const SCANNED_SPECIFIERS: Record<string, string> = {
  '~/server/services/blocks/recipe-runner-loop.service':
    'src/server/services/blocks/recipe-runner-loop.service.ts',
  '@civitai/db-queries/recipe-runner': 'packages/civitai-db-queries/src/recipe-runner.db.ts',
  '~/server/services/blocks/recipe-runs.client': 'src/server/services/blocks/recipe-runs.client.ts',
  '~/server/services/blocks/recipe-runs.read': 'src/server/services/blocks/recipe-runs.read.ts',
  '~/server/registry-client/subscribe-read': 'src/server/registry-client/subscribe-read.ts',
  '~/server/services/blocks/recipe-runs.origin-sig':
    'src/server/services/blocks/recipe-runs.origin-sig.ts',
  '~/server/registry-adapter/release': 'src/server/registry-adapter/release.ts',
  '~/server/registry-adapter/urn': 'src/server/registry-adapter/urn.ts',
  '~/server/services/blocks/runner-ledger.service':
    'src/server/services/blocks/runner-ledger.service.ts',
  '~/server/services/blocks/attempt-ledger.service':
    'src/server/services/blocks/attempt-ledger.service.ts',
  '~/server/services/blocks/runner-mint.service':
    'src/server/services/blocks/runner-mint.service.ts',
};
/**
 * Reviewed leaves: config, logging, HTTP, types, and the orchestrator client the loop submits through.
 * None writes civitai.com moderation state.
 */
const LEAVES = [
  '@civitai/auth',
  '@civitai/auth/buzz-limit',
  '@civitai/db-schema/kysely',
  '@civitai/orchestration-client',
  '@trpc/server',
  '~/env/server',
  '~/server/auth/hub-service-token',
  '~/server/common/constants',
  '~/server/db/kyselyDb',
  '~/server/flipt/client',
  '~/server/logging/client',
  '~/server/services/orchestrator/client',
  '~/server/services/orchestrator/workflows',
  '~/server/utils/fetch-timeout',
  '~/server/utils/url-helpers',
  '~/shared/constants/token-scope.constants',
  'kysely',
  'superjson',
  'zod',
  // The reconciler's settle and refund: workflow status, Buzz reservation legs and author-fee
  // reversal, the same paths every App Blocks workflow settles through.
  '~/server/redis/client',
  '~/server/services/block-token.service',
  '~/server/services/blocks/author-fee-charge.service',
  '~/server/services/blocks/block-workflows.service',
  '~/server/services/blocks/custom-comfy-settle.service',
  '~/server/services/blocks/workflow.service',
  '~/server/services/orchestrator/assert-workflow-owner',
];

/** Code with comments removed, so prose after "from" or "into" is not read as a table. */
const code = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/**
 * Every table the code names: after a SQL keyword (optionally schema-qualified, any case), through
 * sql.table/id/ref, or through a Kysely builder (selectFrom, updateTable, insertInto, deleteFrom).
 */
function tablesIn(src: string) {
  const text = code(src);
  const keyword = [
    ...text.matchAll(
      /\b(?:from|update(?:\s+only)?|into|join|table)\s+(?:"?[A-Za-z_]\w*"?\s*\.\s*)?"?([A-Za-z_]\w*)"?/gi
    ),
  ].map((m) => m[1]);
  const helpers = [...text.matchAll(/\bsql\s*\.\s*(?:table|id|ref)\s*\(([^)]*)\)/g)].flatMap((m) =>
    [...m[1].matchAll(/['"`]([^'"`]+)['"`]/g)].flatMap((s) => s[1].split('.'))
  );
  const builders = [
    ...text.matchAll(
      /\.(?:selectFrom|updateTable|insertInto|deleteFrom|replaceInto|mergeInto)\(\s*['"`]([^'"`\s]+)/g
    ),
  ].map((m) => m[1].split(/\s+as\s+|\./i).pop() as string);
  return new Set([...keyword, ...helpers, ...builders]);
}

/** Every module specifier: static, side-effect, dynamic and require imports, of any origin. */
function importsIn(src: string) {
  return new Set(
    [
      ...src.matchAll(
        /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g
      ),
    ]
      .map((m) => m[1])
      .filter((s) => !s.startsWith('node:'))
  );
}

/** A plain string argument: quoted, or a backtick string with no substitution. */
const LITERAL = String.raw`\s*(?:'[^']*'|"[^"]*"|\x60[^\x60$]*\x60)\s*`;
const ALL_LITERAL = new RegExp(`^${LITERAL}(?:,${LITERAL})*,?\\s*$`);

/** Table helpers, Kysely builders and dynamic imports whose argument is not a plain string. */
function nonLiteralIn(src: string) {
  const text = code(src);
  return [
    ...text.matchAll(/\bsql\s*\.\s*(?:table|id|ref)\s*\(([^)]*)\)/g),
    ...text.matchAll(
      /\.(?:selectFrom|updateTable|insertInto|deleteFrom|replaceInto|mergeInto)\(([^)]*)\)/g
    ),
    ...text.matchAll(/\bimport\s*\(([^)]*)\)/g),
  ]
    .filter((m) => !ALL_LITERAL.test(m[1]))
    .map((m) => m[0]);
}

describe('no-recipe-runner-moderation-write', () => {
  describe.each(Object.entries(SCANNED))('%s', (file, allowed) => {
    const src = readFileSync(file, 'utf8');

    it('names only its listed tables in its SQL', () => {
      expect([...tablesIn(src)].sort()).toEqual([...allowed.tables].sort());
    });

    it('writes through no ORM client or unscannable SQL', () => {
      expect(code(src)).not.toMatch(/\b(dbWrite|dbRead|prisma|sql\s*\.\s*raw)\b/);
    });

    it('names every table and dynamic import by a literal', () => {
      expect(nonLiteralIn(src)).toEqual([]);
    });

    it('imports only scanned modules, listed for it, and reviewed leaves', () => {
      const unknown = [...importsIn(src)].filter(
        (s) => !LEAVES.includes(s) && !allowed.imports.includes(s)
      );
      expect(unknown).toEqual([]);
      for (const s of allowed.imports) expect(SCANNED[SCANNED_SPECIFIERS[s]]).toBeDefined();
    });
  });

  // The scanner itself: each form a moderation write could take is caught, and plain code is not.
  describe('scanner', () => {
    it.each([
      ['a bare table', 'sql`UPDATE "Report" SET status = 1`', 'Report'],
      [
        'a schema-qualified table',
        'sql`INSERT INTO public."ModActivity" VALUES (1)`',
        'ModActivity',
      ],
      ['a quoted schema', 'sql`DELETE FROM "public"."Report"`', 'Report'],
      ['sql.table', 'sql`UPDATE ${sql.table("Report")} SET x = 1`', 'Report'],
      ['sql.id', "sql`INSERT INTO ${sql.id('public', 'ModActivity')} VALUES (1)`", 'ModActivity'],
      ['sql.ref', 'sql`SELECT ${sql.ref("Report.status")}`', 'Report'],
      ['a lowercase one-word table', 'sql`update report set status = 1`', 'report'],
      ['update only', 'sql`UPDATE ONLY "Report" SET x = 1`', 'Report'],
      ['a Kysely builder', "db.updateTable('Report').set({ x: 1 })", 'Report'],
      ['an aliased Kysely builder', "db.deleteFrom('ModActivity as m')", 'ModActivity'],
    ])('catches %s', (_name, src, table) => {
      expect(tablesIn(src)).toContain(table);
    });

    it.each([
      ['a @civitai/* package', "import { x } from '@civitai/db-queries/moderation';"],
      ['a relative import', "import { x } from './report.service';"],
      ['a parent-relative import', "import { x } from '../moderation/mod-activity';"],
      ['a dynamic import', "const m = await import('~/server/services/report.service');"],
      ['a side-effect import', "import '~/server/services/report.service';"],
      ['a require', "const m = require('@civitai/db-queries/moderation');"],
    ])('flags %s as an import to review', (_name, src) => {
      const found = [...importsIn(src)];
      expect(found).toHaveLength(1);
      expect(LEAVES).not.toContain(found[0]);
    });

    it.each([
      ['a variable sql.table', 'sql`UPDATE ${sql.table(name)} SET x = 1`'],
      ['a variable in sql.id', "sql`INSERT INTO ${sql.id('public', t)} VALUES (1)`"],
      ['a variable Kysely builder', 'db.updateTable(table).set({ x: 1 })'],
      ['a template import()', 'await import(`~/server/services/${n}`)'],
      ['a variable import()', 'await import(path)'],
    ])('flags %s as unscannable', (_name, src) => {
      expect(nonLiteralIn(src)).toHaveLength(1);
    });

    it('passes literal tables and imports (control)', () => {
      const src = [
        "db.selectFrom('runner_run_attempts')",
        "sql`SELECT ${sql.ref('a.status')}`",
        "await import(\n  '~/server/services/blocks/runner-ledger.service'\n)",
      ].join('\n');
      expect(nonLiteralIn(src)).toEqual([]);
    });

    it('finds nothing in plain code (control)', () => {
      const src = [
        "import { z } from 'zod';",
        '// Reports go from the index into the run, then join the queue in prose.',
        "const read = { from: 'index', into: 'run' };",
      ].join('\n');
      expect([...tablesIn(src)]).toEqual([]);
      expect([...importsIn(src)].filter((s) => !LEAVES.includes(s))).toEqual([]);
    });
  });
});
