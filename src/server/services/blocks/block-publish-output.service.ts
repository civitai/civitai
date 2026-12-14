import { TRPCError } from '@trpc/server';
import { hasBlockMarker } from '~/server/common/image-block-marker';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom } from '~/server/logging/client';
import {
  claimIdempotencyKey,
  IdempotencyUnavailableError,
  type IdempotencyClaim,
} from '~/server/services/idempotency-key.service';
import { throwServiceUnavailableError } from '~/server/utils/errorHandling';

type Deps = {
  claim: (key: string) => Promise<IdempotencyClaim>;
  isUsable: (imageId: number) => Promise<boolean>;
};

const defaults: Deps = {
  claim: (key) => claimIdempotencyKey('block-publish-output', key),
  isUsable: isPublishedImageUsable,
};

/**
 * Publishes one workflow output at most once per viewer: a repeat publish of the same
 * (workflowId, outputIndex) returns the image the first one minted while that image is still
 * reusable ({@link isReusablePublishedImage}). Otherwise `mint` runs and its image becomes the one
 * repeats get.
 *
 * While another publish of the same output is in flight this refuses with a retryable CONFLICT
 * rather than mint a second image.
 */
export async function publishWorkflowOutputOnce(
  opts: {
    userId: number;
    workflowId: string;
    outputIndex: number;
    mint: () => Promise<{ imageId: number }>;
  },
  deps: Partial<Deps> = {}
): Promise<{ imageId: number }> {
  const { claim: claimKey, isUsable } = { ...defaults, ...deps };
  const { userId, workflowId, outputIndex, mint } = opts;

  const claim = await claimKey(`${userId}:${workflowId}:${outputIndex}`).catch((error) => {
    // The key store is on but unusable: mint nothing rather than mint unguarded.
    if (error instanceof IdempotencyUnavailableError)
      throw throwServiceUnavailableError('Publishing is unavailable right now. Try again.', error);
    throw error;
  });

  if (claim.status === 'done') {
    const imageId = Number(claim.result);
    if (Number.isInteger(imageId) && (await isUsable(imageId))) return { imageId };
  } else if (claim.status !== 'claimed') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: `output ${outputIndex} is already being published. Try again.`,
    });
  }

  let minted: { imageId: number };
  try {
    minted = await mint();
  } catch (error) {
    await claim.release().catch(() => undefined);
    throw error;
  }
  await claim.store(String(minted.imageId)).catch((error: Error) =>
    // The image exists either way; a repeat after the pending key lapses mints again.
    logToAxiom({
      name: 'block-publish-output',
      type: 'error',
      message: `the published imageId could not be stored: ${error.message}`,
      imageId: minted.imageId,
    })
  );
  return minted;
}

/**
 * A stored image a repeat may return: it still exists, carries no block, its scan has not ended in
 * Error or NotFound (such an image never becomes visible), and it is in no post yet, since a block
 * can post a published image only while it has none (`resolveAppPublishedImages`).
 */
export function isReusablePublishedImage(
  row:
    | { ingestion: string; nsfwLevel: number; blockedFor: string | null; postId: number | null }
    | undefined
) {
  return (
    !!row &&
    !hasBlockMarker(row) &&
    row.ingestion !== 'Error' &&
    row.ingestion !== 'NotFound' &&
    row.postId === null
  );
}

async function isPublishedImageUsable(imageId: number) {
  // primary: a repeat often follows the first publish by seconds, and a replica that has not seen
  // the new row yet would mint the second image this guards against.
  const row = await kyselyWrite
    .selectFrom('Image')
    .select(['ingestion', 'nsfwLevel', 'blockedFor', 'postId'])
    .where('id', '=', imageId)
    .executeTakeFirst();
  return isReusablePublishedImage(row);
}
