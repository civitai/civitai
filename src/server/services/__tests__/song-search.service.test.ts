import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { searchSongsSchema } from '~/server/schema/song-search.schema';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

/** A Meilisearch stand-in: records each search and answers the ids it was given. */
const h = vi.hoisted(() => ({
  hits: [] as number[],
  calls: [] as {
    index: string;
    query: string;
    options: { filter: string[]; sort: string[]; offset: number; limit: number };
  }[],
  reread: [] as Prisma.Sql[],
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchClient: {
    index: (index: string) => ({
      search: async (
        query: string,
        options: { filter: string[]; sort: string[]; offset: number; limit: number }
      ) => {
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
    user: viewer.user,
    ownerView: viewer.ownerView ?? !!viewer.user,
    servableLevels: viewer.servableLevels ?? allBrowsingLevelsFlag,
  });

beforeEach(() => {
  h.hits = [1, 2, 3];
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

  it.each([
    ['newest', ['sortAtUnix:desc']],
    ['mostPlayed', ['playCount:desc', 'sortAtUnix:desc']],
    ['mostLiked', ['likeCount:desc', 'sortAtUnix:desc']],
  ] as const)('sorts %s', async (sort, expected) => {
    await search(FLAG, { sort });
    expect(h.calls[0].options.sort).toEqual(expected);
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
    expect(h.reread[0].sql).toContain('needsReview');

    h.reread = [];
    await search({ user: { id: 99, isModerator: true } });
    expect(h.reread[0].sql).not.toContain('needsReview');
  });
});
