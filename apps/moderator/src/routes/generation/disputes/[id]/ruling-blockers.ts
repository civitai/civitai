import { resolutionReasonError } from '@civitai/shared/resolution-reasons';

/**
 * Why a ruling's button is still disabled, as the text shown under it (a disabled button cannot show a
 * title); null once it can be sent. The reason and its note pass the same check the server runs, so
 * "Other" without a note is caught here. A moderator without the permission is told that elsewhere.
 */
export function overturnBlocker(o: {
  permitted: boolean;
  allPicked: boolean;
  reason: string;
  note: string;
}): string | null {
  if (!o.permitted) return null;
  if (!o.allPicked && !o.reason)
    return 'Pick a rating for every output and choose a reason to overturn.';
  if (!o.allPicked) return 'Pick a rating for every output to overturn.';
  if (!o.reason) return 'Choose a reason to overturn.';
  return resolutionReasonError('generationDispute', 'Overturned', o.reason, o.note);
}

export const upholdBlocker = (o: { permitted: boolean; reason: string; note: string }) =>
  !o.permitted
    ? null
    : !o.reason
    ? 'Choose a reason to uphold.'
    : resolutionReasonError('generationDispute', 'Upheld', o.reason, o.note);

export const revokeBlocker = (o: { permitted: boolean; reason: string }) =>
  o.permitted && !o.reason.trim() ? 'Write a reason to revoke.' : null;

/** Why the chosen refund cannot be sent yet: a set amount must be a whole number up to what is left;
 *  no refund needs its reason. */
export function refundChoiceBlocker(o: {
  choice: 'whole' | 'share' | 'custom' | 'none';
  amount: number | null;
  left: number;
  noRefundReason: string;
}): string | null {
  if (o.choice === 'custom' && !(o.amount && Number.isInteger(o.amount) && o.amount > 0))
    return 'Enter a whole number of Buzz to refund.';
  if (o.choice === 'custom' && o.amount! > o.left)
    return `Only ${o.left.toLocaleString('en-US')} Buzz is left to refund.`;
  if (o.choice === 'none' && !o.noRefundReason.trim())
    return 'Say why this overturn refunds nothing.';
  return null;
}
