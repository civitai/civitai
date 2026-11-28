import { TRPCError } from '@trpc/server';
import type { ProtectedContext } from '~/server/createContext';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { imageSchema } from '~/server/schema/image.schema';
import type {
  AddGeneratedMediaInput,
  GeneratedMediaStatusInput,
} from '~/server/schema/post-generated-media.schema';
import {
  stageGenerationOutputImage,
  throwIfGenerationOutputDeadlinePassed,
} from '~/server/services/blocks/block-image-upload.service';
import {
  GenerationVideoRefusal,
  stageGenerationOutputVideo,
} from '~/server/services/generation-output-video';
import {
  claimIdempotencyKey,
  IdempotencyUnavailableError,
  peekIdempotencyKey,
} from '~/server/services/idempotency-key.service';
import { formatGenerationResponse2 } from '~/server/services/orchestrator/orchestration-new.service';
import {
  resolvePostableOutput,
  toServerWorkflowData,
} from '~/server/services/orchestrator/postable-output';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import { postImageLimitRefusal } from '~/server/services/post-image-move.rules';
import { addPostImage, getPostEditImage } from '~/server/services/post.service';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { getStepMeta } from '~/shared/generation/step-meta';
import { MediaType } from '~/shared/utils/prisma/enums';
import { auditPostImageMeta } from '~/utils/metadata/audit';

/** Under the edge's 100 s origin timeout. The client gives up on an item at 90 s. */
export const GENERATED_MEDIA_DEADLINE_MS = 80_000;

/**
 * Answers that send the item down the browser path instead (download and re-upload, as before this
 * route existed). Every other refusal is thrown and shown on the item's tile.
 */
export type GeneratedMediaFallbackCause =
  | 'video-unverified'
  | 'too-large'
  | 'unsupported-workflow'
  | 'unsupported-meta'
  | 'timeout'
  | 'store-unavailable';

type AddedImage = Awaited<ReturnType<typeof addPostImage>>;

export type AddGeneratedMediaResult =
  | { status: 'added'; image: AddedImage }
  | { status: 'pending' }
  | { status: 'fallback'; cause: GeneratedMediaFallbackCause };

const keyOf = (userId: number, { postId, workflowId, blobId }: GeneratedMediaStatusInput) =>
  `${userId}:${postId}:${workflowId}:${blobId}`;

/**
 * One generator output, copied by the server from the orchestrator into a post: `post.addGeneratedMedia`.
 *
 * The client names the output (`workflowId` + `blobId`) and nothing else. Ownership comes from
 * the caller's orchestrator token; the url, type, dimensions and meta come from the workflow; the
 * output must be one its owner may post on this domain ({@link resolvePostableOutput}). Retries
 * with the same ids return the first row while it is still on the post.
 */
