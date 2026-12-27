import * as z from 'zod';
import { casePublicRef } from '@civitai/moderation';
import { actOnCaseAs } from '~/server/services/takedown-requests.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cases.reopen', {
  method: 'POST',
  summary: "Clear the decision on one takedown case, as the moderator app's /cases page does.",
  returns: '{ ref, action: "reopen", partyNotified, partyEnded }',
  notes: [
    'Requires the moderator app page grant for /cases and the cases.act grant.',
    'The undecided event, with your reason, is attributed to you.',
    '409 when the case is not decided, or a step made its Decision (undo the step on the case page); 404 for an unknown case.',
    'The reason goes in the POST body; one in the query string is refused.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  // Free text that may name a party: kept out of the audit row and, body only, out of access logs.
  auditExclude: ['reason'],
  input: z.object({
    ref: casePublicRef.describe('The case reference, e.g. TD-26-K0W91N.'),
    reason: z.string().trim().min(1, 'Give a reason.').max(300),
  }),
  async handler({ ref, reason }, { actor, req }) {
    if (req.query.reason !== undefined) throwBadRequestError('Send the reason in the POST body.');
    const result = await actOnCaseAs(actor, { action: 'reopen', ref, reason });
    return { ...result, affected: { ref } };
  },
});
