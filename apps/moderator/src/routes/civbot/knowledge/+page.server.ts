import type { PageServerLoad } from './$types';
import { requireAccess } from '$lib/server/access';
import { listDocuments, recentlyDeletedDocuments } from '$lib/server/civbot/knowledge.service';
import { loadFromRepo } from '../form';

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAccess(locals.user, url.pathname);
  return loadFromRepo({}, async (config) => ({
    documents: await listDocuments(config),
    // Streamed: it reads up to 30 commits, and the list doesn't wait for it.
    deleted: recentlyDeletedDocuments(config),
  }));
};
