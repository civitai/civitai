import { TRPCError } from '@trpc/server';
import { describe, expect, it, vi } from 'vitest';
import { assertImageMediaVisible } from '~/server/utils/image-media-visibility';

const PLACER = 42;
const IMAGE_ID = 99;
const ROW = {
  id: IMAGE_ID,
  userId: 5150,
  nsfwLevel: 16,
  postId: 3,
  ingestion: 'Scanned',
  blockedFor: null,
};
const ctx = {
  user: { id: PLACER, isModerator: false },
  features: {},
  req: { headers: {} },
} as never;

const deps = ({ visible = true, media = true } = {}) => ({
  assertVisible: vi.fn(async (..._a: unknown[]) => {
    if (!visible) throw new TRPCError({ code: 'NOT_FOUND' });
    return ROW;
  }),
  canSeeMedia: vi.fn(async (..._a: unknown[]) => media),
});

describe('assertImageMediaVisible', () => {
  it('refuses an image the placer cannot open (unpublished, unscanned, blocked)', async () => {
    const d = deps({ visible: false });
    await expect(assertImageMediaVisible(ctx, IMAGE_ID, d as never)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(d.assertVisible).toHaveBeenCalledWith(
      expect.objectContaining({ id: IMAGE_ID, userId: PLACER, isModerator: false })
    );
  });

  it('refuses when the media check says no (rating above the domain cap, blocked media)', async () => {
    const d = deps({ media: false });
    await expect(assertImageMediaVisible(ctx, IMAGE_ID, d as never)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(d.canSeeMedia).toHaveBeenCalledWith(ctx, ROW);
  });

  it('asks as a moderator, songs included, for a moderator', async () => {
    const d = deps();
    const mod = { ...(ctx as object), user: { id: PLACER, isModerator: true } } as never;
    await assertImageMediaVisible(mod, IMAGE_ID, d as never);
    expect(d.assertVisible).toHaveBeenCalledWith(
      expect.objectContaining({ id: IMAGE_ID, isModerator: true, music: true })
    );
  });

  it('lets the placer through when they can open the image and see its media', async () => {
    await expect(assertImageMediaVisible(ctx, IMAGE_ID, deps() as never)).resolves.toBeUndefined();
  });
});
