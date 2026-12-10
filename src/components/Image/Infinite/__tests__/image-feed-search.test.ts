import { describe, expect, it, vi } from 'vitest';
import {
  ignoredWhileSearching,
  searchModelVersionIds,
  searchResourceQuery,
  imageFeedUrlFromLegacySearch,
  parseModelVersionIds,
  searchPeriodChange,
  toSemanticImageSearchInput,
} from '~/components/Image/Infinite/image-feed-search';
import { ImageSort } from '~/server/common/enums';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';

const now = new Date('2026-11-11T15:42:00Z');

describe('toSemanticImageSearchInput', () => {
  it('narrows to the picked model versions, and sends nothing for none', () => {
    const base = { query: 'castle', filters: {}, browsingLevel: 1 };
    expect(
      toSemanticImageSearchInput({ ...base, modelVersionIds: [11, 12] }).modelVersionIds
    ).toEqual([11, 12]);
    expect(
      toSemanticImageSearchInput({ ...base, modelVersionIds: [] }).modelVersionIds
    ).toBeUndefined();
  });

  it('asks to leave out the viewer\'s own images only for "more like this"', () => {
    const base = { filters: {}, browsingLevel: 1, excludeOwn: true };
    expect(toSemanticImageSearchInput({ ...base, imageId: 6 }).excludeOwn).toBe(true);
    expect(
      toSemanticImageSearchInput({ ...base, imageId: 6, query: 'cat' }).excludeOwn
    ).toBeUndefined();
    expect(
      toSemanticImageSearchInput({ ...base, imageId: 6, excludeOwn: false }).excludeOwn
    ).toBeUndefined();
  });

  it('sends a preferred tag only for "more like this"', () => {
    const base = { filters: {}, browsingLevel: 1, preferTagId: 1676 };
    expect(toSemanticImageSearchInput({ ...base, imageId: 6 }).preferTagIds).toEqual([1676]);
    expect(
      toSemanticImageSearchInput({ ...base, imageId: 6, query: 'cat' }).preferTagIds
    ).toBeUndefined();
    expect(toSemanticImageSearchInput({ ...base, query: 'cat' }).preferTagIds).toBeUndefined();
  });

  // The server refuses steer texts with a query, so a ?query= left beside ?steer= must not send them.
  it('sends steer texts only for "more like this"', () => {
    const base = { filters: {}, browsingLevel: 1, steer: 'monochrome', steerNot: 'people' };
    expect(toSemanticImageSearchInput({ ...base, imageId: 6 })).toMatchObject({
      steerText: 'monochrome',
      steerNotText: 'people',
    });
    const withQuery = toSemanticImageSearchInput({ ...base, imageId: 6, query: 'cat' });
    expect([withQuery.steerText, withQuery.steerNotText]).toEqual([undefined, undefined]);
  });

  it('sends the filters the index can apply and never the ones it cannot', () => {
    const input = toSemanticImageSearchInput({
      query: 'castle',
      browsingLevel: 1,
      now,
      filters: {
        tags: [5],
        baseModels: ['Flux.1 D'],
        types: [MediaType.image],
        username: 'someone',
        userId: 7,
        period: MetricTimeframe.Week,
        fromPlatform: true,
        withMeta: true,
        tools: [9],
        techniques: [3],
        remixesOnly: true,
        followed: true,
      },
    });
    expect(input).toEqual({
      query: 'castle',
      browsingLevel: 1,
      tagIds: [5],
      excludedTagIds: undefined,
      baseModels: ['Flux.1 D'],
      types: [MediaType.image],
      usernames: ['someone'],
      userIds: [7],
      postedAfter: new Date('2026-11-04T15:00:00Z'),
      fromPlatform: true,
      withMeta: true,
      limit: 50,
    });
  });

  it('puts no date bound on all time', () => {
    const input = toSemanticImageSearchInput({
      query: 'castle',
      browsingLevel: 1,
      now,
      filters: { period: MetricTimeframe.AllTime },
    });
    expect(input.postedAfter).toBeUndefined();
  });

  it('searches for images like imageId while no query is set, in similarity order', () => {
    const input = toSemanticImageSearchInput({
      imageId: 42,
      browsingLevel: 1,
      sort: 'newest',
      filters: { baseModels: ['Pony'] },
    });
    expect(input).toMatchObject({ imageId: 42, baseModels: ['Pony'] });
    expect(input.query).toBeUndefined();
    expect(input.sort).toBeUndefined();
  });

  it('lets a query replace imageId', () => {
    const input = toSemanticImageSearchInput({
      query: 'castle',
      imageId: 42,
      browsingLevel: 1,
      filters: {},
    });
    expect(input).toMatchObject({ query: 'castle' });
    expect(input.imageId).toBeUndefined();
  });
});

