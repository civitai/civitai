import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { recordingSsg, SIGNED_IN, trialRequest } from '../ssr-skip-prefetch.fixture';

/**
 * Every page under `/user/[username]` that renders in the profile layout (`UserProfileLayout`)
 * prefetches the viewer's hidden preferences on the server.
 *
 * The layout's header renders the profile cover only after `useApplyHiddenPreferences` has
 * filtered it, and that hook answers `items: []` while the preferences load. Without this prefetch
 * the server render has no cover, so the browser learns of the cover image (often the page's
 * largest paint) only after hydration.
 *
 * The page set is read from the pages themselves (each module's `getLayout`), and pinned below, so
 * a profile page added or removed without this prefetch fails here.
 */

// Lives outside `src/pages/` because a test file there is a route to `next build`.

const calls = vi.hoisted(() => ({ hidden: [] as unknown[] }));

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (config: { resolver: unknown; useSSG?: boolean }) => config,
}));
vi.mock('~/server/services/user-banned-at.service', () => ({
  getUserBannedAtByUsername: async () => null,
}));
vi.mock('~/server/trpc/feed-go-ssr-prefetch', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prefetchHiddenPreferencesForSsr: async (args: unknown) => {
    calls.hidden.push(args);
  },
}));

const { UserProfileLayout } = await import('~/components/Profile/ProfileLayout2');

const PAGES_DIR = path.resolve(__dirname, '../../../pages/user/[username]');

function pageFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return pageFiles(full);
    return /\.tsx$/.test(name) ? [full] : [];
  });
}

type PageModule = {
  default?: { getLayout?: unknown };
  getServerSideProps?: { useSSG?: boolean; resolver: (args: unknown) => Promise<unknown> };
};

async function profileLayoutPages() {
  const pages: { name: string; mod: PageModule }[] = [];
  for (const file of pageFiles(PAGES_DIR)) {
    const mod = (await import(file)) as PageModule;
    if (mod.default?.getLayout === UserProfileLayout)
      pages.push({ name: path.relative(PAGES_DIR, file), mod });
  }
  return pages.sort((a, b) => a.name.localeCompare(b.name));
}

// Every flag on, so no page's feature gate turns the request away before its prefetches.
const ALL_FLAGS = new Proxy({}, { get: () => true });

describe('/user/[username] pages in the profile layout', () => {
  it('are exactly these, and each prefetches the hidden preferences as its own viewer', async () => {
    const pages = await profileLayoutPages();

    expect(pages.map((p) => p.name)).toEqual([
      '3d-models.tsx',
      'about.tsx',
      'achievements.tsx',
      'apps.tsx',
      'articles.tsx',
      'collections.tsx',
      'comics.tsx',
      'folders/[folderId].tsx',
      'folders/index.tsx',
      'images.tsx',
      'index.tsx',
      'models.tsx',
      'music.tsx',
      'posts.tsx',
      'shop.tsx',
      'shop/manage.tsx',
      'sticker-book.tsx',
      'storylines.tsx',
      'videos.tsx',
    ]);

    const checked: string[] = [];
    for (const { name, mod } of pages) {
      // No server-side query helpers at all (`useSSG: false`): nothing is prefetched, the cover
      // included, and the layout fetches everything on the client.
      if (mod.getServerSideProps?.useSSG === false) continue;

      calls.hidden = [];
      const ssg = recordingSsg([]);
      const { req } = trialRequest({ url: '/user/alice' });
      const session = SIGNED_IN;
      const features = ALL_FLAGS;
      await mod.getServerSideProps!.resolver({
        ssg,
        ctx: { params: { username: 'alice' }, query: { username: 'alice' }, req, res: {} },
        session,
        features,
      });

      // The page's own query helpers (so the answer is dehydrated with the page), its request,
      // its viewer and its evaluated flags (the shape the procedure answers in).
      expect(calls.hidden, name).toHaveLength(1);
      const args = calls.hidden[0] as Record<string, unknown>;
      expect(args.ssg, name).toBe(ssg);
      expect(args.req, name).toBe(req);
      expect(args.session, name).toBe(session);
      expect(args.features, name).toBe(features);
      checked.push(name);
    }

    // Every layout page but the one that builds no query helpers.
    expect(checked).toEqual(pages.map((p) => p.name).filter((n) => n !== 'shop/manage.tsx'));
  }, 120_000);
});
