import type { PageServerLoad } from './$types';
import { requireAccess } from '$lib/server/access';
import { listPersonas } from '$lib/server/civbot/knowledge.service';
import { loadFromRepo } from '../form';

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAccess(locals.user, url.pathname);
  return loadFromRepo({}, async (config) => ({ personas: await listPersonas(config) }));
};
