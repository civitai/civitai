import { describe, expect, it } from 'vitest';
import { reopenConfirmText } from '../reopen-confirm';

const c = { publicRef: 'TD-26-ABC123', decidedAt: '2026-11-20T10:00:00Z' };

describe('reopenConfirmText', () => {
  it('says the party has seen the decision even when no notice was sent', () => {
    const text = reopenConfirmText({ ...c, partyNotified: false });
    expect(text).toContain("The party's case page has shown this decision since");
    expect(text).not.toContain('notice');
  });

  it('adds the notice only when one was sent', () => {
    expect(reopenConfirmText({ ...c, partyNotified: true })).toContain(', and a notice was sent.');
  });
});
