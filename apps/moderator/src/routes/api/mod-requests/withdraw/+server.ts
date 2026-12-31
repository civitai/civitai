import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { defineModRequestsEndpoint } from '$lib/server/api-endpoint';
import { agentId, requestKey, withdrawRequest } from '$lib/server/mod-requests.service';

export const POST = defineModRequestsEndpoint({
  summary: 'Take back an open request. Answers already given are kept.',
  input: z.object({ key: requestKey, agent: agentId.describe('The agent that asked.') }),
  returns: '{ key }',
  handler: async (input) =>
    (await withdrawRequest(input))
      ? { key: input.key }
      : json({ error: 'This agent has no open request with that key.' }, { status: 404 }),
});
