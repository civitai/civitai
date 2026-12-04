import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { labelStoreHeldSql, labelStoreImageFlagsSql } from './image-gate';
import { migrationPath } from '../../test/pglite-kysely';

const VIEW = 'CREATE OR REPLACE VIEW label_store.training_examples';

/**
 * The newest migration that defines the view. Once that one is applied, a change to a leg goes in a new migration,
 * since a migration applied by hand is never re-run.
 */
const MIGRATION = readdirSync(
  new URL('../../../../../packages/civitai-db-schema/prisma/migrations', import.meta.url)
)
  .filter((dir) => !dir.endsWith('.toml'))
  .sort()
  .reverse()
  .map((dir) => migrationPath(dir))
  .find((file) => readFileSync(file, 'utf8').includes(VIEW))!;

const generated = (migration: string, name: string) => {
  const start = `-- generated: ${name}\n`;
  const end = '\n-- end generated';
  const from = migration.indexOf(start);
  expect(from, `no ${name} marker`).toBeGreaterThan(-1);
  return migration.slice(from + start.length, migration.indexOf(end, from));
};

describe('the label store and "KnightsImageGate" read one rule', () => {
  const migration = readFileSync(MIGRATION, 'utf8');

  it("the label store's migration carries exactly the SQL labelStoreImageFlagsSql generates", () => {
    expect(generated(migration, 'labelStoreImageFlagsSql')).toBe(labelStoreImageFlagsSql());
  });

  it("the label store's migration carries exactly the SQL labelStoreHeldSql generates", () => {
    expect(generated(migration, 'labelStoreHeldSql')).toBe(labelStoreHeldSql());
  });
});
