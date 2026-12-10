import { describe, expect, it } from 'vitest';
import { voteKeyAction, type VoteKeyState } from '../vote-keys';

const idle: VoteKeyState = { picking: false, confirmingSkip: false, reasons: 9 };

describe('voteKeyAction', () => {
  it('S opens the skip confirm and never skips by itself', () => {
    expect(voteKeyAction('s', idle)).toEqual({ kind: 'confirm-skip' });
    expect(voteKeyAction('S', idle)).toEqual({ kind: 'confirm-skip' });
  });

  it('while the skip confirm is open, no shortcut votes and Esc cancels it', () => {
    const confirming = { ...idle, confirmingSkip: true };
    for (const key of ['b', 'n', 's', '1'])
      expect(voteKeyAction(key, confirming)).toEqual({ kind: 'none' });
    expect(voteKeyAction('Escape', confirming)).toEqual({ kind: 'cancel' });
  });

  it('keeps the vote shortcuts: B picks, N clears, a digit picks a reason while picking', () => {
    expect(voteKeyAction('b', idle)).toEqual({ kind: 'pick' });
    expect(voteKeyAction('n', idle)).toEqual({ kind: 'clear' });
    const picking = { ...idle, picking: true };
    expect(voteKeyAction('3', picking)).toEqual({ kind: 'reason', index: 2 });
    expect(voteKeyAction('0', picking)).toEqual({ kind: 'none' });
    expect(voteKeyAction('s', picking)).toEqual({ kind: 'none' });
    expect(voteKeyAction('Escape', picking)).toEqual({ kind: 'cancel' });
  });
});
