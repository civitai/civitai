import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { BM, catalogue, getSurfaceKeyFor } from '@civitai/shared/basemodel2';

const SQL = readFileSync(
  path.join(
    process.cwd(),
    'packages/civitai-db-schema/prisma/migrations/20261228120000_generation_preset_surface/migration.sql'
  ),
  'utf8'
);

// The migration fills `GenerationPreset.surface` from `ecosystem`. Reads follow `ecosystem` while
// earlier releases can run, so a wrong row shows only once reads move to `surface`. Its key list
// must be the catalogue's split-family keys.
describe('the preset surface migration', () => {
  it('maps every legacy key that differs from its surface key to that surface', () => {
    const mapped = Object.fromEntries(
      [...SQL.matchAll(/WHEN '([^']+)' THEN '([^']+)'/g)].map(([, key, surface]) => [key, surface])
    );
    const expected = Object.fromEntries(
      Object.values(BM)
        .map((id) => catalogue.baseModel(id))
        .flatMap((b) => {
          const surface = getSurfaceKeyFor(b.key);
          return b.legacyEcosystemKey && surface && surface !== b.legacyEcosystemKey
            ? [[b.legacyEcosystemKey, surface]]
            : [];
        })
    );
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    expect(mapped).toEqual(expected);
  });
});
