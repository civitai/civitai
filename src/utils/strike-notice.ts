import { showSuccessNotification, showWarningNotification } from '~/utils/notifications';

/**
 * `strike.create` resolves null only when `createStrike` skips a rate-limited strike, so null
 * means nothing was written. Returns whether a strike exists.
 */
export function showCreateStrikeResult(strike: { id: number } | null): boolean {
  if (strike) {
    showSuccessNotification({ message: 'Strike has been issued' });
    return true;
  }
  showWarningNotification({
    title: 'No strike recorded',
    message:
      'This user is rate limited for strikes, so nothing was written. Manual Mod Action and Scam strikes are not rate limited.',
  });
  return false;
}
