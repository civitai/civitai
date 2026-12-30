import type { PageServerLoad } from './$types';
import { requireAccess } from '$lib/server/access';
import { KnowledgeRepoError, knowledgeRepoConfig } from '$lib/server/civbot/knowledge-repo';
import { listPersonas } from '$lib/server/civbot/knowledge.service';
import { getCivBotSettings } from '$lib/server/civbot/settings.service';

/** The personas the site offers today; the repo's own list when this deploy can read it. */
const DEFAULT_PERSONAS = ['civbot', 'civchan'];

async function personaIds(): Promise<string[]> {
  const config = knowledgeRepoConfig();
  if (!config) return DEFAULT_PERSONAS;
  try {
    const ids = (await listPersonas(config)).filter((p) => p.persona).map((p) => p.id);
    return ids.length ? ids : DEFAULT_PERSONAS;
  } catch (error) {
    if (!(error instanceof KnowledgeRepoError)) throw error;
    return DEFAULT_PERSONAS;
  }
}

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAccess(locals.user, url.pathname);
  const [personas, settings] = await Promise.all([personaIds(), getCivBotSettings()]);
  return { personas, capabilities: settings.capabilities };
};
