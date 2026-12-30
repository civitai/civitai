import { fail, redirect } from '@sveltejs/kit';
import {
  KnowledgeRepoError,
  knowledgeRepoConfig,
  type RepoConfig,
} from '$lib/server/civbot/knowledge-repo';

export const formText = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
};

export const formList = (form: FormData, name: string) =>
  form
    .getAll(name)
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean);

/** The sha the file had when the editor opened; null for a file that did not exist. */
export const openedShaOf = (form: FormData) => {
  const sha = formText(form, 'openedSha');
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

/** A repo failure as a refusal the page shows; anything else (a redirect included) is rethrown. */
export function repoFailure(cause: unknown) {
  if (cause instanceof KnowledgeRepoError) return fail(502, { error: cause.message });
  throw cause;
}

/** Back to the file after a commit, with `check` set so the page runs the live check for it. */
export const redirectToCheck = (basePath: string, id: string, commitSha: string) =>
  redirect(303, `${basePath}/${id}?check=${commitSha.slice(0, 12)}`);

/**
 * A load's read of the knowledge repo: `configured: false` without credentials, the repo's message on a
 * repo failure, and anything else (a 404 included) rethrown. `extra` goes on every outcome.
 */
export async function loadFromRepo<Extra extends object, Loaded extends object>(
  extra: Extra,
  read: (config: RepoConfig) => Promise<Loaded>
) {
  const config = knowledgeRepoConfig();
  if (!config) return { configured: false as const, ...extra };
  try {
    return { configured: true as const, ...extra, ...(await read(config)) };
  } catch (cause) {
    if (!(cause instanceof KnowledgeRepoError)) throw cause;
    return { configured: true as const, ...extra, error: cause.message };
  }
}
