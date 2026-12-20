import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

/**
 * SOURCE GATE: every `/user/[username]` page in the profile layout prefetches what the layout
 * reads on the server, the viewer's hidden preferences included. Why: see
 * `prefetchProfileLayoutForSsr`'s doc.
 *
 * A page is a prefetchProfileLayoutForSsr tab, an inline-prefetch page (index, about), or builds no
 * helpers (shop/manage).
 */

const PAGES_DIR = path.resolve(__dirname, '../../../pages/user/[username]');

function pageFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) pageFiles(full, out);
    else if (entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** The source without comments, so a comment naming a call cannot stand in for the call. */
const code = (file: string) =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const layoutPages = () =>
  pageFiles(PAGES_DIR)
    .filter((file) => code(file).includes('UserProfileLayout'))
    .map((file) => ({ name: path.relative(PAGES_DIR, file), source: code(file) }))
    .sort((a, b) => a.name.localeCompare(b.name));

const VIA_HELPER = [
  '3d-models.tsx',
  'achievements.tsx',
  'apps.tsx',
  'articles.tsx',
  'collections.tsx',
  'comics.tsx',
  'folders/[folderId].tsx',
  'folders/index.tsx',
  'images.tsx',
  'models.tsx',
  'music.tsx',
  'posts.tsx',
  'shop.tsx',
  'sticker-book.tsx',
  'storylines.tsx',
  'videos.tsx',
];
const INLINE = ['about.tsx', 'index.tsx'];
const NO_QUERY_HELPERS = ['shop/manage.tsx'];

describe('profile layout pages', () => {
  it('are exactly the pinned set', () => {
    expect(layoutPages().map((p) => p.name)).toEqual(
      [...VIA_HELPER, ...INLINE, ...NO_QUERY_HELPERS].sort((a, b) => a.localeCompare(b))
    );
  });

  it('each prefetch the layout, hidden preferences included, as their set says', () => {
    const wrong: string[] = [];
    for (const { name, source } of layoutPages()) {
      const helper = source.includes('prefetchProfileLayoutForSsr(');
      const inline = source.includes('prefetchHiddenPreferencesForSsr(');
      const noHelpers = /useSSG:\s*false/.test(source);
      if (VIA_HELPER.includes(name) && !helper)
        wrong.push(`${name}: no prefetchProfileLayoutForSsr`);
      if (INLINE.includes(name) && !inline)
        wrong.push(`${name}: no prefetchHiddenPreferencesForSsr`);
      if (NO_QUERY_HELPERS.includes(name) && !noHelpers) wrong.push(`${name}: not useSSG: false`);
    }
    expect(wrong).toEqual([]);
  });

  // Without it a page under `profileUaLayoutSeed` renders the wider layout on a phone and switches
  // after mount (the layout's user-agent seed, `profileLayoutSeedProps`).
  it('each hand the layout its user-agent seed', () => {
    const missing = layoutPages()
      .filter(({ source }) => !source.includes('profileLayoutSeedProps('))
      .map(({ name }) => name);
    expect(missing).toEqual([]);
  });
});
