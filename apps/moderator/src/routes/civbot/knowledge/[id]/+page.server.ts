import { randomBytes } from 'node:crypto';
import { error, fail, redirect } from '@sveltejs/kit';
import {
  knowledgePath,
  newKnowledgeId,
  validateKnowledgeDocument,
  writeKnowledgeDocument,
  type KnowledgeDocument,
} from '@civitai/shared/civbot';
import type { Actions, PageServerLoad } from './$types';
import { requireAccess, requiresGrant } from '$lib/server/access';
import { getFile, NOT_CONFIGURED, knowledgeRepoConfig } from '$lib/server/civbot/knowledge-repo';
import { documentProblem } from '$lib/server/civbot/knowledge-files';
import {
  commitKnowledgeFile,
  knowledgeFileAt,
  openKnowledgeFile,
} from '$lib/server/civbot/knowledge.service';
import {
  checkDocumentLive,
  liveCheckPassed,
  liveCheckSummary,
} from '$lib/server/civbot/live-check';
import {
  formList,
  formText,
  loadFromRepo,
  openedShaOf,
  redirectToCheck,
  repoFailure,
} from '../../form';

const NEW = 'new';

export const load: PageServerLoad = async ({ url, locals, params }) => {
  requireAccess(locals.user, url.pathname);
  return loadFromRepo({ id: params.id }, async (config) => {
    if (params.id === NEW) return { file: null, history: [], ...documentProblem('') };
    const path = knowledgePath('document', params.id);
    if (!path) error(404, 'That is not a knowledge document.');
    const { file, history } = await openKnowledgeFile(config, path);
    if (!file && !history.length) error(404, 'There is no such document.');
    return {
      file,
      history,
      ...(file ? documentProblem(file.text) : { document: null, invalid: null }),
    };
  });
};

function documentFromForm(form: FormData): KnowledgeDocument {
  const allSites = form.get('allSites') === 'on';
  return {
    title: formText(form, 'title').trim(),
    sites: allSites ? [] : formList(form, 'sites'),
    url: formText(form, 'url').trim() || undefined,
    source: formText(form, 'source') || undefined,
    fetched: formText(form, 'fetched') || undefined,
    tags: formText(form, 'tags')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
    body: formText(form, 'body'),
  };
}

const moderatorOf = (locals: App.Locals) => ({
  id: locals.user.id,
  username: locals.user.username ?? null,
});

export const actions: Actions = {
  save: requiresGrant('civbot.knowledge.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const form = await request.formData();
    const document = documentFromForm(form);
    const problem = validateKnowledgeDocument(document);
    if (problem) return fail(400, { error: problem });
    if (!document.sites.length && form.get('allSites') !== 'on')
      return fail(400, { error: 'Pick at least one site, or All sites.' });

    const creating = params.id === NEW;
    const id = creating
      ? newKnowledgeId(document.title, randomBytes(4).toString('hex'))
      : params.id;
    try {
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind: 'document',
        id,
        text: writeKnowledgeDocument(document),
        openedSha: creating ? null : openedShaOf(form),
        verb: creating ? 'create' : 'update',
      });
      if (!result.ok) return fail(409, { error: result.error });
      redirectToCheck('/civbot/knowledge', id, result.commitSha);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  delete: requiresGrant('civbot.knowledge.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const form = await request.formData();
    try {
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind: 'document',
        id: params.id,
        text: null,
        openedSha: openedShaOf(form),
        verb: 'delete',
      });
      if (!result.ok) return fail(409, { error: result.error });
      redirect(303, `/civbot/knowledge?deleted=${params.id}`);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  restore: requiresGrant('civbot.knowledge.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const path = knowledgePath('document', params.id);
    if (!path) return fail(400, { error: 'That is not a knowledge document.' });
    const form = await request.formData();
    try {
      const version = await knowledgeFileAt(config, path, formText(form, 'ref'));
      if (!version)
        return fail(400, { error: 'That version has no content: the file was deleted in it.' });
      const { invalid } = documentProblem(version.text);
      if (invalid) return fail(400, { error: `That version doesn't read (${invalid}).` });
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind: 'document',
        id: params.id,
        text: version.text,
        openedSha: openedShaOf(form),
        verb: 'restore',
      });
      if (!result.ok) return fail(409, { error: result.error });
      redirectToCheck('/civbot/knowledge', params.id, result.commitSha);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  /** Reads the file now and waits for the registry to serve it (or, once deleted, to drop it). */
  liveCheck: requiresGrant('civbot.knowledge.edit', async ({ locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const path = knowledgePath('document', params.id);
    if (!path) return fail(400, { error: 'That is not a knowledge document.' });
    try {
      const file = await getFile(config, path);
      const document = file ? documentProblem(file.text).document : null;
      if (file && !document)
        return {
          live: false,
          summary: "Not live: the file doesn't read, so the registry skips it.",
          sites: [],
        };
      const result = await checkDocumentLive(
        params.id,
        document
          ? {
              deleted: false,
              title: document.title,
              body: document.body,
              sites: document.sites,
              url: document.url,
            }
          : { deleted: true }
      );
      return {
        live: liveCheckPassed(result),
        summary: liveCheckSummary(result),
        sites: result.live ? result.sites : [],
      };
    } catch (cause) {
      return repoFailure(cause);
    }
  }),
};
