import * as z from 'zod';
import { casePublicRef } from '@civitai/moderation';
import { actOnCaseAs } from '~/server/services/takedown-requests.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cases.reopen', {
  method: 'POST',
  summary: "Clear the decision on one takedown case, as the moderator app's /cases page does.",
  returns: '{ ref, action: "reopen", partyNotified, partyEnded }',
  notes: [
    'Requires the moderator app page grant for /cases and the cases.act grant.',
    'The undecided event, with your reason, is attributed to you.',
    '409 when the case is not decided; 404 for an unknown case.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: z.object({
    ref: casePublicRef.describe('The case reference, e.g. TD-26-K0W91N.'),
    reason: z.string().trim().min(1, 'Give a reason.').max(300),
  }),
  async handler({ ref, reason }, { actor }) {
    const result = await actOnCaseAs(actor, { action: 'reopen', ref, reason });
    return { ...result, affected: { ref } };
  },
});
