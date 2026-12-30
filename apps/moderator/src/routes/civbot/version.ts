import { error } from '@sveltejs/kit';
import { KnowledgeRepoError, knowledgeRepoConfig } from '$lib/server/civbot/knowledge-repo';
import { knowledgeFileAt } from '$lib/server/civbot/knowledge.service';

/** `{ text }` of the file at `ref`, null when it did not exist there. */
export async function versionResponse(path: string, ref: string): Promise<{ text: string | null }> {
  const config = knowledgeRepoConfig();
  if (!config) error(503, 'The knowledge repo is not configured on this deployment.');
  try {
    const file = await knowledgeFileAt(config, path, ref);
    return { text: file?.text ?? null };
  } catch (cause) {
    if (cause instanceof KnowledgeRepoError) error(502, cause.message);
    throw cause;
  }
}
