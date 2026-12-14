import * as z from 'zod';
import { caseDecision, casePublicRef } from '@civitai/moderation';
import { actOnCaseAs } from '~/server/services/takedown-requests.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cases.decide', {
  method: 'POST',
  summary: "Record your decision on one takedown case, as the moderator app's /cases page does.",
  returns: '{ ref, action: "decide", decision }',
  notes: [
    'Requires the moderator app page grant for /cases and the cases.act grant.',
    'The decided event is attributed to you.',
    '409 when the case is already decided or a restore window is open; 404 for an unknown case.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: z.object({
    ref: casePublicRef.describe('The case reference, e.g. TD-26-K0W91N.'),
    decision: caseDecision,
  }),
  async handler({ ref, decision }, { actor }) {
    const result = await actOnCaseAs(actor, { action: 'decide', ref, decision });
    return { ...result, affected: { ref, decision } };
  },
});
