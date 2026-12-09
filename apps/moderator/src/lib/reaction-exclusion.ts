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
      /** Refused: the exclusion is still active. */
      failed: { userId: number; error: string }[];
      /** The request may have been applied (lost response): the state is unknown until a reload. */
      uncertain: number[];
      /** Not lifted because whether they are excluded could not be checked. */
      unchecked: number[];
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
  for (const id of outcome.uncertain)
    parts.push(
      `Outcome unknown for account ${id}: the change may have gone through. Reload to check.`
    );
  for (const id of outcome.unchecked)
    parts.push(`Could not check whether account ${id} is excluded, so it was not lifted.`);
  if (outcome.warning) parts.push(outcome.warning);
  const clean =
    !outcome.failed.length &&
    !outcome.uncertain.length &&
    !outcome.unchecked.length &&
    !outcome.warning;
  return { tone: clean ? 'ok' : 'warn', text: parts.join(' ') };
}
