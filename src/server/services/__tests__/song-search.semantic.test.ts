import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { searchSongsSchema } from '~/server/schema/song-search.schema';
import type { CandidateSource } from '~/server/services/semantic-search-client';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

/** Meilisearch, the query guard and the visibility re-read, each answering what a test sets. */
const h = vi.hoisted(() => ({
  textHits: [] as number[],
  meili: [] as { query: string; options: Record<string, unknown> }[],
  prelude: undefined as unknown,
  preludeArgs: [] as unknown[],
  visible: undefined as number[] | undefined,
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchClient: {
    index: () => ({
      search: async (query: string, options: Record<string, unknown>) => {
        h.meili.push({ query, options });
        return { hits: h.textHits.map((id) => ({ id })) };
      },
    }),
  },
  withMeili: (_backend: string, fn: () => unknown) => fn(),
}));

import { searchSongs } from '~/server/services/song-search.service';

const noneHidden = { hiddenUsers: [], blockedUsers: [], blockedByUsers: [] };
const allowed = (browsingLevel: number) => ({
  browsingLevel,
  hidden: { ...noneHidden, blockedUsers: [{ id: 99 }] },
  refusalOf: async () => false,
});

/**
 * A search-service stand-in: answers `ids` in blocks and records each filter and offset. It throws
 * past a few calls, so a pager that never stops fails instead of spinning on empty blocks.
 */
function semanticSource(ids: number[]) {
  const calls: Parameters<CandidateSource>[0][] = [];
  const source: CandidateSource = async (args) => {
    calls.push(args);
    if (calls.length > 20) throw new Error('the semantic pager did not stop');
    return { ids: ids.slice(args.offset, args.offset + args.limit) };
  };
  return { source, calls };
}

const input = searchSongsSchema.parse({ query: 'synthwave about driving', sort: 'relevance' });
const MOD = { id: 1, isModerator: true } as never;

function search(
  source: CandidateSource,
  over: Partial<typeof input> = {},
  viewer: {
    music?: boolean;
    semantic?: boolean;
    user?: never;
    servableLevels?: number;
    isGreen?: boolean;
    textOnly?: boolean;
  } = {}
) {
  return searchSongs({
    input: { ...input, ...over },
    features: { music: viewer.music ?? true, songSemanticSearch: viewer.semantic ?? true },
    user: viewer.user,
    ownerView: false,
    servableLevels: viewer.servableLevels ?? allBrowsingLevelsFlag,
    semanticSource: source,
    isGreen: viewer.isGreen,
    textOnly: viewer.textOnly,
    semanticPrelude: (async (args: unknown) => {
      h.preludeArgs.push(args);
      return h.prelude;
    }) as never,
  });
}

beforeEach(() => {
  h.textHits = [11, 12];
  h.meili = [];
  h.preludeArgs = [];
  h.prelude = allowed(NsfwLevel.PG | NsfwLevel.PG13);
  h.visible = undefined;
  // The visibility re-read: every song the tests use is visible unless a test says otherwise.
  dbMock.dbRead.$queryRaw
    .mockReset()
    .mockImplementation((async () =>
      (h.visible ?? [11, 12, 13, 14, 21, 22, 23]).map((id) => ({ id, userId: 5 }))) as never);
  // The image rows the text-only hits read their current level from.
  dbMock.dbRead.image.findMany.mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) =>
    args.where.id.in.map((id) => ({
      id,
      poi: false,
      minor: false,
      nsfwLevel: NsfwLevel.PG,
    }))) as never);
});

