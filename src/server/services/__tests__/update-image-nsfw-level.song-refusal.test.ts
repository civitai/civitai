import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';

/**
 * A song is published only by its own scan. A moderator's rating locks the level, and a locked level
 * counts as reviewed, so the moderator branch refuses a song its scans have not reviewed yet, before
 * it writes, as the moderator app does. A reviewed song is rated (and locked) like any image, as a
 * moderator rates an article (the user's "same as articles" decision, PR #11931; it replaces the
 * refusal of every song from PR #10162): see update-image-nsfw-level.listing-rating.test.ts.
 */

const { updateImageNsfwLevel } = await import('../image.service');

beforeEach(() => {
  vi.clearAllMocks();
});

const rate = (ingestion: string, activity?: string) => {
  dbMock.dbWrite.image.findUnique.mockResolvedValue({
    type: 'audio',
    metadata: {},
    postId: 1,
    nsfwLevel: NsfwLevel.PG,
    ingestion,
    blockedFor: null,
  } as never);
  return updateImageNsfwLevel({
    id: 990000101,
    nsfwLevel: NsfwLevel.X,
    userId: 990000040,
    isModerator: true,
    activity,
  } as never);
};

describe("a moderator's rating of a song", () => {
  it.each(['Pending', 'Rescan', 'Error'])(
    'is refused while the song is %s, and nothing is written',
    async (ingestion) => {
      await expect(rate(ingestion)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('This song has not been reviewed yet'),
      });
    }
  );

  it('is refused for a Knights consensus even on a reviewed song', async () => {
    await expect(rate('Scanned', 'setNsfwLevelKono')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('A song is published only by its own scan'),
    });
  });
});
