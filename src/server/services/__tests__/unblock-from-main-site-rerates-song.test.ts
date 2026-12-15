import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * The main site's Unblock is delegated to the moderator app with a service token, so the app has no
 * moderator session to ask the main app's song re-rate with: the main site re-rates the lifted songs
 * itself once the delegation succeeds, as an approved appeal does.
 */

// The moderator app answers over HTTP; the client captures `fetch` when it is built.
const fetchStub = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
vi.stubGlobal('fetch', fetchStub);

const { moderateImageHandler } = await import('~/server/controllers/image.controller');

const SONG = 41;
const IMAGE = 42;
const ctx = { user: { id: 2, isModerator: true }, req: { headers: {} } } as never;
// The song re-rater the moderation registry registers at server start.
const rerateSong = vi.fn<(songId: number) => Promise<void>>(async () => undefined);
globalThis.__civitaiSongReRater = rerateSong;

beforeEach(() => {
  vi.clearAllMocks();
  fetchStub.mockImplementation(
    async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  );
  // Only the songs read finds a row; the unrated-rescan UPDATE matches none.
  dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
    strings.join('').includes("type = 'audio'") ? [{ id: SONG }] : []) as never);
});

describe('moderateImageHandler', () => {
  it('re-rates a song the moderator app unblocked', async () => {
    await moderateImageHandler({ input: { ids: [SONG], reviewAction: 'unblock' }, ctx });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(rerateSong).toHaveBeenCalledExactlyOnceWith(SONG);
  });

  it('still answers the unblock when the song re-rate throws', async () => {
    dbMock.dbWrite.$queryRaw.mockRejectedValueOnce(new Error('connection reset'));
    fetchStub.mockImplementation(
      async () => new Response(JSON.stringify({ ok: true, result: { restored: 1, kept: 0 } }))
    );
    await expect(
      moderateImageHandler({ input: { ids: [SONG], reviewAction: 'unblock' }, ctx })
    ).resolves.toEqual({ restored: 1, kept: 0 });
  });

  it('recomputes nothing for an unblocked image that is not a song', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
    await moderateImageHandler({ input: { ids: [IMAGE], reviewAction: 'unblock' }, ctx });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(dbMock.dbWrite.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(rerateSong).not.toHaveBeenCalled();
  });

  it('re-rates nothing for a block', async () => {
    await moderateImageHandler({ input: { ids: [SONG], reviewAction: 'block' }, ctx });
    expect(rerateSong).not.toHaveBeenCalled();
  });

  it('re-rates nothing when the moderator app refuses the unblock', async () => {
    fetchStub.mockImplementation(
      async () => new Response(JSON.stringify({ message: 'withheld' }), { status: 403 })
    );
    await expect(
      moderateImageHandler({ input: { ids: [SONG], reviewAction: 'unblock' }, ctx })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(rerateSong).not.toHaveBeenCalled();
  });
});
