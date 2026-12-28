import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as WriteService from '~/server/services/commentv3/write.service';

const m = vi.hoisted(() => ({
  insert: vi.fn(async () => ({ id: 300 })),
  blocklist: vi.fn(async () => undefined),
  blocked: vi.fn(async () => false),
  scan: vi.fn(),
  onCommentCreated: vi.fn(),
}));

vi.mock('~/server/services/commentv3/write.service', async (importOriginal) => ({
  ...(await importOriginal<typeof WriteService>()),
  insertComment: m.insert,
}));
// The block check runs for real; only the cached block lookup is faked.
vi.mock('~/server/services/user.service', () => ({ amIBlockedByUser: m.blocked }));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedCommentContent: m.blocklist,
}));
vi.mock('~/server/services/sticker.service', () => ({
  spendStickerUses: vi.fn(async () => new Map()),
  recordStickerUsage: vi.fn(),
}));
vi.mock('~/server/services/text-scan/scam-scan-queue', () => ({ queueScamScan: m.scan }));
vi.mock('~/server/events/points/hooks', () => ({ onCommentCreated: m.onCommentCreated }));

const { writeJudgeComment } = await import('~/server/services/commentv3/comment-write.service');

const JUDGE = 5;
const OWNER = 9;
beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.image.findUnique.mockResolvedValue({ userId: OWNER } as never);
  dbMock.dbWrite.$transaction.mockImplementation((async (cb: (tx: unknown) => unknown) =>
    cb({ $queryRawUnsafe: vi.fn(async () => []) })) as never);
});

describe('writeJudgeComment', () => {
  it('writes a new comment on the image after the text and block checks, with no points', async () => {
    await writeJudgeComment({ userId: JUDGE, imageId: 40, content: 'hi' });
    expect(m.blocklist).toHaveBeenCalledWith('hi', { isModerator: false });
    expect(m.blocked).toHaveBeenCalledWith({
      userId: JUDGE,
      targetUserId: OWNER,
      confirmOnPrimary: true,
    });
    expect(m.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: JUDGE, entityType: 'image', entityId: 40, content: 'hi' })
    );
    expect(m.scan).toHaveBeenCalledWith({ entityType: 'CommentV3', entityId: 300 });
    expect(m.onCommentCreated).not.toHaveBeenCalled();
  });

  it("adds 1 to the image's comment metric, as its delete takes 1 off", async () => {
    const emit = vi.fn(async () => undefined);
    await writeJudgeComment({ userId: JUDGE, imageId: 40, content: 'hi' }, emit);
    expect(emit.mock.calls).toEqual([
      [{ entityType: 'Image', metricType: 'Comment', entityId: 40, userId: JUDGE, amount: 1 }],
    ]);
  });

  // Throwing here made the challenge job count the review as failed and pay for it again.
  it('writes nothing, and does not throw, when the image owner blocked the judge', async () => {
    m.blocked.mockResolvedValueOnce(true);
    const emit = vi.fn(async () => undefined);
    await expect(
      writeJudgeComment({ userId: JUDGE, imageId: 40, content: 'hi' }, emit)
    ).resolves.toBe('blocked');
    expect(m.insert).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('still throws when the comment text is refused', async () => {
    m.blocklist.mockRejectedValueOnce(new Error('refused'));
    await expect(writeJudgeComment({ userId: JUDGE, imageId: 40, content: 'hi' })).rejects.toThrow(
      'refused'
    );
    expect(m.insert).not.toHaveBeenCalled();
  });
});
