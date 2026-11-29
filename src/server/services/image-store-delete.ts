import { logToAxiom } from '~/server/logging/client';
import { deleteManyObjects, getImageUploadBackend } from '~/utils/s3-utils';

/**
 * Deletes objects a server path staged in the image store and no Image row references. A failure
 * leaves orphan keys: it is logged under `logName` and answered false, never thrown, so the caller's
 * own error is the one that surfaces.
 */
export async function deleteImageStoreObjects(keys: string[], logName: string): Promise<boolean> {
  if (!keys.length) return true;
  try {
    const { s3, bucket } = await getImageUploadBackend();
    await deleteManyObjects(bucket, keys, s3);
    return true;
  } catch (err) {
    logToAxiom({
      name: logName,
      type: 'error',
      message: 'failed to delete staged objects',
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
