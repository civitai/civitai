/** What a key press on the Scan Labels vote form does. */
export type VoteKeyAction =
  | { kind: 'none' }
  | { kind: 'cancel' }
  | { kind: 'pick' }
  | { kind: 'clear' }
  | { kind: 'confirm-skip' }
  | { kind: 'reason'; index: number };

export type VoteKeyState = { picking: boolean; confirmingSkip: boolean; reasons: number };

/**
 * A skip is never one key press: S opens the confirm step, and only its focused button (Enter)
 * submits. While that step is open no other shortcut acts, so a stray B or N cannot vote.
 */
export function voteKeyAction(
  key: string,
  { picking, confirmingSkip, reasons }: VoteKeyState
): VoteKeyAction {
  if (key === 'Escape') return picking || confirmingSkip ? { kind: 'cancel' } : { kind: 'none' };
  if (confirmingSkip) return { kind: 'none' };
  if (!picking) {
    const k = key.toLowerCase();
    if (k === 'b') return { kind: 'pick' };
    if (k === 'n') return { kind: 'clear' };
    if (k === 's') return { kind: 'confirm-skip' };
    return { kind: 'none' };
  }
  const index = Number(key) - 1;
  return Number.isInteger(index) && index >= 0 && index < reasons
    ? { kind: 'reason', index }
    : { kind: 'none' };
}
