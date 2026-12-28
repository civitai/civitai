import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import {
  IdempotencyUnavailableError,
  type IdempotencyClaim,
} from '~/server/services/idempotency-key.service';
import {
  isReusablePublishedImage,
  publishWorkflowOutputOnce,
} from '~/server/services/blocks/block-publish-output.service';

/** The claim/store/release contract of `claimIdempotencyKey`, held in memory. */
function memoryKeys() {
  const rows = new Map<string, string>();
  const claim = async (key: string): Promise<IdempotencyClaim> => {
    const held = rows.get(key);
    const store = async (value: string) => void rows.set(key, value);
    if (held === undefined) {
      rows.set(key, 'pending');
      return { status: 'claimed', store, release: async () => void rows.delete(key) };
    }
    if (held === 'pending') return { status: 'pending', store, release: async () => undefined };
    return { status: 'done', result: held, store, release: async () => undefined };
  };
  return { rows, claim };
}

function minter() {
  let next = 100;
  const minted: number[] = [];
  return {
    minted,
    mint: async () => {
      const imageId = next++;
      minted.push(imageId);
      return { imageId };
    },
  };
}

const output = { userId: 7, workflowId: 'wf-1', outputIndex: 0 };

describe('publishWorkflowOutputOnce', () => {
  it('returns the first image to a repeat publish of the same output', async () => {
    const keys = memoryKeys();
    const { mint, minted } = minter();
    const deps = { claim: keys.claim, isUsable: async () => true };

    const first = await publishWorkflowOutputOnce({ ...output, mint }, deps);
    const repeat = await publishWorkflowOutputOnce({ ...output, mint }, deps);

    expect(repeat.imageId).toBe(first.imageId);
    expect(minted).toEqual([first.imageId]);
  });

  it('keys on the viewer, the workflow and the output position', async () => {
    const keys = memoryKeys();
    const { mint, minted } = minter();
    const deps = { claim: keys.claim, isUsable: async () => true };

    await publishWorkflowOutputOnce({ ...output, mint }, deps);
    await publishWorkflowOutputOnce({ ...output, outputIndex: 1, mint }, deps);
    await publishWorkflowOutputOnce({ ...output, workflowId: 'wf-2', mint }, deps);
    await publishWorkflowOutputOnce({ ...output, userId: 8, mint }, deps);

    expect(minted).toHaveLength(4);
  });

  it('mints again when the first image is gone or Blocked, and repeats get the new one', async () => {
    const keys = memoryKeys();
    const { mint, minted } = minter();
    const unusable = new Set<number>();
    const deps = { claim: keys.claim, isUsable: async (id: number) => !unusable.has(id) };

    const first = await publishWorkflowOutputOnce({ ...output, mint }, deps);
    unusable.add(first.imageId);
    const second = await publishWorkflowOutputOnce({ ...output, mint }, deps);
    const third = await publishWorkflowOutputOnce({ ...output, mint }, deps);

    expect(second.imageId).not.toBe(first.imageId);
    expect(third.imageId).toBe(second.imageId);
    expect(minted).toEqual([first.imageId, second.imageId]);
  });

  it('refuses, retryably, while the same output is being published, and mints nothing', async () => {
    const keys = memoryKeys();
    const { mint, minted } = minter();
    keys.rows.set('7:wf-1:0', 'pending');

    const error = await publishWorkflowOutputOnce(
      { ...output, mint },
      { claim: keys.claim, isUsable: async () => true }
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe('CONFLICT');
    expect(minted).toEqual([]);
  });

  it('frees the claim when minting fails, so a retry publishes', async () => {
    const keys = memoryKeys();
    const { mint, minted } = minter();
    const deps = { claim: keys.claim, isUsable: async () => true };
    const failing = async (): Promise<{ imageId: number }> => {
      throw new Error('fetch failed');
    };

    await expect(publishWorkflowOutputOnce({ ...output, mint: failing }, deps)).rejects.toThrow(
      'fetch failed'
    );
    const retry = await publishWorkflowOutputOnce({ ...output, mint }, deps);

    expect(minted).toEqual([retry.imageId]);
  });

  it('still returns the minted image when its id cannot be recorded', async () => {
    const { mint, minted } = minter();
    const claim = async (): Promise<IdempotencyClaim> => ({
      status: 'claimed',
      store: async () => {
        throw new Error('store down');
      },
      release: async () => undefined,
    });

    const result = await publishWorkflowOutputOnce(
      { ...output, mint },
      { claim, isUsable: async () => true }
    );

    expect(minted).toEqual([result.imageId]);
  });

  it('mints nothing when the key store is unavailable', async () => {
    const { mint, minted } = minter();
    const claim = async (): Promise<IdempotencyClaim> => {
      throw new IdempotencyUnavailableError('block-publish-output', true, new Error('42P01'));
    };

    await expect(
      publishWorkflowOutputOnce({ ...output, mint }, { claim, isUsable: async () => true })
    ).rejects.toThrow('Publishing is unavailable');
    expect(minted).toEqual([]);
  });
});

describe('isReusablePublishedImage', () => {
  const clean = { ingestion: 'Scanned', nsfwLevel: 1, blockedFor: null, postId: null };

  it('reuses an unposted image that is scanned or still being scanned', () => {
    expect(isReusablePublishedImage(clean)).toBe(true);
    expect(isReusablePublishedImage({ ...clean, ingestion: 'Pending', nsfwLevel: 0 })).toBe(true);
  });

  it('does not reuse an image that is gone, blocked, failed its scan, or already in a post', () => {
    expect(isReusablePublishedImage(undefined)).toBe(false);
    expect(isReusablePublishedImage({ ...clean, ingestion: 'Blocked' })).toBe(false);
    expect(isReusablePublishedImage({ ...clean, nsfwLevel: NsfwLevel.Blocked })).toBe(false);
    expect(isReusablePublishedImage({ ...clean, blockedFor: 'tos' })).toBe(false);
    expect(isReusablePublishedImage({ ...clean, ingestion: 'Error' })).toBe(false);
    expect(isReusablePublishedImage({ ...clean, ingestion: 'NotFound' })).toBe(false);
    // A block can post a published image only while it has no post.
    expect(isReusablePublishedImage({ ...clean, postId: 12 })).toBe(false);
  });
});
