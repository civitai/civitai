import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageSort, ImageSortHidden } from '~/server/common/enums';
import { encodeFeedCursor, isFeedCursor, parseFeedCursor } from '~/server/common/feed-cursor';
import { withHotSortGate, withoutHotSort } from '~/server/utils/image-hot-sort';
import { serveFromFeed } from '../feed-primary.service';
import type { FeedAnswer } from '../feed-shadow.service';
import { mapSearchInputToFeedQuery } from '../feed-shadow.service';
import type * as FliptClient from '~/server/flipt/client';

// The breaker and last-good cache are not what this file is about; with the flag off every call
// reaches the feed stub.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFliptSync: (key: string) =>
      key === 'feed-service-degrade' ? false : actual.isFliptSync(key as never),
  };
});

const base = { period: 'Week', browsingLevel: 31, limit: 100 };
const sortOf = (input: Record<string, unknown>) => {
  const mapping = mapSearchInputToFeedQuery(input, 'primary');
  if (!mapping.ok) throw new Error(mapping.reason);
  return new URLSearchParams(mapping.query);
};

describe('the Hot sort gate', () => {
  it('serves Most Reactions for a Hot request while the flag is off', () => {
    const gated = withHotSortGate({ ...base, sort: ImageSort.Hot }, { imageHotSort: false });
    expect(gated.sort).toBe(ImageSort.MostReactions);
    expect(sortOf(gated).get('sort')).toBe('reactions');
  });

  it('leaves Hot alone with the flag on, and every other sort either way', () => {
    const hot = { ...base, sort: ImageSort.Hot };
    expect(withHotSortGate(hot, { imageHotSort: true })).toBe(hot);
    const newest = { ...base, sort: ImageSort.Newest };
    expect(withHotSortGate(newest, {})).toBe(newest);
  });
});

describe('an input no reader orders by Hot', () => {
  it('becomes Most Reactions whatever the flag, and anything else passes as it is', () => {
    expect(withoutHotSort({ ...base, sort: ImageSort.Hot })).toEqual({
      ...base,
      sort: ImageSort.MostReactions,
    });
    const newest = { ...base, sort: ImageSort.Newest };
    expect(withoutHotSort(newest)).toBe(newest);
    // A raw tRPC input is not always an object.
    for (const raw of [undefined, null, 'Hot', 7]) expect(withoutHotSort(raw)).toBe(raw);
  });
});

describe('the feed query for Hot', () => {
  it('maps every sort the menu offers', () => {
    const hidden: string[] = Object.values(ImageSortHidden);
    const offered = Object.values(ImageSort).filter((sort) => !hidden.includes(sort));
    expect(offered).toContain(ImageSort.Hot);
    for (const sort of offered)
      expect(mapSearchInputToFeedQuery({ ...base, sort }, 'primary').ok, sort).toBe(true);
  });

  it('sends hot without a period', () => {
    const params = sortOf({ ...base, sort: ImageSort.Hot });
    expect(params.get('sort')).toBe('hot');
    expect(params.has('periodDays')).toBe(false);
    expect(sortOf({ ...base, sort: ImageSort.MostReactions }).get('periodDays')).toBe('7');
  });
});

describe('a feed cursor and its sort', () => {
  const hotCursor = encodeFeedCursor('201234567|99', 'hot');
  const reactionsCursor = encodeFeedCursor('1500|99', 'reactions');

  it('names the sort only for Hot, so every other cursor is unchanged', () => {
    expect(hotCursor).toBe('feed:hot:201234567:99');
    expect(reactionsCursor).toBe('feed:1500:99');
    expect(isFeedCursor(hotCursor)).toBe(true);
    expect(isFeedCursor(reactionsCursor)).toBe(true);
  });

  it('continues under the sort it was issued for', () => {
    expect(parseFeedCursor(hotCursor, 'hot')).toBe('201234567|99');
    expect(parseFeedCursor(reactionsCursor, 'reactions')).toBe('1500|99');
    expect(sortOf({ ...base, sort: ImageSort.Hot, cursor: hotCursor }).get('cursor')).toBe(
      '201234567|99'
    );
  });

  it('starts from the first page under the other sort, in both directions', () => {
    const hotAsReactions = sortOf({ ...base, sort: ImageSort.MostReactions, cursor: hotCursor });
    expect(hotAsReactions.has('cursor')).toBe(false);
    expect(hotAsReactions.has('offset')).toBe(false);
    const reactionsAsHot = sortOf({ ...base, sort: ImageSort.Hot, cursor: reactionsCursor });
    expect(reactionsAsHot.has('cursor')).toBe(false);
    expect(reactionsAsHot.has('offset')).toBe(false);
  });
});

