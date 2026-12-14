import { useMemo } from 'react';
import { useRouter } from 'next/router';
import type { SiteTool } from '~/components/Assistant/webmcp';
import { useSiteTool } from '~/components/Assistant/webmcp';
import { generationGraphPanel } from '~/store/generation-graph.store';

const SEARCHES = ['models', 'images', 'articles', 'collections', 'bounties'] as const;

/** The tools every page offers an agent: where the user is, going somewhere, searching, the generator. */
export function SiteAssistantTools() {
  const router = useRouter();

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'get_current_page',
        description: 'Tells which page of the site the user is looking at: its path and its title.',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ path: router.asPath, title: document.title }),
      }),
      [router]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'go_to_page',
        description:
          "Takes the user to another page of this site, such as '/models', '/user/account' or '/pricing'. Say where you are taking them.",
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: "A path on this site, starting with '/'." },
          },
          required: ['path'],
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
        description:
          "Opens the site's image and video generator panel for the user to fill in themselves.",
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          await generationGraphPanel.open();
          return { opened: true };
        },
      }),
      []
    )
  );

  return null;
}
