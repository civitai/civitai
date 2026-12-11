import { describe, expect, it } from 'vitest';
import { civchanState } from '../TreeFarmCivchanSlice';

const a = (over: Partial<Parameters<typeof civchanState>[0] & object>) => ({
  on: false,
  eligible: true,
  member: false,
  ornaments: 12,
  hungByCivchanToday: 0,
  optedOut: [],
  ...over,
});

describe('civchanState (the copy Civchan says, plan v8 Slice)', () => {
  it('picks a line for each of the four states', () => {
    expect(civchanState(a({}))).toBe('offMany');
    expect(civchanState(a({ member: true, ornaments: 4 }))).toBe('offMember');
    expect(civchanState(a({ on: true }))).toBe('on');
    expect(civchanState(a({ on: true, eligible: false }))).toBe('ineligible');
  });

  it('says nothing to an ineligible player who never turned her on, or with her UI flag off', () => {
    expect(civchanState(a({ eligible: false }))).toBeNull();
    expect(civchanState(null)).toBeNull();
  });
});
