import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { rerateSongById } from '~/server/api-routes/mod/image/rerate-song';

// Moderator-only is the wrapper's: moderator-route-wrappers.ledger.test.ts pins every mod route to one.

const SONG = 77;
const imageRow = dbMock.dbWrite.image.findUnique as unknown as ReturnType<typeof vi.fn>;
const rerate = vi.fn<(songId: number) => Promise<void>>(async () => undefined);

beforeEach(() => {
  vi.clearAllMocks();
  imageRow.mockResolvedValue({ type: 'audio' });
});

describe('/api/mod/image/rerate-song', () => {
  it('re-rates a song', async () => {
    await rerateSongById(SONG, rerate);
    expect(imageRow).toHaveBeenCalledWith(expect.objectContaining({ where: { id: SONG } }));
    expect(rerate).toHaveBeenCalledExactlyOnceWith(SONG);
  });

  it('refuses an image that is not a song', async () => {
    imageRow.mockResolvedValue({ type: 'image' });
    await expect(rerateSongById(SONG, rerate)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(rerate).not.toHaveBeenCalled();
  });

  it('answers not found for an image that does not exist', async () => {
    imageRow.mockResolvedValue(null);
    await expect(rerateSongById(SONG, rerate)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(rerate).not.toHaveBeenCalled();
  });
});
