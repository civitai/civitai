import { TRPCError } from '@trpc/server';
import { isSessionOrFullUserKey } from '~/server/auth/full-user-credential';
import type { ProtectedContext } from '~/server/createContext';
import { dbWrite } from '~/server/db/client';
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
  deleteStoredObject,
  GenerationVideoRefusal,
  stageGenerationOutputVideo,
} from '~/server/services/generation-output-video';
import { peekIdempotencyKey } from '~/server/services/idempotency-key.service';
import { addOnce } from '~/server/services/idempotent-add';
import { formatGenerationResponse2 } from '~/server/services/orchestrator/orchestration-new.service';
import {
  resolvePostableOutput,
  toServerWorkflowData,
} from '~/server/services/orchestrator/postable-output';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import { postImageLimitRefusal } from '~/server/services/post-image-move.rules';
import { addPostImage, getPostEditImage } from '~/server/services/post.service';
import { requestServableLevels } from '~/server/utils/browsing-level';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { getStepMeta } from '~/shared/generation/step-meta';
import { MediaType } from '~/shared/utils/prisma/enums';
import { auditPostImageMeta } from '~/utils/metadata/audit';

/** Under the edge's 100 s origin timeout. */
export const GENERATED_MEDIA_DEADLINE_MS = 80_000;

/**
 * Largest video the deadline can stream; a larger declared length takes the browser path at once
 * instead of streaming until the deadline cuts it off.
 */
export const GENERATED_VIDEO_MAX_BYTES = 200 * 1024 ** 2;

/**
 * Answers that send the item down the browser path instead (download and re-upload, as before this
 * route existed). Every other refusal is thrown, and the client shows it in one notification.
 */
export type GeneratedMediaFallbackCause =
  | 'video-unverified'
  | 'too-large'
  | 'unsupported-workflow'
  | 'unsupported-meta'
  | 'timeout'
  | 'store-unavailable';

type AddedImage = Awaited<ReturnType<typeof addPostImage>>;

/** `image` is absent for a row on the post that the editor would not serve this request. */
export type AddGeneratedMediaResult =
  | { status: 'added'; image?: AddedImage }
  | { status: 'pending' }
  | { status: 'fallback'; cause: GeneratedMediaFallbackCause };

/** A copy that just wrote the row always has the image to hand back. */
type CopyResult =
  | { status: 'added'; image: AddedImage }
  | { status: 'fallback'; cause: GeneratedMediaFallbackCause };

/** What the copy reaches outside this module; a parameter so the route's own rules can be tested. */
const defaultDeps = {
  addOnce,
  getOrchestratorToken,
  getWorkflow,
  formatGenerationResponse2,
  stageGenerationOutputImage,
  stageGenerationOutputVideo,
  addPostImage,
  deleteStoredObject,
  peekIdempotencyKey,
  getPostEditImage,
  auditPostImageMeta,
};
export type GeneratedMediaDeps = typeof defaultDeps;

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
  deps = defaultDeps,
}: {
  input: AddGeneratedMediaInput;
  ctx: ProtectedContext;
  deps?: GeneratedMediaDeps;
}): Promise<AddGeneratedMediaResult> {
  const started = Date.now();
  const user = ctx.user;
  const { postId, workflowId, blobId } = input;
  const logBase = { postId, workflowId, blobId };

  // primary: the generator hand-off adds outputs to a post created moments earlier
  const post = await dbWrite.post.findFirst({ where: { id: postId }, select: { userId: true } });
  if (!post || post.userId !== user.id)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only add to your own posts.' });

  const outcome = await deps.addOnce({
    scope: 'post-generated-media',
    key: keyOf(user.id, input),
    find: (result) => findAddedImage(Number(result), postId, ctx, deps),
    act: async () => {
      const result = await copyIntoPost({ input, ctx, started, logBase, deps });
      return { store: result.status === 'added' ? String(result.image.id) : null, value: result };
    },
  });
  if (outcome.status === 'found') return { status: 'added', image: outcome.value.image };
  if (outcome.status === 'acted') return outcome.value;
  if (outcome.status === 'pending') return { status: 'pending' };
  log('error', { ...logBase, cause: 'store-unavailable', ms: Date.now() - started });
  return { status: 'fallback', cause: 'store-unavailable' };
}

