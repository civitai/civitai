import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { SSR_LOOP_UNSHIELDED_ROUTES } from '~/server/utils/ssr-loop-guard';

/**
 * `SSR_LOOP_UNSHIELDED_ROUTES` is exactly the set of page routes that define their own
 * `getServerSideProps` instead of building it with `createServerSideProps`.
 *
 * Next calls a page's getServerSideProps even after `_app` has answered the same-URL loop guard's
 * 429, and only `createServerSideProps` skips its work then. So the guard must never count a page
 * whose getServerSideProps is anything else. This scans `src/pages` and fails when a page joins or
 * leaves that set without the ledger following, in either direction.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PAGES_DIR = path.join(REPO_ROOT, 'src/pages');
const PAGE_FILE = /\.(tsx|ts|jsx|js)$/;

function stripComments(code: string) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** Any export of a `getServerSideProps`: a declaration or a (re-)export list naming it. */
const DEFINES_GSSP =
  /export\s+(?:const|let|var|async\s+function|function)\s+getServerSideProps\b|export\s*\{[^}]*\bgetServerSideProps\b[^}]*\}/;
/** The one shape the guard relies on: the export IS the helper's result. */
const BUILT_BY_HELPER =
  /export\s+const\s+getServerSideProps\b[^=]*=\s*createServerSideProps\s*[(<]/;

function definesUnshieldedGssp(source: string): boolean {
  const code = stripComments(source);
  return DEFINES_GSSP.test(code) && !BUILT_BY_HELPER.test(code);
}

/** `src/pages/a/[id]/index.tsx` -> `/a/[id]`, the pattern Next hands `_app` as `ctx.pathname`. */
function pageRoute(file: string): string {
  const route =
    '/' + path.relative(PAGES_DIR, file).split(path.sep).join('/').replace(PAGE_FILE, '');
  return route.replace(/\/index$/, '') || '/';
}

function pageFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full !== path.join(PAGES_DIR, 'api')) walk(full);
      } else if (PAGE_FILE.test(entry.name)) out.push(full);
    }
  };
  walk(PAGES_DIR);
  return out;
}

describe('the classifier', () => {
  it.each([
    ['built by the helper', 'export const getServerSideProps = createServerSideProps({});', false],
    [
      'built by the helper, typed',
      'export const getServerSideProps: GetServerSideProps<P> = createServerSideProps<P>({});',
      false,
    ],
    [
      'a bare arrow',
      'export const getServerSideProps: GetServerSideProps = async () => ({});',
      true,
    ],
    ['a function', 'export async function getServerSideProps(ctx) { return {}; }', true],
    ['a re-export', "export { getServerSideProps } from '~/pages/other';", true],
    ['no getServerSideProps', 'export default function Page() { return null; }', false],
    ['only a comment', '// export const getServerSideProps = async () => ({});', false],
  ])('%s', (_name, source, expected) => {
    expect(definesUnshieldedGssp(source)).toBe(expected);
  });

  it.each([
    ['src/pages/sitemap-models.xml/index.tsx', '/sitemap-models.xml'],
    ['src/pages/user-link/[userId].tsx', '/user-link/[userId]'],
    ['src/pages/index.tsx', '/'],
  ])('%s -> %s', (file, route) => {
    expect(pageRoute(path.join(REPO_ROOT, file))).toBe(route);
  });
});

describe('SSR_LOOP_UNSHIELDED_ROUTES', () => {
  it('scans the real pages', () => {
    const files = pageFiles();
    expect(files.length).toBeGreaterThan(200);
    // The helper's shape is the common one: the classifier must see it on most pages.
    const built = files.filter((f) =>
      BUILT_BY_HELPER.test(stripComments(fs.readFileSync(f, 'utf8')))
    );
    expect(built.length).toBeGreaterThan(200);
  });

  it('is exactly the pages that define their own getServerSideProps', () => {
    const actual = pageFiles()
      .filter((f) => definesUnshieldedGssp(fs.readFileSync(f, 'utf8')))
      .map(pageRoute)
      .sort();
    expect(actual).toEqual([...SSR_LOOP_UNSHIELDED_ROUTES].sort());
  });
});
