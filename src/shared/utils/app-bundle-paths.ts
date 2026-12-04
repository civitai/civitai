/**
 * Whether `civitai app submit` leaves `rel` (a path inside the app) out of its package, for what the
 * sandbox export lets through: the root `scratch/` folder (throwaway probes) and any `*.zip` (a
 * package an earlier `app submit` wrote), as the CLI's packager (`pkgzip`) drops them.
 *
 * Shared by App Assistant's Submit for review (the page) and the source-repo writer (the server),
 * so a file one leaves out the other leaves out too.
 */
export function cliLeavesOut(rel: string): boolean {
  return rel.startsWith('scratch/') || rel.toLowerCase().endsWith('.zip');
}

/**
 * Files the build pipeline OWNS and injects at build time. The pipeline ignores any
 * tenant-supplied Dockerfile/nginx.conf and builds with its own recipe, so approve does not commit
 * tenant copies to the app's build-source repo; they would be inert and misleading. Matched
 * case-insensitively at the repo root only. (The in-review snapshot and the diff summary keep the
 * full upload so moderators see what was sent.) Also left out of the "Work on this app" source
 * fingerprint, since an approved build's repo never holds them.
 */
export function isPlatformOwnedPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === 'dockerfile' || lower === 'nginx.conf';
}