/** The copy itself, run under the item's idempotency claim. A refusal throws; a fallback returns. */
async function copyIntoPost({
  input: { postId, workflowId, blobId, index },
  ctx,
  started,
  logBase,
  deps,
}: {
  input: AddGeneratedMediaInput;
  ctx: ProtectedContext;
  started: number;
  logBase: Record<string, unknown>;
  deps: GeneratedMediaDeps;
}): Promise<CopyResult> {
  const user = ctx.user;
  // Not a fetch timeout (so not `fetchTimeoutSignal`): it is what keeps a late attach from racing
  // the client's fallback, so it holds even while outbound fetch timeouts are switched off.
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(), GENERATED_MEDIA_DEADLINE_MS);
  const deadline = deadlineController.signal;
  let mediaType: 'image' | 'video' | undefined;
  // Set once the output sits in the image store, so a failure before an Image row points at it
  // does not leave the object behind.
  let stagedKey: string | undefined;
  try {
    // primary: the count guards this write, and the editor adds several items back to back
    const imageCount = await dbWrite.image.count({ where: { postId } });
    const overLimit = postImageLimitRefusal(imageCount, 1);
    if (overLimit) throw new TRPCError({ code: 'BAD_REQUEST', message: overLimit });

    const token = await deps.getOrchestratorToken(user.id, ctx);
    let workflow;
    try {
      workflow = await deps.getWorkflow({ token, path: { workflowId } });
    } catch {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'That generation was not found.' });
    }
    const [normalized] = await deps.formatGenerationResponse2([workflow as any], user);
    if (!normalized)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'That generation was not found.' });
    const resolved = resolvePostableOutput(
      toServerWorkflowData(normalized, ctx.domain as ColorDomain),
      blobId
    );
    if (!resolved.ok) {
      if (resolved.cause === 'unsupported-workflow')
        return { status: 'fallback', cause: 'unsupported-workflow' };
      throw new TRPCError({ code: 'BAD_REQUEST', message: resolved.message });
    }
    const { blob, step } = resolved.output;
    mediaType = blob.type;

    const parsedMeta = imageSchema.shape.meta.safeParse(getStepMeta(step));
    if (!parsedMeta.success) return { status: 'fallback', cause: 'unsupported-meta' };
    const meta = parsedMeta.data ?? undefined;
    const audit = deps.auditPostImageMeta(meta ?? undefined, false);
    if (audit.blockedFor.length)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `This output's prompt can't be posted: ${audit.blockedFor.join(', ')}`,
      });

    const staged =
      blob.type === 'image'
        ? await deps.stageGenerationOutputImage({
            imageUrl: blob.url,
            width: blob.width ?? null,
            height: blob.height ?? null,
            source: 'post-generated-media',
            signal: deadline,
          })
        : await deps.stageGenerationOutputVideo({
            videoUrl: blob.url,
            known: {
              width: blob.width,
              height: blob.height,
              duration: numberOrUndefined((blob as { duration?: unknown }).duration),
            },
            signal: deadline,
            maxBytes: GENERATED_VIDEO_MAX_BYTES,
          });
    stagedKey = staged.url;
    const bytes = staged.metadata.size;

    // Past the deadline the client has already fallen back: never attach late.
    throwIfGenerationOutputDeadlinePassed(deadline);
    const image = await deps.addPostImage({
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
      postFromPrimary: true,
      user,
      asModerator: actsAsModerator(ctx),
    });

    log('info', { ...logBase, imageId: image.id, mediaType, bytes, ms: Date.now() - started });
    return { status: 'added', image };
  } catch (error) {
    const cause =
      error instanceof GenerationVideoRefusal
        ? error.reason
        : error instanceof TRPCError && error.code === 'TIMEOUT'
        ? 'timeout'
        : error instanceof TRPCError
        ? error.message
        : 'unexpected';
    log('error', { ...logBase, mediaType, cause, ms: Date.now() - started });
    if (stagedKey) await deleteUnreferencedStagedObject(stagedKey, deps);
    if (error instanceof GenerationVideoRefusal) {
      if (error.reason === 'video-unverified' || error.reason === 'too-large')
        return { status: 'fallback', cause: error.reason };
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message, cause: error });
    }
    if (error instanceof TRPCError && error.code === 'TIMEOUT')
      return { status: 'fallback', cause: 'timeout' };
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

/**
 * addPostImage can throw after its Image row exists (a later read or cache step), so the key is
 * deleted only when no row references it.
 */
async function deleteUnreferencedStagedObject(key: string, deps: GeneratedMediaDeps) {
  try {
    // primary: the row addPostImage may have written a moment ago
    const referenced = await dbWrite.image.findFirst({ where: { url: key }, select: { id: true } });
    if (!referenced) await deps.deleteStoredObject(key);
  } catch {
    // Only leaves an orphan object; the caller's own error is the one that surfaces.
  }
}

/** Polled while another call holds the item's claim. `none`: the poller should call add again. */
export async function getGeneratedMediaStatus({
  input,
  ctx,
  deps = defaultDeps,
}: {
  input: GeneratedMediaStatusInput;
  ctx: ProtectedContext;
  deps?: GeneratedMediaDeps;
}): Promise<{ status: 'none' | 'pending' } | { status: 'added'; image?: AddedImage }> {
  const peeked = await deps.peekIdempotencyKey('post-generated-media', keyOf(ctx.user.id, input));
  if (peeked.status !== 'done') return { status: peeked.status };
  const found = await findAddedImage(Number(peeked.result), input.postId, ctx, deps);
  return found ? { status: 'added', image: found.image } : { status: 'none' };
}

/** The row a stored result names, if it is still on that post. */
async function findAddedImage(
  imageId: number,
  postId: number,
  ctx: ProtectedContext,
  deps: GeneratedMediaDeps
) {
  if (!Number.isInteger(imageId)) return undefined;
  return deps.getPostEditImage({
    imageId,
    postId,
    user: ctx.user,
    servableLevels: requestServableLevels(ctx),
    ownerSeesHeld: isSessionOrFullUserKey(ctx),
    asModerator: actsAsModerator(ctx),
  });
}

function numberOrUndefined(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** One line per item. Never the url: it can carry a signed token. */
function log(type: 'info' | 'error', payload: Record<string, unknown>) {
  logToAxiom({ name: 'generator-post-copy', type, payload });
}
