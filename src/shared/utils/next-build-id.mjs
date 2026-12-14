// @ts-check
import { createHash } from 'node:crypto';

/**
 * The `next build` id, derived from what was built instead of minted at random.
 *
 * WHY. Next's default build id is random per run, and the client manifests live under it
 * (`/_next/static/<build id>/_buildManifest.js`). Two runs over the same source therefore disagree
 * on the id even when every content-hashed chunk is identical, so any image or deployment that
 * mixes the output of two runs (a layer cached from an earlier build of the same commit, or two
 * image variants of one commit behind one host) asks browsers for manifests it does not have.
 * Deriving the id from the commit makes every run over the same inputs agree.
 *
 * WHAT IT IS. `<commit>-<digest of every NEXT_PUBLIC_* variable>`. The commit alone is not enough:
 * the same commit built with different public env inlines different client code, and must not
 * publish it under the same immutable `/_next/static/<id>/` URLs. Server-only env does not reach
 * the client and is left out.
 *
 * Every `a` is written as `x`. Next re-rolls its own random ids that contain `ad` (ad blockers
 * block such URLs) but takes a custom id as given, and hex can contain `ad`; with no `a` it never
 * can. The mapping is one-to-one (`x` is not a hex digit), so the commit can still be read back.
 *
 * Returns `null` — Next's own random id — when `SOURCE_COMMIT` is not a full 40-character commit
 * SHA (local builds, `next dev`, any build that does not pass the commit).
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function nextBuildId(env) {
  const commit = (env.SOURCE_COMMIT ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) return null;

  const publicEnv = Object.keys(env)
    .filter((key) => key.startsWith('NEXT_PUBLIC_'))
    .sort()
    .map((key) => `${key}=${env[key] ?? ''}\n`)
    .join('');
  const digest = createHash('sha256').update(publicEnv).digest('hex').slice(0, 12);

  return `${commit}-${digest}`.replaceAll('a', 'x');
}
