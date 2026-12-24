import { NotificationCategory } from '~/server/common/enums';
import { createNotificationProcessor } from '~/server/notifications/base.notifications';
import { pluralize } from '~/shared/utils/pluralize';

/**
 * The outcome of a user's dispute of a blocked generation, sent from Mods Studio when a moderator rules
 * on it. `details` is written there; every field is optional here, so an older or partial payload still
 * reads as a sentence.
 *
 * - `reasonLabel`: the moderator's reason, from `RESOLUTION_REASONS.generationDispute` (shown as is).
 * - `message`: the moderator's own words to the user, when given.
 * - `released`: outputs the new rating shows; `staysHidden`: levels of outputs that stay hidden under
 *   the request's Buzz type (green-paid outputs rated R or above).
 * - `refunded`: per Buzz account, what the overturn gave back; `refundNote`: why nothing, when nothing.
 */
type Details = {
  reasonLabel?: string;
  message?: string;
  released?: number;
  staysHidden?: string[];
  refunded?: Record<string, number>;
  refundNote?: string;
};

const sentence = (text?: string) => (text ? text.replace(/\.?\s*$/, '.') : '');
const reasonPart = (d: Details) =>
  [d.reasonLabel ? sentence(`Reason: ${d.reasonLabel}`) : '', sentence(d.message)]
    .filter(Boolean)
    .join(' ');

export function generationDisputeOverturnedMessage(d: Details): string {
  const parts = ['Your dispute was overturned.'];
  if (d.released)
    parts.push(
      `${pluralize(d.released, 'output')} ${
        d.released === 1 ? 'was' : 'were'
      } re-rated and released.`
    );
  const hidden = d.staysHidden?.length ?? 0;
  if (hidden)
    parts.push(
      `${pluralize(hidden, 'output')} rated ${d.staysHidden?.join(', ')} ${
        hidden === 1 ? 'stays' : 'stay'
      } hidden, above what the Buzz it was paid with allows on this site.`
    );
  const refunds = Object.entries(d.refunded ?? {}).filter(([, amount]) => amount > 0);
  if (refunds.length)
    parts.push(
      `${refunds.map(([account, amount]) => `${amount} ${account}`).join(', ')} Buzz was refunded.`
    );
  else
    parts.push(
      d.refundNote ? sentence(`No Buzz was refunded: ${d.refundNote}`) : 'No Buzz was refunded.'
    );
  const reason = reasonPart(d);
  if (reason) parts.push(reason);
  return parts.join(' ');
}

export function generationDisputeUpheldMessage(d: Details): string {
  const reason = reasonPart(d);
  return reason
    ? `Your dispute was reviewed and the block stands. ${reason}`
    : 'Your dispute was reviewed and the block stands.';
}

export const generationDisputeNotifications = createNotificationProcessor({
  'generation-dispute-overturned': {
    displayName: 'Generation dispute overturned',
    category: NotificationCategory.System,
    toggleable: false,
    prepareMessage: ({ details }) => ({
      message: generationDisputeOverturnedMessage((details ?? {}) as Details),
      url: '/generate',
    }),
  },
  'generation-dispute-upheld': {
    displayName: 'Generation dispute upheld',
    category: NotificationCategory.System,
    toggleable: false,
    prepareMessage: ({ details }) => ({
      message: generationDisputeUpheldMessage((details ?? {}) as Details),
      url: '/generate',
    }),
  },
  'generation-dispute-expired': {
    displayName: 'Generation dispute expired',
    category: NotificationCategory.System,
    toggleable: false,
    prepareMessage: () => ({
      message:
        'Your dispute could not be reviewed: the request expired from the generator before a moderator could rule on it.',
      url: '/generate',
    }),
  },
});
