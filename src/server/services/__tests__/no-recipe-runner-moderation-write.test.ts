import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The recipe runner loop is shadow only (pipe `mode: shadow`, platform-wire § 7): it writes
 * data.civitai.com and the runner's own ledger, never civitai.com's moderation state (a Report, the
 * mod queue, ModActivity, an enforcement action, a notification). Its database access is raw SQL on
 * the Kysely client, so every table its SQL names and every server module it imports is listed here.
 * Letting a recipe run act is a design change: make it there first, then update these lists.
 */
const FILE = 'src/server/services/blocks/recipe-runner-loop.service.ts';
const TABLES = ['runner_run_attempts'];
const SERVER_IMPORTS = [
  '~/server/db/kyselyDb',
  '~/server/flipt/client',
  '~/server/logging/client',
  '~/server/services/blocks/recipe-runs.client',
  '~/server/services/blocks/recipe-runs.read',
  '~/server/services/blocks/runner-ledger.service',
  '~/server/services/blocks/runner-mint.service',
  '~/server/services/orchestrator/client',
  '~/server/services/orchestrator/workflows',
  '~/server/utils/fetch-timeout',
  '~/server/utils/url-helpers',
];

const src = readFileSync(FILE, 'utf8');

describe('no-recipe-runner-moderation-write', () => {
  it('names only the runner ledger tables in its SQL', () => {
    const tables = [
      ...src.matchAll(/\b(?:from|update(?:\s+only)?|into|join|table)\s+"?([A-Za-z_]+)"?/gi),
    ]
      .map((m) => m[1])
      // Prose and imports: `from '…'` and words in comments are not identifiers after a keyword.
      .filter((t) => /_/.test(t) || /^[A-Z]/.test(t));
    expect(tables.length).toBeGreaterThan(0);
    expect(new Set(tables)).toEqual(new Set(TABLES));
  });

  it('writes through no query builder or ORM client', () => {
    expect(src).not.toMatch(
      /\b(dbWrite|dbRead|prisma|updateTable|insertInto|deleteFrom|sql\.raw)\b/
    );
  });

  it('imports only the server modules listed', () => {
    const imports = [...src.matchAll(/(?:from\s+|import\(\s*)['"](~\/server\/[^'"]+)['"]/g)].map(
      (m) => m[1]
    );
    expect(new Set(imports)).toEqual(new Set(SERVER_IMPORTS));
  });
});
