import { error, fail } from '@sveltejs/kit';
import {
  KNOWLEDGE_ID_PATTERN,
  KNOWLEDGE_SITES,
  knowledgePath,
  validateKnowledgePersona,
  normalizeNewlines,
  writeKnowledgePersona,
  type KnowledgeFileKind,
  type KnowledgePersona,
} from '@civitai/shared/civbot';
import type { Actions, PageServerLoad } from './$types';
import { requireAccess, requiresGrant } from '$lib/server/access';
import {
  CHANGED_SINCE_OPENED,
  getFile,
  NOT_CONFIGURED,
  knowledgeRepoConfig,
} from '$lib/server/civbot/knowledge-repo';
import { personaProblem } from '$lib/server/civbot/knowledge-files';
import {
  commitKnowledgeFile,
  knowledgeFileAt,
  openKnowledgeFile,
} from '$lib/server/civbot/knowledge.service';
import { checkPersonaLive } from '$lib/server/civbot/live-check';
import { formText, loadFromRepo, openedShaOf, redirectToCheck, repoFailure } from '../../form';

const NEW = 'new';
const isKnownHost = (host: string) => (KNOWLEDGE_SITES as readonly string[]).includes(host);

export const load: PageServerLoad = async ({ url, locals, params }) => {
  requireAccess(locals.user, url.pathname);
  return loadFromRepo({ id: params.id }, async (config) => {
    if (params.id === NEW)
      return { file: null, history: [], persona: null, invalid: null, sites: [] };
    const path = knowledgePath('persona', params.id);
    if (!path) error(404, 'That is not a persona.');
    const [main, ...sites] = await Promise.all([
      openKnowledgeFile(config, path),
      ...KNOWLEDGE_SITES.map((host) =>
        openKnowledgeFile(config, knowledgePath('personaSite', params.id, host)!)
      ),
    ]);
    if (!main.file && !main.history.length && sites.every((site) => !site.file))
      error(404, 'There is no such persona.');
    return {
      file: main.file,
      history: main.history,
      ...(main.file ? personaProblem(main.file.text) : { persona: null, invalid: null }),
      sites: KNOWLEDGE_SITES.map((host, index) => ({ host, ...sites[index]! })),
    };
  });
};

function personaFromForm(form: FormData): KnowledgePersona {
  return {
    name: formText(form, 'name').trim(),
    description: formText(form, 'description').trim() || undefined,
    examples: formText(form, 'examples')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    prompt: formText(form, 'prompt'),
  };
}

const moderatorOf = (locals: App.Locals) => ({
  id: locals.user.id,
  username: locals.user.username ?? null,
});

export const actions: Actions = {
  save: requiresGrant('civbot.personas.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const form = await request.formData();
    const creating = params.id === NEW;
    const id = creating ? formText(form, 'newId').trim() : params.id;
    if (!KNOWLEDGE_ID_PATTERN.test(id) || id === NEW)
      return fail(400, { error: 'The id is lowercase letters, digits and dashes, e.g. civchan.' });
    const persona = personaFromForm(form);
    const problem = validateKnowledgePersona(persona);
    if (problem) return fail(400, { error: problem });
    try {
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind: 'persona',
        id,
        text: writeKnowledgePersona(persona),
        openedSha: creating ? null : openedShaOf(form),
        verb: creating ? 'create' : 'update',
      });
      if (!result.ok)
        return fail(409, {
          error:
            creating && result.error === CHANGED_SINCE_OPENED
              ? `A persona with the id ${id} already exists.`
              : result.error,
        });
      redirectToCheck('/civbot/personas', id, result.commitSha);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  /** A site prompt: plain text with no front matter. Emptied, the file is deleted. */
  saveSite: requiresGrant('civbot.personas.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const form = await request.formData();
    const host = formText(form, 'host');
    if (!isKnownHost(host)) return fail(400, { error: 'Unknown site.' });
    const body = normalizeNewlines(formText(form, 'body')).trim();
    const openedSha = openedShaOf(form);
    if (!body && !openedSha) return fail(400, { error: 'Write the site prompt first.' });
    try {
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind: 'personaSite',
        id: params.id,
        host,
        text: body ? `${body}\n` : null,
        openedSha,
        verb: !body ? 'delete' : openedSha ? 'update' : 'create',
      });
      if (!result.ok) return fail(409, { error: result.error });
      redirectToCheck('/civbot/personas', params.id, result.commitSha);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  restore: requiresGrant('civbot.personas.edit', async ({ request, locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const form = await request.formData();
    const host = formText(form, 'host');
    const kind: KnowledgeFileKind = host ? 'personaSite' : 'persona';
    const path = knowledgePath(kind, params.id, host || undefined);
    if (!path) return fail(400, { error: 'That is not a persona file.' });
    try {
      const version = await knowledgeFileAt(config, path, formText(form, 'ref'));
      if (!version)
        return fail(400, { error: 'That version has no content: the file was deleted in it.' });
      if (kind === 'persona') {
        const { invalid } = personaProblem(version.text);
        if (invalid) return fail(400, { error: `That version doesn't read (${invalid}).` });
      }
      const result = await commitKnowledgeFile(config, {
        grants: locals.grants,
        moderator: moderatorOf(locals),
        kind,
        id: params.id,
        host: host || undefined,
        text: version.text,
        openedSha: openedShaOf(form),
        verb: 'restore',
      });
      if (!result.ok) return fail(409, { error: result.error });
      redirectToCheck('/civbot/personas', params.id, result.commitSha);
    } catch (cause) {
      return repoFailure(cause);
    }
  }),

  /** Reads the persona and its site prompts now and waits for the registry to serve them. */
  liveCheck: requiresGrant('civbot.personas.edit', async ({ locals, url, params }) => {
    requireAccess(locals.user, url.pathname);
    const config = knowledgeRepoConfig();
    if (!config) return fail(503, { error: NOT_CONFIGURED });
    const path = knowledgePath('persona', params.id);
    if (!path) return fail(400, { error: 'That is not a persona.' });
    try {
      const [main, ...sites] = await Promise.all([
        getFile(config, path),
        ...KNOWLEDGE_SITES.map((host) =>
          getFile(config, knowledgePath('personaSite', params.id, host)!)
        ),
      ]);
      const persona = main ? personaProblem(main.text).persona : null;
      if (!persona)
        return {
          live: false,
          summary:
            "Not live: the persona file is missing or doesn't read, so the registry skips it.",
          sites: [],
        };
      const live = await checkPersonaLive(params.id, {
        name: persona.name,
        prompt: persona.prompt,
        examples: persona.examples,
        sitePrompts: Object.fromEntries(
          KNOWLEDGE_SITES.map((host, index) => [host, sites[index]?.text.trim() ?? ''])
        ),
      });
      return {
        live,
        summary: live
          ? 'Live: the registry serves this persona and its site prompts as saved.'
          : "Not live: the registry skipped it or hasn't picked it up.",
        sites: [],
      };
    } catch (cause) {
      return repoFailure(cause);
    }
  }),
};
