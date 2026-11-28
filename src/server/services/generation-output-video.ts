import { TRPCError } from '@trpc/server';
import { constants } from '~/server/common/constants';
import { logToAxiom } from '~/server/logging/client';
import {
  openGenerationOutputResponse,
  throwIfGenerationOutputDeadlinePassed,
} from '~/server/services/blocks/block-image-upload.service';
import { isHeifBrand, sniffIntentMedia } from '~/server/services/post-intent/post-intent.logic';
import {
  checkStagedVideoLimits,
  type StagedVideoCheck,
  videoLimitsMessage,
} from '~/server/services/video-limits';
import {
  abortImageMultipartToStore,
  completeImageMultipartToStore,
  deleteManyObjects,
  getImageUploadBackend,
  startImageMultipartToStore,
  uploadImagePartToStore,
} from '~/utils/s3-utils';

/** S3 parts must be at least 5 MB except the last; this is what one call holds in memory. */
export const VIDEO_STAGE_PART_BYTES = 8 * 1024 * 1024;

const SNIFF_BYTES = 16;

export class GenerationVideoRefusal extends Error {
  constructor(
    readonly reason: 'video-unverified' | 'video-limits' | 'too-large' | 'unsupported-media',
    message: string
  ) {
    super(message);
    this.name = 'GenerationVideoRefusal';
  }
}

/** Where the bytes go: the image store. A parameter so the streaming can be tested without S3. */
export type VideoStore = {
  start: typeof startImageMultipartToStore;
  part: typeof uploadImagePartToStore;
  complete: typeof completeImageMultipartToStore;
  abort: typeof abortImageMultipartToStore;
  remove: (key: string) => Promise<void>;
  check: typeof checkStagedVideoLimits;
};

const imageStore: VideoStore = {
  start: startImageMultipartToStore,
  part: uploadImagePartToStore,
  complete: completeImageMultipartToStore,
  abort: abortImageMultipartToStore,
  remove: (key) => deleteStoredObject(key),
  check: checkStagedVideoLimits,
};

export type StagedGenerationVideo = {
  url: string;
  mimeType: string;
  width: number;
  height: number;
  metadata: { size: number; width: number; height: number; duration: number };
};

/**
 * A generation output video, streamed from the orchestrator into the image store one part at a
 * time (never the whole file in memory), then checked against the upload limits.
 *
 * The fetch is {@link openGenerationOutputResponse}'s: allowlisted host on every hop, manual
 * redirects. The bytes are capped at `constants.mediaUpload.maxVideoFileSize` and must sniff as
 * MP4 or WebM. An aborted stream aborts its multipart upload; a video refused after it is stored
 * is deleted. `known` dimensions (all three) are checked as given, otherwise the stored object is
 * probed; a failed probe is `video-unverified`, which the client answers with the browser path.
 */
export async function stageGenerationOutputVideo({
  videoUrl,
  known,
  signal,
  maxBytes = constants.mediaUpload.maxVideoFileSize,
  store = imageStore,
}: {
  videoUrl: string;
  known?: { width?: number; height?: number; duration?: number };
  signal?: AbortSignal;
  maxBytes?: number;
  store?: VideoStore;
}): Promise<StagedGenerationVideo> {
  const response = await openGenerationOutputResponse(videoUrl, signal, {
    // The caller's deadline bounds the stream; a 60 s hop timeout would cut a large video short.
    hopTimeoutMs: 120_000,
  });
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new GenerationVideoRefusal('too-large', 'This video is too large to add.');
  }
  if (!response.body) throw new GenerationVideoRefusal('unsupported-media', 'The video is empty.');

  const reader = response.body.getReader();
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  let mimeType: string | undefined;
  let upload: { key: string; uploadId: string } | undefined;
  const parts: { ETag: string; PartNumber: number }[] = [];

  const flush = async () => {
    if (!upload || !pendingBytes) return;
    const body = concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    throwIfGenerationOutputDeadlinePassed(signal);
    const PartNumber = parts.length + 1;
    const ETag = await store.part({ ...upload, partNumber: PartNumber, body });
    parts.push({ ETag, PartNumber });
  };

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throwIfGenerationOutputDeadlinePassed(signal);
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'could not fetch the generation output to publish',
          cause: error,
        });
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes)
        throw new GenerationVideoRefusal('too-large', 'This video is too large to add.');
      pending.push(chunk.value);
      pendingBytes += chunk.value.byteLength;

      if (!mimeType && pendingBytes >= SNIFF_BYTES) {
        const head = concat(pending, pendingBytes).subarray(0, SNIFF_BYTES);
        const sniffed = sniffIntentMedia(head);
        if (sniffed?.type !== 'video' || isHeifBrand(head))
          throw new GenerationVideoRefusal('unsupported-media', 'This output is not a video.');
        mimeType = sniffed.mimeType;
        upload = await store.start({ contentType: mimeType });
      }
      if (pendingBytes >= VIDEO_STAGE_PART_BYTES) await flush();
    }
    if (!mimeType || !upload)
      throw new GenerationVideoRefusal('unsupported-media', 'This output is not a video.');
    await flush();
    throwIfGenerationOutputDeadlinePassed(signal);
    await store.complete({ ...upload, parts, totalBytes: total });
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (upload) await store.abort(upload).catch(() => undefined);
    throw error;
  }

  const key = upload.key;
  const checked: StagedVideoCheck = await store.check(key, known);
  if (!checked.ok) {
    await store.remove(key);
    throw checked.reason === 'unverified'
      ? new GenerationVideoRefusal('video-unverified', 'The video could not be checked here.')
      : new GenerationVideoRefusal('video-limits', videoLimitsMessage());
  }
  return {
    url: key,
    mimeType,
    width: checked.width,
    height: checked.height,
    metadata: {
      size: total,
      width: checked.width,
      height: checked.height,
      duration: checked.duration,
    },
  };
}

/** Removes an object this path stored. A failure leaves an orphan key, and is logged. */
export async function deleteStoredObject(key: string) {
  try {
    const { s3, bucket } = await getImageUploadBackend();
    await deleteManyObjects(bucket, [key], s3);
  } catch (err) {
    logToAxiom({
      name: 'generator-post-copy',
      type: 'error',
      message: 'failed to delete a refused video',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function concat(chunks: Uint8Array[], length: number) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
