import * as z from 'zod';
import { casePublicRef } from '@civitai/moderation';
import { readCaseAs } from '~/server/services/takedown-requests.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('cases.case', {
  method: 'GET',
  summary: "One takedown case, as the moderator app's /cases/<ref> page shows it to you.",
  returns:
    '{ ref, process, title, state, receivedAt, dueAt, decision, decisionAt, pii, submitter, statements, details, targets, notices, timeline, seen, ... }',
  notes: [
    'Requires the moderator app page grant for /cases.',
    'Contact, form details, notice text and event data are included only with the cases.pii grant (`pii: true`); each such read is recorded on the case.',
    'Timeline and notices are newest first, at most 500 each (`timelineTruncated`, `noticesTruncated`).',
  ],
  rateLimit: { max: 60, windowSeconds: 60 },
  input: z.object({ ref: casePublicRef.describe('The case reference, e.g. TD-26-K0W91N.') }),
  async handler({ ref }, { actor, res }) {
    res.setHeader('Cache-Control', 'no-store');
    const detail = await readCaseAs(actor, ref);
    return { ...detail, affected: { ref, pii: detail.pii } };
  },
});