describe('searchPeriodChange', () => {
  const { AllTime, Week, Month } = MetricTimeframe;
  const start = { searching: true, wasSearching: false };
  const idle = { searching: false, wasSearching: false };

  it('starts a search over all time and keeps the feed period to give back', () => {
    expect(searchPeriodChange({ ...start, period: Week, savedPeriod: undefined })).toEqual({
      write: AllTime,
      savedPeriod: Week,
    });
    expect(searchPeriodChange({ ...start, period: AllTime, savedPeriod: undefined })).toBeNull();
  });

  it('leaves a period picked during the search alone, across a reload too', () => {
    expect(
      searchPeriodChange({ searching: true, wasSearching: true, period: Month, savedPeriod: Week })
    ).toBeNull();
    expect(searchPeriodChange({ ...start, period: Month, savedPeriod: Week })).toBeNull();
  });

  it('gives the feed its period back without a search, unless one was picked meanwhile', () => {
    const clear = { searching: false, wasSearching: true };
    expect(searchPeriodChange({ ...clear, period: AllTime, savedPeriod: Week })).toEqual({
      write: Week,
      savedPeriod: undefined,
    });
    // A later visit after leaving the feed mid-search.
    expect(searchPeriodChange({ ...idle, period: AllTime, savedPeriod: Week })).toEqual({
      write: Week,
      savedPeriod: undefined,
    });
    expect(searchPeriodChange({ ...clear, period: Month, savedPeriod: Week })).toEqual({
      savedPeriod: undefined,
    });
    expect(searchPeriodChange({ ...idle, period: Week, savedPeriod: undefined })).toBeNull();
  });
});

describe('ignoredWhileSearching', () => {
  it('names the switched-on filters the search will not apply', () => {
    expect(
      ignoredWhileSearching({
        tools: [9],
        withMeta: false,
        followed: true,
        baseModels: ['SDXL 1.0'],
      })
    ).toEqual(['tools', 'followed']);
    expect(ignoredWhileSearching({ newCreators: true })).toEqual(['newCreators']);
  });

  // A model page's "view all images" link: the index knows the version, never the model.
  it("names the feed's model version only when resource search is off, and its model always", () => {
    const linked = { modelId: 4, modelVersionId: 7 };
    expect(ignoredWhileSearching(linked)).toEqual(['modelId', 'modelVersionId']);
    expect(ignoredWhileSearching(linked, { resources: true })).toEqual(['modelId']);
  });
});

describe('searchResourceQuery', () => {
  const query = { query: 'cat', modelVersionId: '7', modelVersionIds: '11,12' };

  it("keeps the feed's version in its own param while it stays picked", () => {
    expect(searchResourceQuery(query, [7, 11], 7)).toEqual({
      query: 'cat',
      modelVersionId: '7',
      modelVersionIds: '11',
    });
  });

  it("drops the feed's version when it is removed, so the cleared feed does not keep it", () => {
    expect(searchResourceQuery(query, [11, 12], 7)).toMatchObject({
      modelVersionId: undefined,
      modelVersionIds: '11,12',
    });
    expect(searchResourceQuery(query, [], 7)).toMatchObject({
      modelVersionId: undefined,
      modelVersionIds: undefined,
    });
  });

  it('writes picks to modelVersionIds when the feed has no version', () => {
    expect(searchResourceQuery({ query: 'cat' }, [11], undefined)).toMatchObject({
      modelVersionId: undefined,
      modelVersionIds: '11',
    });
  });
});

