import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { searchSongsSchema } from '~/server/schema/song-search.schema';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

/** A Meilisearch stand-in: records each search and answers the ids it was given. */
const h = vi.hoisted(() => ({
  hits: [] as number[],
  calls: [] as { index: string; query: string; options: { filter: string[] } }[],
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchClient: {
    index: (index: string) => ({
      search: async (query: string, options: { filter: string[] }) => {
        h.calls.push({ index, query, options });
        return { hits: h.hits.map((id) => ({ id })) };
      },
    }),
  },
  withMeili: (_backend: string, fn: () => unknown) => fn(),
}));

import { searchSongs } from '~/server/services/song-search.service';

const OWNER = 7;
const input = searchSongsSchema.parse({ query: 'night drive' });
const search = (viewer: {
  music?: boolean;
  user?: { id: number; isModerator?: boolean };
  ownerView?: boolean;
}) =>
  searchSongs({
    input,
    features: { music: viewer.music },
    user: viewer.user,
    ownerView: viewer.ownerView ?? !!viewer.user,
    servableLevels: allBrowsingLevelsFlag,
  });

beforeEach(() => {
  h.hits = [1, 2, 3];
  h.calls = [];
  // The visibility re-read: every searched song is still visible.
  dbMock.dbRead.$queryRaw
    .mockReset()
    .mockImplementation((async (_s: TemplateStringsArray, ...v: unknown[]) =>
      h.hits.map((id) => ({ id, userId: OWNER }))) as never);
});

const userFilter = () => h.calls[0]?.options.filter.find((f) => f.startsWith('userId'));

describe('who gets songs from search', () => {
  it('a signed-out viewer without the music flag gets nothing, and nothing is searched', async () => {
    expect(await search({})).toEqual({ ids: [] });
    expect(h.calls).toEqual([]);
  });

  it('a signed-in viewer without the music flag gets only their own songs', async () => {
    const { ids } = await search({ user: { id: OWNER } });
    expect(h.calls).toHaveLength(1);
    expect(userFilter()).toBe(`userId = ${OWNER}`);
    expect(ids).toEqual([1, 2, 3]);
  });

  it('a key that cannot act as its owner, without the music flag, gets nothing', async () => {
    expect(await search({ user: { id: OWNER }, ownerView: false })).toEqual({ ids: [] });
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['a music flag holder', { music: true, user: { id: 99 } }],
    ['a signed-out music flag holder', { music: true }],
    ['a moderator without the flag', { user: { id: 99, isModerator: true } }],
  ])('%s searches every song', async (_name, viewer) => {
    await search(viewer);
    expect(h.calls[0].index).toBe('songs_v1');
    expect(userFilter()).toBeUndefined();
  });

  it('drops a song the viewer can no longer open', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation((async () => [
      { id: 1, userId: OWNER },
      { id: 3, userId: OWNER },
    ]) as never);
    dbMock.dbWrite.$queryRaw.mockReset().mockResolvedValue([] as never);
    const { ids } = await search({ music: true, user: { id: 99 } });
    expect(ids).toEqual([1, 3]);
  });
});
