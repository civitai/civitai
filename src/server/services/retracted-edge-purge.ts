import { uniq } from 'lodash-es';
import { purgeUrlsOrThrow } from '~/server/cloudflare/client';
import { logToAxiom, safeError } from '~/server/logging/client';

/**
 * Purges a retraction's edge copies, which the edge caches past their own headers. Best effort,
 * never throws: the retraction is already sent, and a failed purge leaves the copies to the edge TTL.
 */
export async function purgeRetractedEdge(
  imageKey: string,
  urls: string[],
  by: 'takedown' | 'hard-delete' | 'image-delete'
) {
  if (!urls.length) return true;
  try {
    await purgeUrlsOrThrow(uniq(urls));
    return true;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: `cdn-access-${by}-edge-purge-failed`,
      message: `${by} retraction sent; edge purge failed, left to the edge TTL`,
      imageKey,
      error: safeError(error),
    });
    return false;
  }
}
