import { NsfwLevel } from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import type { ProtectedContext } from '~/server/createContext';
import { GenerationVideoRefusal } from '~/server/services/generation-output-video';
import {
  addGeneratedMedia,
  GENERATED_MEDIA_DEADLINE_MS,
  type GeneratedMediaDeps,
} from '~/server/services/post-generated-media.service';

const USER_ID = 7;
const POST_ID = 11;
const STAGED_KEY = 'staged-key-1';
const ctx = { user: { id: USER_ID }, domain: 'blue' } as unknown as ProtectedContext;
const input = { postId: POST_ID, workflowId: 'wf-1', blobId: 'b' };

/** One succeeded, rated, unblocked output `b` of a generator workflow, as the normalizer returns it. */
const normalizedWorkflow = (type: 'image' | 'video') => ({
  id: 'wf-1',
  status: 'succeeded',
  allowMatureContent: true,
  metadata: { params: { workflow: type === 'video' ? 'txt2vid' : 'txt2img' }, resources: [] },
  steps: [
    {
      $type: type === 'video' ? 'videoGen' : 'imageGen',
      name: 'a',
      status: 'succeeded',
      metadata: { params: { prompt: 'a lighthouse at dusk' } },
      output: [
        {
          type,
          id: 'b',
          url: 'https://orchestration.civitai.com/v2/consumer/blobs/b',
          available: true,
          nsfwLevel: NsfwLevel.PG,
          width: 512,
          height: 512,
        },
      ],
    },
  ],
});

const staged = {
  url: STAGED_KEY,
  mimeType: 'image/png',
  width: 512,
  height: 512,
  hash: 'h',
  metadata: { size: 10 },
};

// The claim store is covered by idempotent-add.test; here every call is the first.
const firstCall: GeneratedMediaDeps['addOnce'] = async ({ act }) => ({
  status: 'acted',
  value: (await act()).value,
});

let deps: GeneratedMediaDeps;
const mocked = () => deps as unknown as Record<keyof GeneratedMediaDeps, ReturnType<typeof vi.fn>>;
const useOutput = (type: 'image' | 'video') =>
  mocked().formatGenerationResponse2.mockResolvedValue([normalizedWorkflow(type)]);

beforeEach(() => {
  deps = {
    addOnce: firstCall,
    getOrchestratorToken: vi.fn(async () => 'token'),
    getWorkflow: vi.fn(async () => ({ id: 'wf-1' })),
    formatGenerationResponse2: vi.fn(async () => [normalizedWorkflow('image')]),
    stageGenerationOutputImage: vi.fn(async () => staged),
    stageGenerationOutputVideo: vi.fn(async () => ({ ...staged, mimeType: 'video/mp4' })),
    addPostImage: vi.fn(async () => ({ id: 99 })),
    deleteStoredObject: vi.fn(async () => undefined),
  } as unknown as GeneratedMediaDeps;
  dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: USER_ID });
  dbMock.dbWrite.image.count.mockResolvedValue(0);
  dbMock.dbWrite.image.findFirst.mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('addGeneratedMedia', () => {
  it('adds the staged output to the post', async () => {
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: { id: 99 },
    });
    expect(deps.addPostImage).toHaveBeenCalledWith(
      expect.objectContaining({ url: STAGED_KEY, postId: POST_ID, serverMintedUrl: true })
    );
    expect(deps.deleteStoredObject).not.toHaveBeenCalled();
  });

  it("refuses another user's post before touching the orchestrator", async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: USER_ID + 1 });
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(deps.getWorkflow).not.toHaveBeenCalled();
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('refuses a missing post', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue(null);
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('refuses a post already at the image limit', async () => {
    dbMock.dbWrite.image.count.mockResolvedValue(20);
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(deps.stageGenerationOutputImage).not.toHaveBeenCalled();
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('deletes the staged video when it is refused, and throws', async () => {
    useOutput('video');
    mocked().addPostImage.mockRejectedValue(
      new GenerationVideoRefusal('video-limits', 'That video is too long to post.')
    );
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(deps.stageGenerationOutputVideo).toHaveBeenCalled();
    expect(deps.deleteStoredObject).toHaveBeenCalledWith(STAGED_KEY);
  });

  it('keeps the staged object when an Image row already points at it', async () => {
    mocked().addPostImage.mockRejectedValue(new TRPCError({ code: 'INTERNAL_SERVER_ERROR' }));
    dbMock.dbWrite.image.findFirst.mockResolvedValue({ id: 99 });
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toBeInstanceOf(TRPCError);
    expect(deps.deleteStoredObject).not.toHaveBeenCalled();
  });

  it('falls back and never attaches once the deadline passes', async () => {
    vi.useFakeTimers();
    mocked().stageGenerationOutputImage.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(staged)))
    );
    const result = addGeneratedMedia({ input, ctx, deps });
    await vi.advanceTimersByTimeAsync(GENERATED_MEDIA_DEADLINE_MS);
    await expect(result).resolves.toEqual({ status: 'fallback', cause: 'timeout' });
    expect(deps.addPostImage).not.toHaveBeenCalled();
    expect(deps.deleteStoredObject).toHaveBeenCalledWith(STAGED_KEY);
  });
});
