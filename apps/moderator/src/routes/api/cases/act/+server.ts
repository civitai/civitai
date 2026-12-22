import { json } from '@sveltejs/kit';
import { caseActInput } from '@civitai/moderation';
import { defineCaseActEndpoint } from '$lib/server/api-endpoint';
import { serveCaseAct } from '$lib/server/cases/case-act';

export const POST = defineCaseActEndpoint({
  summary:
    'Decide or reopen one takedown case, for the moderator the caller names, as on the /cases page.',
  input: caseActInput,
  returns:
    '{ ref, action, decision } for decide; { ref, action, partyNotified, partyEnded } for reopen.',
  notes: [
    'Refused (401) unless the main app signed the request with MOD_ACTOR_SIGNING_KEY; 503 when that key is unusable.',
    'Refused (403) unless userId is an active moderator who may open /cases and holds cases.act.',
    'The decided/undecided event is attributed to that moderator.',
    'Refused (404) for an unknown case and (409) when already decided, not decided, or a restore window is open.',
    'Answers 503 while case data may not be written.',
  ],
  handler: async (input) => {
    const answer = await serveCaseAct(input);
    const headers = { 'cache-control': 'no-store' };
    if (answer.ok) return json(answer.result, { headers });
    return json({ message: answer.message, public: true }, { status: answer.status, headers });
  },
});
