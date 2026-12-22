import * as z from 'zod';
import { refundPurchaseForModerator } from '~/server/services/creator-shop-withdrawn-refund.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cosmetic.refundPurchase', {
  summary:
    "Refund one single-cosmetic shop purchase: Buzz back, the creator's payout optionally reversed.",
  returns: '{ status, refunded, clawedBack, payoutFailures }',
  notes: [
    "Returns the buyer's Buzz, takes the cosmetic back and marks the purchase refunded. With `clawback` the creator's payout is reversed; without it Civitai pays.",
    'Packs, mystery boxes, taken-down items and the creator’s own purchase are refused; a box has `cosmetic/refund-box-purchase`.',
    'Running it again finishes a refund that began and did not complete.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: z.object({
    userId: z.coerce.number().int().positive().describe('The buyer.'),
    buzzTransactionId: z.string().min(1).describe('The purchase.'),
    clawback: z.boolean().describe("Reverse the creator's payout, so the creator pays."),
  }),
  async handler({ userId, buzzTransactionId, clawback }, ctx) {
    const outcome = await refundPurchaseForModerator({
      userId,
      buzzTransactionId,
      clawback,
      moderatorId: ctx.actor.id,
    });
    if (outcome.error !== undefined) throw throwBadRequestError(outcome.error);
    return { status: 'refunded', ...outcome, affected: { userIds: [userId] } };
  },
});