describe('searchModelVersionIds', () => {
  it("carries the feed's model version into the search, ahead of the picked ones", () => {
    expect(searchModelVersionIds('11,12', 7)).toEqual([7, 11, 12]);
    expect(searchModelVersionIds(undefined, 7)).toEqual([7]);
    expect(searchModelVersionIds('7,11', '7')).toEqual([7, 11]);
  });

  it('keeps the feed version when the picked ones fill the cap', () => {
    const many = Array.from({ length: 20 }, (_, i) => i + 100).join(',');
    const ids = searchModelVersionIds(many, 7);
    expect(ids).toHaveLength(20);
    expect(ids[0]).toBe(7);
  });
});

describe('imageFeedUrlFromLegacySearch', () => {
  const parse = (url: string) => new URL(url, 'https://x');
  const tagIdsByName: Record<string, number> = { dragon: 12, castle: 40 };
  const resolveTags = vi.fn(async (names: string[]) =>
    names.filter((name) => tagIdsByName[name]).map((name) => ({ id: tagIdsByName[name], name }))
  );

  it('carries the query, user, base model and tags to the feed, dropping the sort', async () => {
    const url = parse(
      await imageFeedUrlFromLegacySearch(
        {
          query: 'red  dragon ',
          users: 'someone',
          baseModel: ['SDXL 1.0', 'Pony'],
          tags: ['dragon', 'castle'],
          sortBy: 'images_v6:stats.reactionCountAllTime:desc',
        },
        resolveTags
      )
    );
    expect(url.pathname).toBe('/images');
    expect(url.searchParams.get('query')).toBe('red dragon');
    expect(url.searchParams.get('username')).toBe('someone');
    expect(url.searchParams.getAll('baseModels')).toEqual(['SDXL 1.0', 'Pony']);
    expect(url.searchParams.getAll('tags')).toEqual(['12', '40']);
    expect(url.searchParams.has('sort')).toBe(false);
  });

  it('carries "more like this" to the feed, without a legacy sort', async () => {
    const url = parse(
      await imageFeedUrlFromLegacySearch(
        { similarTo: '42', sortBy: 'images_v6:createdAt:desc' },
        resolveTags
      )
    );
    expect(url.pathname).toBe('/images');
    expect(url.searchParams.get('similarTo')).toBe('42');
    expect(url.searchParams.has('sort')).toBe(false);
    expect(await imageFeedUrlFromLegacySearch({ similarTo: 'abc' }, resolveTags)).toBe('/images');
  });

  it('looks up at most 20 tag names', async () => {
    resolveTags.mockClear();
    const tags = Array.from({ length: 30 }, (_, i) => `tag${i}`);
    await imageFeedUrlFromLegacySearch({ query: 'x', tags }, resolveTags);
    expect(resolveTags.mock.calls[0][0]).toHaveLength(20);
  });

  it('keeps a legacy sort as the feed sort when there is no query', async () => {
    const sortOf = async (sortBy: string) =>
      parse(await imageFeedUrlFromLegacySearch({ sortBy }, resolveTags)).searchParams.get('sort');
    expect(await sortOf('images_v6:stats.reactionCountAllTime:desc')).toBe(ImageSort.MostReactions);
    expect(await sortOf('images_v6:createdAt:desc')).toBe(ImageSort.Newest);
    expect(await sortOf('images_v6:createdAt:asc')).toBe(ImageSort.Oldest);
    expect(await imageFeedUrlFromLegacySearch({}, resolveTags)).toBe('/images');
  });

  it('keeps a tag name that matches no tag as a word in the query, rather than dropping it', async () => {
    const url = parse(
      await imageFeedUrlFromLegacySearch({ query: 'red', tags: ['dragon', 'wyvern'] }, resolveTags)
    );
    expect(url.searchParams.get('query')).toBe('red wyvern');
    expect(url.searchParams.getAll('tags')).toEqual(['12']);
  });
});

// `?modelVersionIds=` is a link anyone can edit: only positive ids reach the search, each once, and
// no more than the search input takes.
describe('parseModelVersionIds', () => {
  it('reads a comma list or repeated params, keeping distinct positive ids', () => {
    expect(parseModelVersionIds('3,x,3,-1,4.5,8')).toEqual([3, 8]);
    expect(parseModelVersionIds(['5', '6'])).toEqual([5, 6]);
    expect(parseModelVersionIds(undefined)).toEqual([]);
  });

  it('keeps at most 20', () => {
    const many = Array.from({ length: 25 }, (_, i) => i + 1).join(',');
    expect(parseModelVersionIds(many)).toHaveLength(20);
  });
});
