import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { searchSongsSchema } from '~/server/schema/song-search.schema';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';

/** A Meilisearch stand-in: records each search and answers the ids it was given. */
const h = vi.hoisted(() => ({
  hits: [] as number[],
  /** The stored document per id; a bare `{ id }` when absent. */
  docs: {} as Record<number, Record<string, unknown>>,
  calls: [] as {
    index: string;
    query: string;
    options: {
      filter: string[];
      sort: string[];
      offset: number;
      limit: number;
      attributesToRetrieve: string[];
    };
  }[],
  reread: [] as Prisma.Sql[],
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchClient: {
    index: (index: string) => ({
      search: async (query: string, options: (typeof h.calls)[number]['options']) => {
        h.calls.push({ index, query, options });
        return { hits: h.hits.map((id) => h.docs[id] ?? { id }) };
      },
    }),
  },
  withMeili: (_backend: string, fn: () => unknown) => fn(),
}));

import { searchSongs } from '~/server/services/song-search.service';

const OWNER = 7;
const input = searchSongsSchema.parse({ query: 'night drive' });
const search = (
  viewer: {
    music?: boolean;
    user?: { id: number; isModerator?: boolean };
    ownerView?: boolean;
    servableLevels?: number;
  },
  over: Partial<typeof input> = {}
) =>
  searchSongs({
    input: { ...input, ...over },
    features: { music: viewer.music },
    user: viewer.user as SessionUser | undefined,
    ownerView: viewer.ownerView ?? !!viewer.user,
    servableLevels: viewer.servableLevels ?? allBrowsingLevelsFlag,
  });

beforeEach(() => {
  h.hits = [1, 2, 3];
  h.docs = {};
  h.calls = [];
  // The visibility re-read: every searched song is still visible. Its statement is kept.
  h.reread = [];
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    h.reread.push(Prisma.sql(strings, ...values));
    return h.hits.map((id) => ({ id, userId: OWNER }));
  }) as never);
});

const userFilter = () => h.calls[0]?.options.filter.find((f) => f.startsWith('userId'));

// Who may see songs: docs/features/music.md (`songsHiddenSql` / `canSeeSongs`).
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

