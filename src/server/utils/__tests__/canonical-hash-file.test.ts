import { describe, expect, it } from 'vitest';
import { canonicalHashFileArgs } from '~/server/utils/canonical-hash-file';

describe('canonicalHashFileArgs', () => {
  it('only resolves to Published files of Published models', () => {
    expect(canonicalHashFileArgs('A5F58EB1C3').where).toEqual({
      hashes: { some: { hash: 'A5F58EB1C3' } },
      modelVersion: { model: { status: 'Published' }, status: 'Published' },
    });
  });

  it('ranks the oldest version first, lowest version id breaking ties', () => {
    expect(canonicalHashFileArgs('A5F58EB1C3').orderBy).toEqual([
      { modelVersion: { publishedAt: 'asc' } },
      { modelVersion: { id: 'asc' } },
    ]);
  });
});
