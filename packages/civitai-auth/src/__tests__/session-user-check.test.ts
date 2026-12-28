import { describe, it, expect } from 'vitest';
import { isSessionUserFor } from '../index';

describe('isSessionUserFor', () => {
  it('accepts the record for the id asked for', () => {
    expect(isSessionUserFor({ id: 5 }, 5)).toBe(true);
  });

  it('accepts the same id written as a numeric string', () => {
    expect(isSessionUserFor({ id: '5' }, 5)).toBe(true);
  });

  it.each([
    ['a different id', { id: 6 }],
    ['a different string id', { id: '6' }],
    ['no id', {}],
    ['a null id', { id: null }],
    ['an empty string id', { id: '' }],
    ['a non-numeric id', { id: 'five' }],
  ])('refuses a record with %s', (_, user) => {
    expect(isSessionUserFor(user, 5)).toBe(false);
  });

  it('refuses a missing record', () => {
    expect(isSessionUserFor(null, 5)).toBe(false);
    expect(isSessionUserFor(undefined, 5)).toBe(false);
  });

  it('refuses when the id asked for is not a number', () => {
    expect(isSessionUserFor({ id: 'x' }, NaN)).toBe(false);
  });
});