describe('the songs query', () => {
  const FLAG = { music: true, user: { id: 99 } };

  it('passes the sort asked for through to the index', async () => {
    await search(FLAG, { sort: 'mostPlayed' });
    expect(h.calls[0].options.sort).toEqual(['playCount:desc', 'sortAtUnix:desc']);
  });

  it('filters to the genre tags asked for', async () => {
    await search(FLAG, { tagIds: [5, 6] });
    expect(h.calls[0].options.filter).toContain('tagIds IN [5,6]');
  });

  it("keeps to the viewer's level within the domain's", async () => {
    const PG13 = NsfwLevel.PG | NsfwLevel.PG13;
    await search(
      { ...FLAG, servableLevels: PG13 },
      { browsingLevel: NsfwLevel.PG13 | NsfwLevel.X }
    );
    expect(h.calls[0].options.filter).toContain(`nsfwLevel IN [${NsfwLevel.PG13}]`);
  });

  it('keeps to the period asked for, from the start of today as the image feed does', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T15:00:00Z'), toFake: ['Date'] });
    try {
      await search(FLAG, { period: MetricTimeframe.Week });
      expect(h.calls[0].options.filter).toContain(
        `sortAtUnix >= ${Date.parse('2026-11-23T00:00:00Z')}`
      );
      await search(FLAG, { period: MetricTimeframe.AllTime });
      expect(h.calls[1].options.filter.some((f) => f.startsWith('sortAtUnix'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pages by offset, and stops when no more match', async () => {
    h.hits = [1, 2, 3];
    const first = await search(FLAG, { limit: 2 });
    expect(h.calls[0].options).toMatchObject({ offset: 0, limit: 3 });
    expect(first).toEqual({ ids: [1, 2], nextCursor: 2 });

    h.hits = [3];
    const second = await search(FLAG, { limit: 2, cursor: 2 });
    expect(h.calls[1].options.offset).toBe(2);
    expect(second.nextCursor).toBeUndefined();
  });

  it('re-reads as the owner for their own songs, and as staff for a moderator', async () => {
    await search({ user: { id: OWNER } });
    expect(h.reread[0].values).toContain(OWNER);
    // The review-hold clause is the one staff skip: present for the owner, absent for a moderator.
    expect(h.reread[0].sql).toContain('"needsReview" IS NULL');

    h.reread = [];
    await search({ user: { id: 99, isModerator: true } });
    expect(h.reread[0].sql).not.toContain('"needsReview" IS NULL');
  });
});

// The top search bar's dropdown: `image.searchSongsAsYouType` (docs/features/music.md).
describe('text-only search for the search bar', () => {
  const FLAG = { music: true, user: { id: 99 } };
  const song = (id: number) => ({
    id,
    title: `Song ${id}`,
    user: { id: OWNER, username: 'composer' },
    duration: 180,
    nsfwLevel: NsfwLevel.PG,
    tagIds: [40],
    lyrics: 'every word of the song',
    genre: 'Synthwave',
  });
  const textOnly = (
    viewer: Parameters<typeof search>[0],
    songCovers?: (ids: number[]) => Promise<{ songId: number; id: number; url: string }[]>
  ) =>
    searchSongs({
      input: { ...input, sort: 'relevance' },
      textOnly: true,
      features: { music: viewer.music, songSemanticSearch: true },
      user: viewer.user as SessionUser | undefined,
      ownerView: viewer.ownerView ?? !!viewer.user,
      servableLevels: allBrowsingLevelsFlag,
      songCovers: songCovers as never,
    });

  // The image rows behind the hits: the level a song carries now, which can trail in the index.
  let rowLevels: Record<number, number> = {};
  beforeEach(() => {
    h.docs = { 1: song(1), 2: song(2), 3: song(3) };
    rowLevels = {};
    dbMock.dbRead.image.findMany.mockImplementation((async (args: {
      where: { id: { in: number[] } };
    }) =>
      args.where.id.in.map((id) => ({
        id,
        poi: false,
        minor: false,
        nsfwLevel: rowLevels[id] ?? NsfwLevel.PG,
      }))) as never);
  });

  it("drops a song re-rated above the viewer's levels, though its index document still says PG", async () => {
    rowLevels = { 2: NsfwLevel.R };
    const { hits } = await searchSongs({
      input: { ...input, sort: 'relevance', browsingLevel: NsfwLevel.PG },
      textOnly: true,
      features: { music: true, songSemanticSearch: true },
      user: undefined,
      ownerView: false,
      servableLevels: allBrowsingLevelsFlag,
    });
    // Control: the songs still rated PG stay.
    expect(hits?.map((hit) => hit.id)).toEqual([1, 3]);
  });

  it('returns each visible song with what the dropdown row shows, and never its lyrics', async () => {
    const { hits } = await textOnly(FLAG);
    expect(hits?.map((hit) => hit.id)).toEqual([1, 2, 3]);
    expect(hits?.[0]).toMatchObject({
      title: 'Song 1',
      user: { id: OWNER, username: 'composer' },
      duration: 180,
      nsfwLevel: NsfwLevel.PG,
      tagIds: [40],
    });
    expect(JSON.stringify(hits)).not.toContain('every word of the song');
    expect(h.calls[0].options.attributesToRetrieve).not.toContain('lyrics');
  });

  it('leaves out a song the visibility re-read drops', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation((async () => [
      { id: 1, userId: OWNER },
      { id: 3, userId: OWNER },
    ]) as never);
    const { hits } = await textOnly(FLAG);
    expect(hits?.map((hit) => hit.id)).toEqual([1, 3]);
  });

  it('gives a signed-out viewer without the music flag no hits, and searches nothing', async () => {
    expect((await textOnly({})).hits ?? []).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("attaches each song's player cover for a music viewer, and asks only for visible songs", async () => {
    dbMock.dbRead.$queryRaw.mockImplementation((async () => [
      { id: 1, userId: OWNER },
      { id: 2, userId: OWNER },
    ]) as never);
    const songCovers = vi.fn(async (ids: number[]) =>
      ids.filter((id) => id === 2).map((songId) => ({ songId, id: 500, url: 'cover-url' }))
    );
    const { hits } = await textOnly(FLAG, songCovers);
    expect(songCovers).toHaveBeenCalledWith([1, 2]);
    expect(hits?.find((hit) => hit.id === 2)?.cover).toMatchObject({ id: 500, url: 'cover-url' });
    expect(hits?.find((hit) => hit.id === 1)?.cover).toBeUndefined();
  });

  // The bar's hidden-preferences filter hides POI and minor images by these flags.
  it("carries each song's poi and minor flags, from the image row", async () => {
    dbMock.dbRead.image.findMany.mockResolvedValueOnce([
      { id: 1, poi: false, minor: true, nsfwLevel: NsfwLevel.PG },
      { id: 2, poi: true, minor: false, nsfwLevel: NsfwLevel.PG },
      { id: 3, poi: false, minor: false, nsfwLevel: NsfwLevel.PG },
    ] as never);
    const { hits } = await textOnly(FLAG);
    expect(hits?.map(({ id, poi, minor }) => ({ id, poi, minor }))).toEqual([
      { id: 1, poi: false, minor: true },
      { id: 2, poi: true, minor: false },
      { id: 3, poi: false, minor: false },
    ]);
  });

  // The player-cover read throws without the music flag (post.service.ts getSongCoversForPlayer).
  it('an owner without the music flag gets their songs without covers, never the cover read', async () => {
    const songCovers = vi.fn(async () => {
      throw new Error('Songs are not available');
    });
    const { hits } = await textOnly({ user: { id: OWNER } }, songCovers);
    expect(hits?.map((hit) => hit.id)).toEqual([1, 2, 3]);
    expect(songCovers).not.toHaveBeenCalled();
  });
});
