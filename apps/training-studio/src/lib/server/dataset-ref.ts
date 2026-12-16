import { createHmac } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { blobIdFromAir } from '$lib/orchestrator-core';

/** An id for a dataset that joins its rating jobs to its submit in the logs and says nothing else about
 *  it: an HMAC of its blob ids under a server secret, so holding the ids is not enough to make it. The
 *  same files in any order or form (blob id or AIR) give the same id. No secret set: no id. Logs only,
 *  never sent to the browser. */
export function datasetLogRef(blobIds: string[]): string | undefined {
  const secret = env.TRAINING_STUDIO_LOG_REF_SECRET;
  if (!secret || blobIds.length === 0) return undefined;
  const ids = [...new Set(blobIds.map((id) => blobIdFromAir(id).trim().toLowerCase()))].sort();
  return createHmac('sha256', secret).update(ids.join('\n')).digest('hex').slice(0, 32);
}
