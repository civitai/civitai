import { json } from '@sveltejs/kit';
import { caseDetailInput } from '@civitai/moderation';
import { defineCaseDetailEndpoint } from '$lib/server/api-endpoint';
import { serveCaseDetail } from '$lib/server/cases/case-detail';

export const POST = defineCaseDetailEndpoint({
  summary: 'One takedown case, for the moderator the caller names, as the /cases page shows it.',
  input: caseDetailInput,
  returns:
    'The case; contact, details, notice text and event data only when that moderator holds cases.pii.',
  notes: [
    'Refused (401) unless the main app signed the request with MOD_ACTOR_SIGNING_KEY; 503 when that key is unusable.',
    'Refused (403) unless userId is an active moderator who may open /cases.',
    'Answers 503 while case data may not be read.',
  ],
  handler: async (input) => {
    const answer = await serveCaseDetail(input);
    const headers = { 'cache-control': 'no-store' };
    if (answer.ok) return json(answer.detail, { headers });
    return json({ message: answer.message, public: true }, { status: answer.status, headers });
  },
});
