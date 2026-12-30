import { useMemo } from 'react';
import { useRouter } from 'next/router';
import type { SiteTool } from '~/components/Assistant/webmcp';
import { renderGenerations } from '~/components/Assistant/generations-view';
import { isSitePage } from '~/components/Assistant/site-pages';
import { useSiteTool } from '~/components/Assistant/webmcp';
import type { PostableGeneratedMedia } from '~/components/ImageGeneration/utils/postGeneratedMedia';
import { postGeneratedMedia } from '~/components/ImageGeneration/utils/postGeneratedMedia';
import { toPostableMedia } from '~/components/ImageGeneration/utils/toPostableMedia';
import { useMaybeAppContext } from '~/providers/AppProvider';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { isOrchestratorUrl } from '~/server/common/constants';
import { generationGraphPanel } from '~/store/generation-graph.store';
import { trpc } from '~/utils/trpc';

const SEARCHES = ['models', 'images', 'articles', 'collections', 'bounties'] as const;

/** The tools every page offers an agent: where the user is, going somewhere, searching, the generator, posting. */
export function SiteAssistantTools() {
  const router = useRouter();
  const signedIn = !!useCurrentUser();
  const { mutateAsync: createPost } = trpc.post.create.useMutation();
  const queryUtils = trpc.useUtils();
  // Component tests mount no AppProvider; the tools that need the site refuse without it rather
  // than guess which outputs it may show.
  const domain = useMaybeAppContext()?.domain;

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'get_current_page',
        naturalLanguageProperties: {
          description:
            'Tells which page of the site the user is looking at: its path and its title.',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'object',
            properties: { path: { type: 'string' }, title: { type: 'string' } },
          },
          annotations: { readOnlyHint: true },
        },
        execute: () => ({ path: router.asPath, title: document.title }),
      }),
      [router]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'go_to_page',
        naturalLanguageProperties: {
          description:
            'Takes the user to another page of this site: one from the site map in your instructions, or a model, image or post page under them. Say where you are taking them.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: "A path on this site, starting with '/'." },
            },
            required: ['path'],
          },
          outputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
        execute: async ({ path }) => {
          if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//'))
            throw new Error("Only a path on this site, starting with '/'.");
          const pages = (window as { __BUILD_MANIFEST?: { sortedPages?: string[] } })
            .__BUILD_MANIFEST?.sortedPages;
          if (isSitePage(path, pages) === false)
            throw new Error(
              `${path} is not a page of this site. Use a page from the site map in your instructions.`
            );
          await router.push(path);
          return { path: router.asPath };
        },
      }),
      [router]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'search_site',
        naturalLanguageProperties: {
          description:
            "Opens the site's search with a query, so the user sees the results themselves.",
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              kind: {
                type: 'string',
                enum: [...SEARCHES],
                description: 'What to search; models unless given.',
              },
            },
            required: ['query'],
          },
          outputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
        execute: async ({ query, kind }) => {
          const index = SEARCHES.find((search) => search === kind) ?? 'models';
          await router.push({ pathname: `/search/${index}`, query: { query: String(query) } });
          return { path: router.asPath };
        },
      }),
      [router]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'open_generator',
        naturalLanguageProperties: {
          description:
            "Opens the site's image and video generator panel for the user to fill in themselves.",
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { opened: { type: 'boolean' } } },
        },
        execute: async () => {
          await generationGraphPanel.open();
          return { opened: true };
        },
      }),
      []
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'list_my_generations',
        naturalLanguageProperties: {
          description:
            "Lists the user's latest generations, newest first: each workflow's id, when it was made, its prompt, and its finished pictures and videos with their ids. The chat shows them to the user as pictures with Post buttons, so don't repeat them; ask which they want to post, and post the picked ones with start_post (workflowId and outputIds).",
          inputSchema: {
            type: 'object',
            properties: {
              limit: {
                type: 'number',
                minimum: 1,
                maximum: 20,
                description: 'How many generations; 8 when left out.',
              },
            },
          },
          outputSchema: { type: 'object', properties: { generations: { type: 'array' } } },
          annotations: { readOnlyHint: true },
        },
        execute: async ({ limit }) => {
          if (!signedIn) throw new Error('The user has to sign in to see their generations.');
          if (!domain) throw new Error('The page is still loading; try again in a moment.');
          const take = typeof limit === 'number' ? Math.min(Math.max(1, Math.round(limit)), 20) : 8;
          const page = await queryUtils.orchestrator.queryGeneratedImages.fetch({
            take,
            tags: [],
            excludeFailed: true,
            excludeAppWorkflows: true,
          });
          const generations = (page.items ?? []).flatMap((item) => {
            // As the generator shows them: blocked, hidden and unrated results stay out.
            const workflow = new WorkflowData(item, { domain, holdUnrated: true });
            const outputs = workflow.succeededOutput.map((output) => ({
              id: output.id,
              url: output.url,
              type: output.mediaType,
            }));
            if (!outputs.length) return [];
            const prompt = workflow.params?.prompt;
            return [
              {
                workflowId: workflow.id,
                createdAt: workflow.createdAt,
                prompt: typeof prompt === 'string' ? prompt.slice(0, 200) : undefined,
                outputs,
              },
            ];
          });
          return { generations };
        },
        render: renderGenerations,
      }),
      [signedIn, queryUtils, domain]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'start_post',
        naturalLanguageProperties: {
          description:
            "Opens the site's post editor with pictures or videos, when the user asks to post or share them: ones made in this chat (`files`), or the results of a generation they made before (`workflowId`, from the generator or a link they give you, optionally narrowed to some of its `outputIds`). The user publishes there, or asks you to with publish_post; never say it is posted.",
          inputSchema: {
            type: 'object',
            properties: {
              files: {
                type: 'array',
                minItems: 1,
                maxItems: 10,
                items: { type: 'string' },
                description:
                  'Ids of pictures or videos made in this chat, in the order they should appear.',
              },
              workflowId: {
                type: 'string',
                description: "A generation of the user's, by its workflow id.",
              },
              outputIds: {
                type: 'array',
                maxItems: 10,
                items: { type: 'string' },
                description: 'Only these results of that workflow; all of them when left out.',
              },
            },
          },
          outputSchema: {
            type: 'object',
            properties: { editing: { type: 'string' }, files: { type: 'number' } },
          },
        },
        // The chat hands a tool its files' ids as their URLs.
        execute: async ({ files, workflowId, outputIds }) => {
          if (!signedIn) throw new Error('The user has to sign in before they can post.');
          let media: PostableGeneratedMedia[];
          if (typeof workflowId === 'string' && workflowId.trim()) {
            if (!domain) throw new Error('The page is still loading; try again in a moment.');
            const found = await queryUtils.orchestrator.getGeneratedWorkflow.fetch({
              workflowId: workflowId.trim(),
            });
            if (!found) throw new Error('There is no generation of the user with that id.');
            const wanted = Array.isArray(outputIds)
              ? new Set(outputIds.filter((id): id is string => typeof id === 'string'))
              : null;
            // Only what the user can see of it: blocked, hidden and unrated results stay out.
            media = new WorkflowData(found, { domain, holdUnrated: true }).succeededOutput
              .filter((output) => !wanted || wanted.has(output.id))
              .slice(0, 10)
              .map(toPostableMedia);
            if (!media.length)
              throw new Error('That generation has no finished results the user can post.');
          } else {
            const urls = (Array.isArray(files) ? files : []).filter(
              (file): file is string => typeof file === 'string' && isOrchestratorUrl(file)
            );
            if (!urls.length) throw new Error('Only what was made in this chat can be posted.');
            media = urls.map((url) => ({ url }));
          }
          await postGeneratedMedia({ media, router, createPost: () => createPost({}) });
          return { editing: router.asPath, files: media.length };
        },
      }),
      [router, signedIn, createPost, queryUtils, domain]
    )
  );

  return null;
}
