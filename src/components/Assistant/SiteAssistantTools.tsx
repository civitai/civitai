import { useMemo } from 'react';
import { useRouter } from 'next/router';
import type { SiteTool } from '~/components/Assistant/webmcp';
import { useSiteTool } from '~/components/Assistant/webmcp';
import type { PostableGeneratedMedia } from '~/components/ImageGeneration/utils/postGeneratedMedia';
import { postGeneratedMedia } from '~/components/ImageGeneration/utils/postGeneratedMedia';
import { toPostableMedia } from '~/components/ImageGeneration/utils/toPostableMedia';
import { useAppContext } from '~/providers/AppProvider';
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
  const { domain } = useAppContext();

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
            "Takes the user to another page of this site, such as '/models', '/user/account' or '/pricing'. Say where you are taking them.",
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
