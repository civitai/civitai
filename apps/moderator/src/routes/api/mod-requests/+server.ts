import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { defineModRequestsEndpoint } from '$lib/server/api-endpoint';
import {
  agentId,
  createRequest,
  createRequestSchema,
  listAgentRequests,
  requestKey,
} from '$lib/server/mod-requests.service';

export const GET = defineModRequestsEndpoint({
  summary: "One agent's requests to moderators, newest first, with their answers.",
  input: z.object({
    agent: agentId.describe('The agent that asked.'),
    key: requestKey.optional().describe('One request.'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
  returns:
    '{ items: [{ key, title, answers_needed, created_at, due_at, expires_at, closed_at, close_reason, answers: [{ userId, username, option, note, at }] }] }',
  notes: [
    'A moderator who changes their answer has several rows; the last one counts.',
    'A request expires 30 days after it was asked.',
  ],
  handler: async (input) => ({ items: await listAgentRequests(input) }),
});

export const POST = defineModRequestsEndpoint({
  summary: 'Ask moderators something.',
  input: createRequestSchema,
  returns: '201 { key } when created, 200 { key } when the same request already exists',
  notes: [
    '409 when the key belongs to a different request. A request cannot be edited: withdraw it.',
  ],
  handler: async (input) => {
    const outcome = await createRequest(input);
    if (outcome === 'conflict')
      return json({ error: 'This key belongs to a different request.' }, { status: 409 });
    return json({ key: input.key }, { status: outcome === 'created' ? 201 : 200 });
  },
});
