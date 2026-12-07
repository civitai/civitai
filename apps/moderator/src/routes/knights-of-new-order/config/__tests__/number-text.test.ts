import { describe, expect, it } from 'vitest';
import { cleanInt } from '../number-text';

describe('cleanInt', () => {
  it('trims and drops thousands separators', () => {
    expect(cleanInt(' 12,345 ')).toBe('12345');
    expect(cleanInt('')).toBe('');
  });

  it('leaves anything else for the caller to refuse', () => {
    expect(cleanInt('1.5')).toBe('1.5');
    expect(cleanInt('-3')).toBe('-3');
  });
});
