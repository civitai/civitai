/**
 * `strike.create` resolves null only when `createStrike` skips a rate-limited strike, so null
 * means nothing was written.
 */
export function getCreateStrikeNotice(strike: { id: number } | null) {
  if (strike) return { issued: true, title: undefined, message: 'Strike has been issued' };
  return {
    issued: false,
    title: 'No strike recorded',
    message:
      'This user is rate limited for strikes, so nothing was written. Manual Mod Action and Scam strikes are not rate limited.',
  };
}