describe('relevance search with semantic matches', () => {
  it('ranks close text matches first, then semantic ones not already shown', async () => {
    const { source } = semanticSource([12, 21, 22]);
    const { ids } = await search(source);
    expect(ids).toEqual([11, 12, 21, 22]);
    // Close means every query word, in Meilisearch's own order.
    expect(h.meili[0].options).toMatchObject({ matchingStrategy: 'all' });
    expect(h.meili[0].options.sort).toBeUndefined();
  });

  it("searches semantically within the guard's level, the domain's, the genre and the period", async () => {
    const { source, calls } = semanticSource([21]);
    await search(
      source,
      { tagIds: [40], period: MetricTimeframe.Week },
      { servableLevels: NsfwLevel.PG }
    );
    const filter = calls[0].filter;
    expect(filter.gate).toEqual({ kind: 'level', nsfwLevels: [NsfwLevel.PG] });
    expect(filter.anyOf).toEqual({ tagIds: [40] });
    expect(filter.excludedUserIds).toEqual([99]);
  });

  it('bounds the period from the start of today, as the image feed and the text index do', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T15:00:00Z'));
    try {
      const { source, calls } = semanticSource([21]);
      await search(source, { period: MetricTimeframe.Week });
      expect(calls[0].filter.range).toEqual({ key: 'sortAt', gte: '2026-11-23T00:00:00.000Z' });
      await search(source, { period: MetricTimeframe.AllTime });
      expect(calls[1].filter.range).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads semantic matches no deeper than the blend, and serves nothing past it', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => 1000 + i);
    h.visible = many;
    const { source, calls } = semanticSource(many);
    await search(source, { limit: 100, cursor: 450 });
    const read = calls.reduce((n, c) => n + c.limit, 0);
    expect(read).toBeLessThanOrEqual(500);
    expect(calls.every((c) => c.offset + c.limit <= 500)).toBe(true);
    const searched = [calls.length, h.meili.length];
    expect(await search(source, { cursor: 500 })).toEqual({ ids: [] });
    // Past the blend's depth nothing is searched at all.
    expect([calls.length, h.meili.length]).toEqual(searched);
  });

  it('asks for no semantic matches when close text matches fill the page', async () => {
    h.textHits = [11, 12, 13, 14];
    const { source, calls } = semanticSource([21]);
    expect(await search(source, { limit: 3 })).toEqual({ ids: [11, 12, 13], nextCursor: 3 });
    expect(calls).toEqual([]);
  });

  it("hands the query guard the viewer's request: level, domain cap, green site and index", async () => {
    const { source } = semanticSource([21]);
    await search(
      source,
      { browsingLevel: NsfwLevel.PG13 },
      { servableLevels: NsfwLevel.PG | NsfwLevel.PG13, isGreen: true, user: MOD }
    );
    expect(h.preludeArgs[0]).toMatchObject({
      index: 'songs_semantic',
      query: input.query,
      requestedLevel: NsfwLevel.PG13,
      browsingLevelCap: NsfwLevel.PG | NsfwLevel.PG13,
      isGreen: true,
      user: MOD,
    });
  });

  it('a search-service outage keeps the text matches', async () => {
    const source: CandidateSource = async () => {
      throw new Error('Search service error (503)');
    };
    expect((await search(source)).ids).toEqual([11, 12]);
  });

  it('a refused query keeps its text matches and adds no semantic ones', async () => {
    h.prelude = { refusedBy: 'blocked' };
    const { source, calls } = semanticSource([21]);
    expect((await search(source)).ids).toEqual([11, 12]);
    expect(calls).toEqual([]);
  });

  it('a refused spelling correction drops the semantic matches', async () => {
    h.prelude = { ...allowed(NsfwLevel.PG), refusalOf: async () => 'blocked' };
    let calls = 0;
    const source: CandidateSource = async () => {
      if (++calls > 20) throw new Error('the semantic pager did not stop');
      return { ids: [21], correctedQuery: 'something else' };
    };
    expect((await search(source)).ids).toEqual([11, 12]);
  });

  it('drops a semantic match the viewer can no longer open', async () => {
    h.visible = [11, 12, 22];
    const { source } = semanticSource([21, 22]);
    expect((await search(source)).ids).toEqual([11, 12, 22]);
  });

  it('pages through the blend, and stops at its end', async () => {
    const { source } = semanticSource([21, 22, 23]);
    const first = await search(source, { limit: 3 });
    expect(first).toEqual({ ids: [11, 12, 21], nextCursor: 3 });
    const second = await search(source, { limit: 3, cursor: 3 });
    expect(second).toEqual({ ids: [22, 23], nextCursor: undefined });
  });

  // Owner-only search stays textual; the flag is the semantic rollout switch.
  it('stays textual with the flag off, for another sort, without a query, or owner-only', async () => {
    const { source, calls } = semanticSource([21]);
    await search(source, {}, { semantic: false });
    await search(source, { sort: 'newest' });
    await search(source, { query: '' });
    await search(source, {}, { music: false, user: { id: 5 } as never });
    expect(calls).toEqual([]);
    expect(h.meili[2].options.sort).toEqual(['sortAtUnix:desc']);
  });

  it('the text-only search never asks the semantic source, even with the flag on', async () => {
    const { source, calls } = semanticSource([21, 22]);
    const { ids } = await search(source, {}, { textOnly: true });
    expect(calls).toEqual([]);
    // Control: the text matches still come back.
    expect(ids).toEqual([11, 12]);
  });

  it('a moderator gets semantic matches without the music flag', async () => {
    const { source, calls } = semanticSource([21]);
    await search(source, {}, { music: false, user: MOD });
    expect(calls).toHaveLength(1);
  });
});
