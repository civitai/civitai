import * as z from 'zod';
import { caseDecision, casePublicRef } from '@civitai/moderation';
import { actOnCaseAs } from '~/server/services/takedown-requests.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cases.decide', {
  method: 'POST',
  summary:
    "Record your decision on one takedown case, as the moderator app's /cases/<ref> page does.",
  returns: '{ ref, action: "decide", decision }',
  notes: [
    'Requires the moderator app page grant for /cases and the cases.act grant.',
    'The decided event is attributed to you.',
    '409 when the case is already decided, has an open restore window or changed since `seen`, or the Decision does not fit its items; 404 for an unknown case.',
    'The reason goes in the POST body; one in the query string is refused.',
    'On a case filed through a form, Partly removed, and Removed on an intimate-image case, can only be decided on the page.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  // Free text that may name a party: kept out of the audit row and, body only, out of access logs.
  auditExclude: ['reason'],
  input: z.object({
    ref: casePublicRef.describe('The case reference, e.g. TD-26-K0W91N.'),
    decision: caseDecision,
    reason: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe('Why. Needed for a case filed through a form.'),
    seen: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("The case read's `seen`. Needed for a case filed through a form."),
  }),
  async handler({ ref, decision, reason, seen }, { actor, req }) {
    if (req.query.reason !== undefined) throwBadRequestError('Send the reason in the POST body.');
    const result = await actOnCaseAs(actor, { action: 'decide', ref, decision, reason, seen });
    return { ...result, affected: { ref, decision } };
  },
});
