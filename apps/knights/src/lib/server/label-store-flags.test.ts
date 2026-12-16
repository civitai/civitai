import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { labelStoreHeldSql, labelStoreImageFlagsSql, labelStoreV3HeldSql } from './image-gate';
import { migrationPath } from '../../test/pglite-kysely';

const VIEW = 'CREATE OR REPLACE VIEW label_store.training_examples';

/**
 * The newest migration that defines the view. Once that one is applied, a change to a leg goes in a new migration,
 * since a migration applied by hand is never re-run.
 */
const newestDefining = (definition: string) =>
  readdirSync(
    new URL('../../../../../packages/civitai-db-schema/prisma/migrations', import.meta.url)
  )
    .filter((dir) => !dir.endsWith('.toml'))
    .sort()
    .reverse()
    .map((dir) => migrationPath(dir))
    .find((file) => readFileSync(file, 'utf8').includes(definition))!;
const MIGRATION = newestDefining(VIEW);
/** The V3 shadow allow-list reads the same two rules through its own view, probing per image. */
const V3_MIGRATION = newestDefining('CREATE OR REPLACE VIEW label_store.v3_image_held');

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

describe('the V3 allow-list reads the same rule', () => {
  const migration = readFileSync(V3_MIGRATION, 'utf8');

  it.each([
    ['labelStoreImageFlagsSql', labelStoreImageFlagsSql],
    ['labelStoreV3HeldSql', labelStoreV3HeldSql],
  ])('label_store.v3_image_held carries exactly the SQL %s generates', (name, generate) => {
    expect(generated(migration, name)).toBe(generate());
  });
});
