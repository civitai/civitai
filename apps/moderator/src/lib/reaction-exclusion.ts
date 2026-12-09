/**
 * What lifting a reaction-abuse exclusion did, as the board and the user-lookup panel report it.
 * In `$lib`, not `$lib/server`, because the message is rendered client-side.
 */
export type ExclusionOutcome =
  /** Nobody the action covered was excluded, so nothing was sent. */
  | { state: 'none' }
  /** The exclusion state could not be read, so nothing was sent. */
  | { state: 'unknown' }
  | {
      state: 'done';
      cleared: number[];
      failed: { userId: number; error: string }[];
      warning?: string;
    };

const users = (n: number) => `${n} ${n === 1 ? 'user' : 'users'}`;

/** `null` when there is nothing to say. A failure never reads as success, even when some cleared. */
export function exclusionMessage(
  outcome: ExclusionOutcome | undefined
): { tone: 'ok' | 'warn'; text: string } | null {
  if (!outcome || outcome.state === 'none') return null;
  if (outcome.state === 'unknown')
    return {
      tone: 'warn',
      text: 'Could not check the reaction exclusion, so it was not lifted. It may still be active.',
    };
  const parts: string[] = [];
  if (outcome.cleared.length) parts.push(`Exclusion lifted for ${users(outcome.cleared.length)}.`);
  for (const f of outcome.failed)
    parts.push(`Exclusion still active for account ${f.userId}: ${f.error}`);
  if (outcome.warning) parts.push(outcome.warning);
  return { tone: outcome.failed.length || outcome.warning ? 'warn' : 'ok', text: parts.join(' ') };
}
