import { describe, expect, it } from 'vitest';
import { civchanHangTotal, civchanState } from '../TreeFarmCivchanSlice';

const a = (over: Partial<Parameters<typeof civchanState>[0] & object>) => ({
  on: false,
  eligible: true,
  member: false,
  ornaments: 12,
  hungByCivchanToday: 0,
  optedOut: [],
  ...over,
});

describe('civchanState', () => {
  it('picks a line for each of the four states', () => {
    expect(civchanState(a({}))).toBe('offMany');
    expect(civchanState(a({ member: true, ornaments: 4 }))).toBe('offMember');
    expect(civchanState(a({ on: true }))).toBe('on');
    expect(civchanState(a({ on: true, eligible: false }))).toBe('ineligible');
  });

  it('says nothing to an ineligible player who never turned her on, or with no Civchan state', () => {
    expect(civchanState(a({ eligible: false }))).toBeNull();
    expect(civchanState(null)).toBeNull();
  });
});

describe('civchanHangTotal', () => {
  it('never says she hung more than your total when one was opted out after she hung it', () => {
    // 16 ornaments, all hung today, then 1 opted out: "16 of your 16", not "16 of your 15".
    const after = a({ on: true, ornaments: 16, optedOut: [7], hungByCivchanToday: 16 });
    expect(civchanHangTotal(after)).toBe(16);
  });

  it('leaves opted-out ornaments out of the total otherwise', () => {
    const some = a({ on: true, ornaments: 16, optedOut: [7], hungByCivchanToday: 3 });
    expect(civchanHangTotal(some)).toBe(15);
  });
});