export async function addGeneratedMedia({
  input,
  ctx,
}: {
  input: AddGeneratedMediaInput;
  ctx: ProtectedContext;
}): Promise<AddGeneratedMediaResult> {
  const started = Date.now();
  const user = ctx.user;
  const { postId, workflowId, blobId, index } = input;
  const logBase = { postId, workflowId, blobId };

  const post = await dbRead.post.findFirst({ where: { id: postId }, select: { userId: true } });
  if (!post || post.userId !== user.id)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only add to your own posts.' });

  let claim: Awaited<ReturnType<typeof claimIdempotencyKey>>;
  try {
    claim = await claimIdempotencyKey('post-generated-media', keyOf(user.id, input));
  } catch (error) {
    if (error instanceof IdempotencyUnavailableError) {
      log('error', { ...logBase, cause: 'store-unavailable', ms: Date.now() - started });
      return { status: 'fallback', cause: 'store-unavailable' };
    }
    throw error;
  }
  if (claim.status === 'pending') return { status: 'pending' };
  if (claim.status === 'done') {
    const existing = await findAddedImage(Number(claim.result), postId, ctx);
    if (existing) return { status: 'added', image: existing };
    // The row went (deleted from the post): this call adds it again under the same key. A done key
    // is not always ours to free (the Postgres path), so when it cannot be re-claimed the add goes
    // ahead under it and overwrites its result: answering `pending` would leave the poller asking a
    // key that never changes.
    await claim.release().catch(() => undefined);
    const again = await claimIdempotencyKey('post-generated-media', keyOf(user.id, input));
    if (again.status === 'pending') return { status: 'pending' };
    if (again.status === 'claimed') claim = again;
  }

  // Not a fetch timeout (so not `fetchTimeoutSignal`): it is what keeps a late attach from racing
  // the client's fallback, so it holds even while outbound fetch timeouts are switched off.
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(), GENERATED_MEDIA_DEADLINE_MS);
  const deadline = deadlineController.signal;
  let mediaType: 'image' | 'video' | undefined;
  try {
    // primary: the count guards this write, and the editor adds several items back to back
    const imageCount = await dbWrite.image.count({ where: { postId } });
    const overLimit = postImageLimitRefusal(imageCount, 1);
    if (overLimit) throw new TRPCError({ code: 'BAD_REQUEST', message: overLimit });

    const token = await getOrchestratorToken(user.id, ctx);
    let workflow;
    try {
      workflow = await getWorkflow({ token, path: { workflowId } });
    } catch {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'That generation was not found.' });
    }
    const [normalized] = await formatGenerationResponse2([workflow as any], user);
    if (!normalized)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'That generation was not found.' });
    const resolved = resolvePostableOutput(
      toServerWorkflowData(normalized, ctx.domain as ColorDomain),
      blobId
    );
    if (!resolved.ok) {
      if (resolved.cause === 'unsupported-workflow')
        return await fallback(claim, 'unsupported-workflow');
      throw new TRPCError({ code: 'BAD_REQUEST', message: resolved.message });
    }
    const { blob, step } = resolved.output;
    mediaType = blob.type;

    const parsedMeta = imageSchema.shape.meta.safeParse(getStepMeta(step));
    if (!parsedMeta.success) return await fallback(claim, 'unsupported-meta');
    const meta = parsedMeta.data ?? undefined;
    const audit = auditPostImageMeta(meta ?? undefined, false);
    if (audit.blockedFor.length)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `This output's prompt can't be posted: ${audit.blockedFor.join(', ')}`,
      });

    const staged =
      blob.type === 'image'
        ? await stageGenerationOutputImage({
            imageUrl: blob.url,
            width: blob.width ?? null,
            height: blob.height ?? null,
            source: 'post-generated-media',
            signal: deadline,
          })
        : await stageGenerationOutputVideo({
            videoUrl: blob.url,
            known: {
              width: blob.width,
              height: blob.height,
              duration: numberOrUndefined((blob as { duration?: unknown }).duration),
            },
            signal: deadline,
          });
    const bytes = staged.metadata.size;

    // Past the deadline the client has already moved on (it gives up at 90 s): never attach late.
    throwIfGenerationOutputDeadlinePassed(deadline);
    const image = await addPostImage({
      url: staged.url,
      mimeType: staged.mimeType,
      width: staged.width,
      height: staged.height,
      hash: 'hash' in staged ? staged.hash : undefined,
      metadata: staged.metadata,
      type: blob.type === 'video' ? MediaType.video : MediaType.image,
      postId,
      index,
      meta,
      generationWorkflowId: workflowId,
      serverMintedUrl: true,
      user,
      asModerator: actsAsModerator(ctx),
    });

    await claim.store(String(image.id)).catch(() => undefined);
    log('info', {
      ...logBase,
      imageId: image.id,
      mediaType,
      bytes,
      ms: Date.now() - started,
    });
    return { status: 'added', image };
  } catch (error) {
    await claim.release().catch(() => undefined);
    const cause =
      error instanceof GenerationVideoRefusal
        ? error.reason
        : error instanceof TRPCError && error.code === 'TIMEOUT'
        ? 'timeout'
        : error instanceof TRPCError
        ? error.message
        : 'unexpected';
    log('error', { ...logBase, mediaType, cause, ms: Date.now() - started });
    if (error instanceof GenerationVideoRefusal) {
      if (error.reason === 'video-unverified' || error.reason === 'too-large')
        return { status: 'fallback', cause: error.reason };
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    }
    if (error instanceof TRPCError && error.code === 'TIMEOUT')
      return { status: 'fallback', cause: 'timeout' };
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

/** Polled while another call holds the item's claim. `none`: the poller should call add again. */
export async function getGeneratedMediaStatus({
  input,
  ctx,
}: {
  input: GeneratedMediaStatusInput;
  ctx: ProtectedContext;
}): Promise<{ status: 'none' | 'pending' } | { status: 'added'; image: AddedImage }> {
  const peeked = await peekIdempotencyKey('post-generated-media', keyOf(ctx.user.id, input));
  if (peeked.status !== 'done') return { status: peeked.status };
  const image = await findAddedImage(Number(peeked.result), input.postId, ctx);
  return image ? { status: 'added', image } : { status: 'none' };
}

async function fallback(
  claim: { release(): Promise<void> },
  cause: GeneratedMediaFallbackCause
): Promise<AddGeneratedMediaResult> {
  await claim.release().catch(() => undefined);
  return { status: 'fallback', cause };
}

/** The row a stored result names, if it is still on that post. */
async function findAddedImage(imageId: number, postId: number, ctx: ProtectedContext) {
  if (!Number.isInteger(imageId)) return undefined;
  return getPostEditImage({ imageId, postId, user: ctx.user, asModerator: actsAsModerator(ctx) });
}

function numberOrUndefined(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** One line per item. Never the url: it can carry a signed token. */
function log(type: 'info' | 'error', payload: Record<string, unknown>) {
  logToAxiom({ name: 'generator-post-copy', type, payload });
}
