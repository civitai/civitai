import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import { userId } from '~/server/schema/moderator/user';
import { hasModeratorGrant } from '~/server/services/moderator-grants';
import { endBuzzMembership } from '~/server/services/subscriptions.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('user.buzz-membership-end', {
  summary: 'End an account’s Buzz-purchased membership now.',
  returns:
    '{ subscriptionId, productId, previousStatus, currentPeriodEnd, endedAt, freshdeskSynced, removedBadges? }',
  notes: [
    'Requires the moderator app permission `user.membership.code`.',
    'Only the membership bought with Buzz; a Stripe or redeemed-code membership is untouched. 404 when there is none to end.',
    'Sets the row to canceled with canceledAt and endedAt now, so the tier stops at once. Moves no Buzz: refund the purchase separately.',
    '`removeBadges: true` also takes off the monthly badges this period delivered and lists them in `removedBadges`. A badge the account had before the period, or also earned through a code or referral membership, stays.',
    'A ModActivity row is written against the account, and one per removed badge.',
  ],
  rateLimit: { max: 10, windowSeconds: 60 },
  input: z.object({
    userId,
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('Why, e.g. the support ticket. Recorded in the audit; the user does not see it.'),
    removeBadges: z
      .boolean()
      .optional()
      .describe('Also remove the badges of the current period. For a full refund.'),
  }),
  async handler(input, ctx) {
    if (!(await hasModeratorGrant(ctx.actor, 'user.membership.code')))
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'Ending a Buzz-purchased membership needs the "user.membership.code" moderator permission.',
      });

    const ended = await endBuzzMembership({
      userId: input.userId,
      moderatorId: ctx.actor.id,
      removeBadges: input.removeBadges,
    });
    return { ...ended, affected: { userIds: [input.userId] } };
  },
});
