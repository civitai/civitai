import { describe, expect, it } from 'vitest';
import { hashMatchOf } from '~/components/Model/hash-match';

const page = {
  hashMatch: { modelId: 30, modelVersionId: 3000 },
  items: [{ name: 'Kuro' }],
};

describe('hashMatchOf', () => {
  it("names the hit's model and version, with the model's name for its URL", () => {
    expect(hashMatchOf(page, false)).toEqual({
      modelId: 30,
      modelVersionId: 3000,
      modelName: 'Kuro',
    });
  });

  // keepPreviousData shows the last search's page while the next loads; it must not navigate.
  it("never answers from a previous search's page", () => {
    expect(hashMatchOf(page, true)).toBeUndefined();
  });

  it('is nothing for a page without a hash hit', () => {
    expect(hashMatchOf({ items: [{ name: 'Kuro' }] }, false)).toBeUndefined();
    expect(hashMatchOf(undefined, false)).toBeUndefined();
  });
});
