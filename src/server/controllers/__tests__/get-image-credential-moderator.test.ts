import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ImageService from '~/server/services/image.service';
import type * as UserService from '~/server/services/user.service';
import '~/__tests__/mocks/db.mock';

const { image, blockedBy } = vi.hoisted(() => ({ image: vi.fn(), blockedBy: vi.fn() }));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImage: image,
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  amIBlockedByUser: blockedBy,
}));

const { getImageHandler } = await import('~/server/controllers/image.controller');

type HandlerCtx = Parameters<typeof getImageHandler>[0]['ctx'];
const UPLOADER = 7;
const STAFF = 5;

/**
 * image.get takes its moderator view from the credential (`actsAsModerator`), never from
 * `ctx.user.isModerator`: a moderator user on a credential that grants no moderator view gets a
 * plain user's image.
 */
async function get(subject?: unknown) {
  image.mockResolvedValueOnce({
    id: 1,
    postId: null,
    url: 'media-key',
    nsfwLevel: 1,
    metadata: null,
    user: { id: UPLOADER },
  });
  const ctx = {
    user: { id: STAFF, isModerator: true },
    subject,
    features: { canViewNsfw: true },
    req: { headers: { host: 'example.test' } },
    cache: null,
  } as unknown as HandlerCtx;
  return getImageHandler({ input: { id: 1 }, ctx }).catch((error: Error) => error);
}

beforeEach(() => {
  image.mockReset();
  blockedBy.mockReset();
  blockedBy.mockResolvedValue(true);
});

describe('getImageHandler reads moderator rights from the credential', () => {
  it('🔴 asks getImage for a non-moderator view on a scoped key', async () => {
    await get({ type: 'oauth' });
    expect(image).toHaveBeenCalledTimes(1);
    expect(image.mock.calls[0][0].isModerator).toBe(false);
  });

  it('asks for the moderator view on a session (control)', async () => {
    await get();
    expect(image).toHaveBeenCalledTimes(1);
    expect(image.mock.calls[0][0].isModerator).toBe(true);
  });

  it("🔴 applies the uploader's block to a moderator on a scoped key", async () => {
    const result = await get({ type: 'oauth' });
    expect(blockedBy).toHaveBeenCalledWith({ userId: STAFF, targetUserId: UPLOADER });
    expect(result).toBeInstanceOf(Error);
  });

  it('skips it for a moderator on a session (control)', async () => {
    const result = await get();
    expect(blockedBy).not.toHaveBeenCalled();
    expect(result).not.toBeInstanceOf(Error);
  });
});
