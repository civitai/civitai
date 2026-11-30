import { NsfwLevel } from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import type { ProtectedContext } from '~/server/createContext';
import type * as AuditModule from '~/utils/metadata/audit';
import { GenerationVideoRefusal } from '~/server/services/generation-output-video';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  addGeneratedMedia,
  GENERATED_MEDIA_DEADLINE_MS,
  type GeneratedMediaDeps,
  getGeneratedMediaStatus,
} from '~/server/services/post-generated-media.service';

// The prompt audit's term lists are not this suite's subject: a test sets `audit.blockedFor` to
// make it refuse, and otherwise the real audit runs.
const audit = vi.hoisted(() => ({ blockedFor: [] as string[] }));
vi.mock('~/utils/metadata/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof AuditModule>();
  return {
    ...actual,
    auditPostImageMeta: (...args: Parameters<typeof actual.auditPostImageMeta>) =>
      audit.blockedFor.length
        ? { blockedFor: audit.blockedFor, success: false, softBlockedFor: [] }
        : actual.auditPostImageMeta(...args),
  };
});

const USER_ID = 7;
const POST_ID = 11;
const STAGED_KEY = 'staged-key-1';
const ctx = {
  user: { id: USER_ID },
  domain: 'blue',
  features: { canViewNsfw: true },
} as unknown as ProtectedContext;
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
    peekIdempotencyKey: vi.fn(async () => ({ status: 'none' })),
    getPostEditImage: vi.fn(async () => undefined),
  } as unknown as GeneratedMediaDeps;
  dbMock.dbWrite.post.findFirst.mockResolvedValue({ userId: USER_ID });
  dbMock.dbWrite.image.count.mockResolvedValue(0);
  dbMock.dbWrite.image.findFirst.mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  audit.blockedFor = [];
});

describe('addGeneratedMedia', () => {
  it('adds the staged output to the post', async () => {
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: { id: 99 },
    });
    expect(deps.stageGenerationOutputImage).toHaveBeenCalledTimes(1);
    expect(deps.addPostImage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: STAGED_KEY,
        postId: POST_ID,
        serverMintedUrl: true,
        postFromPrimary: true,
      })
    );
    expect(deps.deleteStoredObject).not.toHaveBeenCalled();
  });

  it("refuses another user's post before touching the orchestrator", async () => {
    dbMock.dbWrite.post.findFirst.mockResolvedValue({ userId: USER_ID + 1 });
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(deps.getWorkflow).not.toHaveBeenCalled();
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('refuses a missing post', async () => {
    dbMock.dbWrite.post.findFirst.mockResolvedValue(null);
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

  it('refuses an output whose prompt the audit blocks, before staging or adding it', async () => {
    audit.blockedFor = ['blocked-category'];
    await expect(addGeneratedMedia({ input, ctx, deps })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('blocked-category'),
    });
    expect(deps.stageGenerationOutputImage).not.toHaveBeenCalled();
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('falls back for a workflow the generator config does not know', async () => {
    const workflow = normalizedWorkflow('image');
    workflow.metadata.params.workflow = 'not-a-generator-workflow';
    mocked().formatGenerationResponse2.mockResolvedValue([workflow]);
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'fallback',
      cause: 'unsupported-workflow',
    });
    expect(deps.stageGenerationOutputImage).not.toHaveBeenCalled();
  });

  it('falls back when the step meta does not fit the image meta schema', async () => {
    const workflow = normalizedWorkflow('image');
    (workflow.steps[0].metadata.params as Record<string, unknown>).prompt = { not: 'a string' };
    mocked().formatGenerationResponse2.mockResolvedValue([workflow]);
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'fallback',
      cause: 'unsupported-meta',
    });
    expect(deps.stageGenerationOutputImage).not.toHaveBeenCalled();
  });

  it.each(['video-unverified', 'too-large'] as const)(
    'falls back when the video copy refuses with %s',
    async (reason) => {
      useOutput('video');
      mocked().stageGenerationOutputVideo.mockRejectedValue(
        new GenerationVideoRefusal(reason, 'refused')
      );
      await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
        status: 'fallback',
        cause: reason,
      });
      expect(deps.addPostImage).not.toHaveBeenCalled();
    }
  );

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

