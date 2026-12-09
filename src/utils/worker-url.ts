/**
 * The URL of a script `pnpm build:workers` bundles into `public/workers/`. It is rebuilt on every
 * deploy at the same path, and the CDN keeps a copy for minutes
 * (`~/shared/constants/static-asset-cache-rules.mjs`), so the URL carries the build id: a page
 * always asks for the script of its own build.
 */
export function workerUrl(file: string) {
  const buildId = (globalThis as { __NEXT_DATA__?: { buildId?: string } }).__NEXT_DATA__?.buildId;
  const path = `/workers/${file}`;
  return buildId ? `${path}?v=${encodeURIComponent(buildId)}` : path;
}
