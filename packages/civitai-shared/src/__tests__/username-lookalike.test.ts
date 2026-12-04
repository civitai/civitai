import { describe, expect, it } from 'vitest';
import { resemblesReservedUsername } from '../username-lookalike';
import {
  NOT_RESERVED_LOOKALIKES,
  RESERVED_FIXTURE_NAME,
  RESERVED_LOOKALIKES,
} from '../username-lookalike.fixtures';

describe('resemblesReservedUsername', () => {
  it.each(RESERVED_LOOKALIKES)('matches %j', (candidate) => {
    expect(resemblesReservedUsername(candidate, RESERVED_FIXTURE_NAME)).toBe(true);
  });

  it.each(NOT_RESERVED_LOOKALIKES)('does not match %j', (candidate) => {
    expect(resemblesReservedUsername(candidate, RESERVED_FIXTURE_NAME)).toBe(false);
  });

  it('matches nothing for an empty reserved name', () => {
    expect(resemblesReservedUsername('anything', '')).toBe(false);
  });
});