// A retry or a second tab sends the same ids: what the claim store says decides the answer.
describe('addGeneratedMedia repeats', () => {
  const withOutcome = (outcome: unknown, found?: unknown) => {
    deps.addOnce = (async ({ find }: { find: (r: string) => Promise<unknown> }) => {
      if (found === undefined) return outcome;
      const value = await find('99');
      return value ? { status: 'found', value } : outcome;
    }) as unknown as GeneratedMediaDeps['addOnce'];
  };

  it('returns the row a stored result still names, without copying again', async () => {
    mocked().getPostEditImage.mockResolvedValue({ image: { id: 99 } });
    withOutcome({ status: 'unavailable' }, true);
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: { id: 99 },
    });
    expect(deps.getPostEditImage).toHaveBeenCalledWith(
      expect.objectContaining({ imageId: 99, postId: POST_ID })
    );
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('does not copy again for a row still on the post that the editor would not serve', async () => {
    mocked().getPostEditImage.mockResolvedValue({ image: undefined });
    withOutcome({ status: 'unavailable' }, true);
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: undefined,
    });
    expect(deps.stageGenerationOutputImage).not.toHaveBeenCalled();
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('answers pending while another call holds the item', async () => {
    withOutcome({ status: 'pending' });
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({ status: 'pending' });
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });

  it('falls back when the claim store is unavailable', async () => {
    withOutcome({ status: 'unavailable' });
    await expect(addGeneratedMedia({ input, ctx, deps })).resolves.toEqual({
      status: 'fallback',
      cause: 'store-unavailable',
    });
    expect(deps.addPostImage).not.toHaveBeenCalled();
  });
});

describe('getGeneratedMediaStatus', () => {
  it.each(['none', 'pending'] as const)('passes %s through', async (status) => {
    mocked().peekIdempotencyKey.mockResolvedValue({ status });
    await expect(getGeneratedMediaStatus({ input, ctx, deps })).resolves.toEqual({ status });
    expect(deps.getPostEditImage).not.toHaveBeenCalled();
  });

  it('returns the added row while it is still on the post', async () => {
    mocked().peekIdempotencyKey.mockResolvedValue({ status: 'done', result: '99' });
    mocked().getPostEditImage.mockResolvedValue({ image: { id: 99 } });
    await expect(getGeneratedMediaStatus({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: { id: 99 },
    });
    expect(deps.peekIdempotencyKey).toHaveBeenCalledWith(
      'post-generated-media',
      `${USER_ID}:${POST_ID}:wf-1:b`
    );
  });

  it("reads the row with the request's view: no held image on a scoped key", async () => {
    mocked().peekIdempotencyKey.mockResolvedValue({ status: 'done', result: '99' });
    const scoped = { ...ctx, apiKeyId: 7, apiKeyType: 'User' } as unknown as ProtectedContext;
    await getGeneratedMediaStatus({ input, ctx: scoped, deps });
    expect(deps.getPostEditImage).toHaveBeenCalledWith(
      expect.objectContaining({
        imageId: 99,
        ownerSeesHeld: false,
        // No request host, so the request's cap is the public levels, not every level.
        servableLevels: publicBrowsingLevelsFlag,
      })
    );
    expect(publicBrowsingLevelsFlag).not.toBe(allBrowsingLevelsFlag);
    await getGeneratedMediaStatus({ input, ctx, deps });
    expect(deps.getPostEditImage).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerSeesHeld: true })
    );
  });

  it('answers added with no media for a row the editor would not serve', async () => {
    mocked().peekIdempotencyKey.mockResolvedValue({ status: 'done', result: '99' });
    mocked().getPostEditImage.mockResolvedValue({ image: undefined });
    await expect(getGeneratedMediaStatus({ input, ctx, deps })).resolves.toEqual({
      status: 'added',
      image: undefined,
    });
  });

  it('answers none once that row is gone, so the poller adds again', async () => {
    mocked().peekIdempotencyKey.mockResolvedValue({ status: 'done', result: '99' });
    await expect(getGeneratedMediaStatus({ input, ctx, deps })).resolves.toEqual({
      status: 'none',
    });
  });
});
