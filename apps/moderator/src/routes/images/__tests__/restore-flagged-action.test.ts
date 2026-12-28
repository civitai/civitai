import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ImageModeration from '$lib/server/image-moderation.service';
import type * as HeldMedia from '$lib/server/held-media';

/** Every image queue posts to the same `[slug]` route, so the action itself refuses any other queue. */

const { restoreFromCsamQueue, holdsCsamReview } = vi.hoisted(() => ({
  restoreFromCsamQueue: vi.fn(),
  holdsCsamReview: vi.fn(),
}));

vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));
// Pulls in `$app/server`, which only resolves inside a SvelteKit build.
vi.mock('$lib/server/user-actions.service', () => ({ setImageFlag: vi.fn() }));
vi.mock('$lib/server/held-media', async (importOriginal) => ({
  ...(await importOriginal<typeof HeldMedia>()),
  holdsCsamReview,
}));
vi.mock('$lib/server/image-moderation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageModeration>()),
  restoreFromCsamQueue,
}));

const { actions } = await import('../[slug]/+page.server');
const { CsamRestoreRefusedError } = await import('$lib/server/image-moderation.service');

const restore = (
  slug: string,
  fields: Record<string, string> = { imageId: '52', version: '901' }
) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return actions.restoreFlagged({
    request: { formData: async () => form },
    locals: { user: { id: 7, roles: ['moderator:admin'] } },
    params: { slug },
  } as never);
};

beforeEach(() => {
  vi.resetAllMocks();
  holdsCsamReview.mockReturnValue(true);
});

describe('restoreFlagged', () => {
  it('restores one image as the acting moderator, at the version shown', async () => {
    expect(await restore('csam')).toEqual({ success: true, imageId: 52 });
    expect(restoreFromCsamQueue).toHaveBeenCalledWith({
      imageId: 52,
      version: '901',
      userId: 7,
      csamReview: true,
    });
  });

  it('refuses from any other queue', async () => {
    expect(await restore('minor')).toMatchObject({ status: 403 });
    expect(restoreFromCsamQueue).not.toHaveBeenCalled();
  });

  it('refuses a moderator without the review grant', async () => {
    holdsCsamReview.mockReturnValue(false);

    expect(await restore('csam')).toMatchObject({ status: 403 });
    expect(restoreFromCsamQueue).not.toHaveBeenCalled();
  });

  it.each([
    ['no version', { imageId: '52' }],
    ['more than one image', { imageId: '1,2', version: '901' }],
  ])('refuses %s', async (_, fields) => {
    expect(await restore('csam', fields as Record<string, string>)).toMatchObject({ status: 400 });
    expect(restoreFromCsamQueue).not.toHaveBeenCalled();
  });

  it('says why an image was not restored', async () => {
    restoreFromCsamQueue.mockRejectedValue(new CsamRestoreRefusedError(52, 'ownerReported'));

    expect(await restore('csam')).toMatchObject({
      status: 409,
      data: { imageId: 52, error: expect.stringContaining('owner') },
    });
  });
});