describe('a Hot request the feed refuses', () => {
  const rows = (ids: number[]) => ids.map((id) => ({ id }));
  const hydrate = vi.fn(async (ids: number[]) => rows(ids));
  const ok = (ids: number[], nextCursor?: string): FeedAnswer => ({
    status: 200,
    ms: 1,
    ids,
    nextCursor,
  });
  const refusesHot = (page: FeedAnswer) =>
    vi.fn(
      async (query: string): Promise<FeedAnswer> =>
        new URLSearchParams(query).get('sort') === 'hot' ? { status: 400, ms: 1, ids: [] } : page
    );
  beforeEach(() => {
    hydrate.mockClear();
  });

  it('is asked once more as Most Reactions, from the first page, and says so', async () => {
    const fetchFeed = refusesHot(ok([3, 1, 2], '1500|2'));
    const served = await serveFromFeed(
      { ...base, sort: ImageSort.Hot, cursor: 'feed:hot:201234567:99' },
      { fetchFeed, hydrate }
    );
    expect(fetchFeed).toHaveBeenCalledTimes(2);
    const reask = new URLSearchParams(fetchFeed.mock.calls[1][0]);
    expect(reask.get('sort')).toBe('reactions');
    expect(reask.has('cursor')).toBe(false);
    if (!served.ok) throw new Error(served.reason);
    expect(served.page.data.map((row) => row.id)).toEqual([3, 1, 2]);
    expect(served.page.servedSort).toBe(ImageSort.MostReactions);
    expect(served.page.nextCursor).toBe('feed:1500:2');
  });

  it('continues the Most Reactions scroll an earlier re-ask started', async () => {
    const fetchFeed = refusesHot(ok([4, 5]));
    await serveFromFeed(
      { ...base, sort: ImageSort.Hot, cursor: 'feed:1500:2' },
      { fetchFeed, hydrate }
    );
    expect(new URLSearchParams(fetchFeed.mock.calls[1][0]).get('cursor')).toBe('1500|2');
  });

  // The Hot order lists ids only. What a viewer may see is decided by the same hydrate as every
  // other sort, so an id it does not return (held for review, unrated, blocked) is not served.
  it('serves only the ids the hydrate returns, in the Hot order', async () => {
    const answersHot = vi.fn(async (): Promise<FeedAnswer> => ok([3, 1, 2], '201234567|2'));
    const withoutHeld = vi.fn(async (ids: number[]) => rows(ids.filter((id) => id !== 1)));
    const hot = await serveFromFeed(
      { ...base, sort: ImageSort.Hot },
      { fetchFeed: answersHot, hydrate: withoutHeld }
    );
    expect(withoutHeld).toHaveBeenCalledWith([3, 1, 2]);
    if (!hot.ok) throw new Error(hot.reason);
    expect(hot.page.data.map((row) => row.id)).toEqual([3, 2]);
  });

  it('is not re-asked when the feed answers Hot, or when another sort is refused', async () => {
    const answersHot = vi.fn(async (): Promise<FeedAnswer> => ok([7], '201234567|7'));
    const hot = await serveFromFeed(
      { ...base, sort: ImageSort.Hot },
      { fetchFeed: answersHot, hydrate }
    );
    expect(answersHot).toHaveBeenCalledTimes(1);
    if (!hot.ok) throw new Error(hot.reason);
    expect(hot.page.servedSort).toBeUndefined();
    expect(hot.page.nextCursor).toBe('feed:hot:201234567:7');

    const refusesAll = vi.fn(async (): Promise<FeedAnswer> => ({ status: 400, ms: 1, ids: [] }));
    const newest = await serveFromFeed(
      { ...base, sort: ImageSort.Newest },
      { fetchFeed: refusesAll, hydrate }
    );
    expect(refusesAll).toHaveBeenCalledTimes(1);
    expect(newest).toEqual({ ok: false, reason: 'status:400' });
  });
});
