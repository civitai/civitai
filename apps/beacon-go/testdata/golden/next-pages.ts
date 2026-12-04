// The page routes a Next build of this app lists in `.next/server/pages-manifest.json`, derived from
// the pages directory with Next's own route discovery (the build's code path, not a transcription):
// its page-file matcher over the default page extensions (next.config.mjs sets none) and
// getPageFromPath. pageRouteLabel (src/server/utils/page-routes.ts) labels a feed event's `page` from
// that manifest's keys; beacon-go copies the page routes of it (internal/beacon/trackbatch_pages.go).
//
// Shared by gen.ts (which writes the copy) and
// src/server/beacon/__tests__/beacon-go-track-batch-vectors.test.ts (which checks it is not stale).
import { join } from 'node:path';

/** Next's default `pageExtensions` (next.config.mjs does not override them). */
export const NEXT_PAGE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js'];

/** The pages directory, from the repo root. */
export const PAGES_DIR = join(process.cwd(), 'src/pages');

/** Every key the build's pages manifest has (pages, API routes and the `/_` internals), sorted. */
export async function pagesManifestKeys(pagesDir = PAGES_DIR): Promise<string[]> {
  type Discovery = {
    collectPagesFiles: (dir: string, matcher: unknown) => Promise<string[]>;
    getPageFromPath: (path: string, extensions: string[]) => string;
  };
  type FindPageFile = {
    createValidFileMatcher: (extensions: string[], appDir: string | undefined) => unknown;
  };
  // Both are CommonJS: the named exports, or under `default` where the loader wraps them.
  const cjs = <T>(m: T | { default: T }, key: keyof T): T =>
    key in (m as object) ? (m as T) : (m as { default: T }).default;
  const rd = cjs<Discovery>(
    (await import('next/dist/build/route-discovery.js')) as unknown as Discovery,
    'collectPagesFiles'
  );
  const fp = cjs<FindPageFile>(
    (await import('next/dist/server/lib/find-page-file.js')) as unknown as FindPageFile,
    'createValidFileMatcher'
  );
  const matcher = fp.createValidFileMatcher(NEXT_PAGE_EXTENSIONS, undefined);
  const files = await rd.collectPagesFiles(pagesDir, matcher);
  const keys = new Set(files.map((f) => rd.getPageFromPath(f, NEXT_PAGE_EXTENSIONS)));
  return [...keys].sort();
}
