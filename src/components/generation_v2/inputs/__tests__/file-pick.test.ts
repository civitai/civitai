import { describe, expect, it } from 'vitest';
import { isFilePickOffered, withFilePick } from '~/components/generation_v2/inputs/file-pick';

const choice = (id: number, isDefault = false) => ({ id, name: `f${id}`, sizeKB: 1, isDefault });

describe('isFilePickOffered', () => {
  it('keeps a pick the version still offers, and no pick at all', () => {
    expect(isFilePickOffered(2, [choice(1, true), choice(2)])).toBe(true);
    expect(isFilePickOffered(undefined, undefined)).toBe(true);
  });

  it('drops a pick the version no longer offers, including when it offers none', () => {
    expect(isFilePickOffered(3, [choice(1, true), choice(2)])).toBe(false);
    expect(isFilePickOffered(3, undefined)).toBe(false);
  });
});

describe('withFilePick', () => {
  it('keeps the pick when the form value is replaced by hydrated data', () => {
    expect(withFilePick({ id: 7, name: 'v' }, { fileId: 70 })).toEqual({
      id: 7,
      name: 'v',
      fileId: 70,
    });
  });
});
