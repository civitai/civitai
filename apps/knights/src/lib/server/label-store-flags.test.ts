import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { labelStoreImageFlagsSql } from './image-gate';
import { migrationPath } from '../../test/pglite-kysely';

const MIGRATION = migrationPath('20271231180000_label_store_image_flags');
const KNIGHTS = new URL('../../../../../packages/civitai-db/src/knights.ts', import.meta.url);

describe('the label store and "KnightsImageGate" read one person-flag rule', () => {
  it("the label store's migration carries exactly the SQL labelStoreImageFlagsSql generates", () => {
    const migration = readFileSync(MIGRATION, 'utf8');
    const start = '-- generated: labelStoreImageFlagsSql\n';
    const end = '\n-- end generated';
    expect(migration.includes(start) && migration.includes(end)).toBe(true);
    expect(migration.slice(migration.indexOf(start) + start.length, migration.indexOf(end))).toBe(
      labelStoreImageFlagsSql()
    );
  });

  it('the gate takes its flag legs from imageNotPersonFlagged, not a copy', () => {
    const source = readFileSync(KNIGHTS, 'utf8');
    const start = source.indexOf('export const servableImageContent');
    const end = source.indexOf('\n  ]);\n', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain('...imageNotPersonFlagged(eb)');
    expect(body).not.toMatch(/'img\.(minor|acceptableMinor|poi)'/);
  });
});
