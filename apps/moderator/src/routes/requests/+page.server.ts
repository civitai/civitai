import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireAccess } from '$lib/server/access';
import { answerRequest, isMissingTable, listRequestsFor } from '$lib/server/mod-requests.service';
import { parseForm } from '$lib/server/query';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.user) error(401, 'Not signed in.');
  requireAccess(locals.user, '/requests');
  try {
    return { available: true, ...(await listRequestsFor(locals.user.id)) };
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return { available: false, open: [], answered: [] };
  }
};

const answerSchema = z.object({
  requestId: z.string().regex(/^\d{1,18}$/),
  option: z.string({ error: 'Pick one of the answers.' }).max(32),
  note: z.string().trim().max(2000, 'Please keep the note under 2,000 characters.').default(''),
});

export const actions: Actions = {
  answer: async ({ request, locals }) => {
    if (!locals.user) error(401, 'Not signed in.');
    requireAccess(locals.user, '/requests');
    const form = await request.formData();
    const requestId = String(form.get('requestId') ?? '');
    const input = parseForm(answerSchema, form);
    if (typeof input === 'string') return fail(400, { requestId, error: input });
    try {
      const { id, username } = locals.user;
      const result = await answerRequest({
        ...input,
        user: { id, username: username ?? `user ${id}` },
      });
      return result.ok
        ? { requestId, error: null }
        : fail(result.status, { requestId, error: result.error });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      return fail(503, { requestId, error: 'Requests are not set up here yet.' });
    }
  },
};
