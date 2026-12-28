import { describe, expect, it, vi } from 'vitest';
import { ImageSort } from '~/server/common/enums';
import {
  feedHydrateQuery,
  hydrateWithReadRescue,
  reasonLabel,
  serveFromFeed,
  topUpFeedPage,
} from '../feed-primary.service';
import type { FeedAnswer } from '../feed-shadow.service';

const base = { sort: 'Most Reactions', period: 'Week', browsingLevel: 31, limit: 100 };
const answer = (ids: number[], extra: Partial<FeedAnswer> = {}): FeedAnswer => ({
  status: 200,
  ms: 7,
  ids,
  ...extra,
});
const rows = (ids: number[]) => ids.map((id) => ({ id, url: `u${id}` }));

describe('serveFromFeed', () => {
  it('keeps the feed order, drops what hydration filtered out and hands back a feed cursor', async () => {
    const hydrate = vi.fn(async (ids: number[]) => rows(ids.filter((id) => id !== 5).reverse()));
    const fetchFeed = vi.fn(async () =>
      answer([9, 5, 2], { nextCursor: '17808|2', route: 'tag-walk' })
    );
    const r = await serveFromFeed(base, { fetchFeed, hydrate });
    expect(r.ok && r.page.data.map((d) => d.id)).toEqual([9, 2]);
    expect(r.ok && r.page.nextCursor).toBe('feed:17808:2');
    expect(r.ok && r.page.route).toBe('tag-walk');
    expect(hydrate).toHaveBeenCalledWith([9, 5, 2]);
    expect(new URLSearchParams(fetchFeed.mock.calls[0]?.[0] as string).get('sort')).toBe(
      'reactions'
    );
  });

  it('serves an empty page as end of feed without hydrating', async () => {
    const hydrate = vi.fn(async () => []);
    const r = await serveFromFeed(base, { fetchFeed: async () => answer([]), hydrate });
    expect(r).toEqual({
      ok: true,
      page: { data: [], nextCursor: undefined, feedMs: 7, route: undefined },
    });
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('falls back with a reason when the shape, the call or the status is not servable', async () => {
    const hydrate = async () => [];
    expect(
      await serveFromFeed(
        { ...base, followed: true, currentUserId: 9 },
        { fetchFeed: async () => answer([1]), hydrate }
      )
    ).toEqual({
      ok: false,
      reason: 'flag:followed',
    });
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    expect(
      await serveFromFeed(base, { fetchFeed: async () => Promise.reject(timeout), hydrate })
    ).toEqual({
      ok: false,
      reason: 'timeout',
    });
    expect(
      await serveFromFeed(base, { fetchFeed: async () => answer([], { status: 503 }), hydrate })
    ).toEqual({
      ok: false,
      reason: 'status:503',
    });
  });
});

describe('serveFromFeed follow feeds', () => {
  it('serves an empty follow list as an empty page without asking the feed', async () => {
    const fetchFeed = vi.fn(async () => answer([1]));
    const r = await serveFromFeed(
      { ...base, followed: true, followedUserIds: [] },
      { fetchFeed, hydrate: async () => rows([1]) }
    );
    expect(r).toEqual({ ok: true, page: { data: [], nextCursor: undefined, feedMs: 0 } });
    expect(fetchFeed).not.toHaveBeenCalled();
  });
});

describe('serveFromFeed hub feeds', () => {
  const sources = {
    userIds: [7],
    modelVersionIds: [],
    collectionIds: [],
    tagGroups: [],
    excluded: { userIds: [], modelVersionIds: [], tagGroups: [] },
  };

  it('serves a hub that resolves to nothing as an empty page without asking the feed', async () => {
    const fetchFeed = vi.fn(async () => answer([1]));
    const r = await serveFromFeed(
      { ...base, hubId: 12, hubSources: null },
      { fetchFeed, hydrate: async () => rows([1]) }
    );
    expect(r).toEqual({ ok: true, page: { data: [], nextCursor: undefined, feedMs: 0 } });
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it('asks the feed for the hub sources, never for the open feed', async () => {
    const fetchFeed = vi.fn(async () => answer([4], { route: 'union-walk' }));
    const r = await serveFromFeed(
      { ...base, hubId: 12, hubSources: sources },
      { fetchFeed, hydrate: async (ids) => rows(ids) }
    );
    expect(r.ok && r.page.data.map((d) => d.id)).toEqual([4]);
    expect(new URLSearchParams(fetchFeed.mock.calls[0]?.[0] as string).get('anyUserIds')).toBe('7');
  });

  it('refuses an answer that did not take the hub sources', async () => {
    // A feed release from before the any-of sources drops the parameters it does not know and
    // answers the same request with the open feed.
    const hydrate = vi.fn(async (ids: number[]) => rows(ids));
    for (const route of ['sortat-walk', undefined]) {
      const r = await serveFromFeed(
        { ...base, hubId: 12, hubSources: sources },
        { fetchFeed: async () => answer([4, 5], { route }), hydrate }
      );
      expect(r).toEqual({ ok: false, reason: 'hub:route' });
    }
    expect(hydrate).not.toHaveBeenCalled();
    const empty = await serveFromFeed(
      { ...base, hubId: 12, hubSources: sources },
      { fetchFeed: async () => answer([], { route: 'empty' }), hydrate }
    );
    expect(empty.ok).toBe(true);
  });

  it('falls back when the hub was not resolved', async () => {
    const fetchFeed = vi.fn(async () => answer([1]));
    const r = await serveFromFeed({ ...base, hubId: 12 }, { fetchFeed, hydrate: async () => [] });
    expect(r).toEqual({ ok: false, reason: 'input:hubId' });
    expect(fetchFeed).not.toHaveBeenCalled();
  });
});

describe('reasonLabel', () => {
  it('keeps the fixed reasons and collapses the ones that carry request text', () => {
    expect(reasonLabel('flag:followed')).toBe('flag:followed');
    expect(reasonLabel('hydrate:empty')).toBe('hydrate:empty');
    expect(reasonLabel('offset>20000')).toBe('offset>20000');
    expect(reasonLabel('sort:Random')).toBe('sort');
    expect(reasonLabel('types:image,foo')).toBe('types');
  });
});

describe('feedHydrateQuery', () => {
  it('keeps the request filters and drops paging, period and the model scope in favour of the ids', () => {
    const q = feedHydrateQuery(
      {
        ...base,
        tags: [7],
        modelId: 3,
        modelVersionId: 4,
        cursor: 'feed:1:2',
        skip: 40,
        offset: 400,
        entry: 99,
        limit: 40,
      },
      [9, 5, 2]
    );
    expect(q).toEqual({
      sort: base.sort,
      period: 'AllTime',
      browsingLevel: 31,
      tags: [7],
      ids: [9, 5, 2],
      limit: 3,
      throwOnStatementTimeout: true,
    });
    for (const k of ['cursor', 'skip', 'offset', 'entry']) expect(k in q).toBe(false);
  });

  it('drops the hub: the feed applied it, and the database path refuses one', () => {
    const q = feedHydrateQuery(
      { ...base, hubId: 12, hubExcludedSources: [{ type: 'User', targetId: 7 }], tags: [7] },
      [9]
    );
    expect('hubId' in q).toBe(false);
    expect('hubExcludedSources' in q).toBe(false);
    expect(q.tags).toEqual([7]);
  });
});

describe('serveFromFeed hydration outcomes', () => {
  it('treats a page of ids that hydrates to nothing as a failed hydration, not an empty feed', async () => {
    const r = await serveFromFeed(base, {
      fetchFeed: async () => answer([4, 8]),
      hydrate: async () => [],
    });
    expect(r).toEqual({ ok: false, reason: 'hydrate:empty' });
  });
});

// #317: a hub's held images are dropped after hydrate, inside the same step, so a page the hold
// empties still carries the feed's cursor past it.
describe('serveFromFeed hold', () => {
  const fetchFeed = async () => answer([9, 5, 2], { nextCursor: '17|2' });

  it('serves only the rows the hold keeps, in the feed order', async () => {
    const hold = vi.fn(async (loaded: { id: number }[]) => loaded.filter((r) => r.id !== 5));
    const r = await serveFromFeed(base, { fetchFeed, hydrate: async (ids) => rows(ids), hold });
    expect(hold).toHaveBeenCalledWith(rows([9, 5, 2]));
    expect(r.ok && r.page.data.map((d) => d.id)).toEqual([9, 2]);
    expect(r.ok && r.page.nextCursor).toBe('feed:17:2');
  });

  it('steps past a page the hold empties on the feed cursor', async () => {
    const r = await serveFromFeed(base, {
      fetchFeed,
      hydrate: async (ids) => rows(ids),
      hold: async () => [],
    });
    expect(r).toEqual({ ok: false, reason: 'hydrate:empty', nextCursor: 'feed:17:2' });
  });

  it('fails the page when the hold throws, never serving it unheld', async () => {
    const r = await serveFromFeed(base, {
      fetchFeed,
      hydrate: async (ids) => rows(ids),
      hold: async () => Promise.reject(new Error('hold failed')),
    });
    expect(r).toEqual({ ok: false, reason: 'hydrate:error' });
  });
});

describe('hydrateWithReadRescue', () => {
  const rowsOn = (byTarget: Record<string, number[]>) =>
    vi.fn(async (q: { dbTarget?: string }) =>
      (byTarget[q.dbTarget ?? ''] ?? []).map((id) => ({ id }))
    );

  it('retries an empty DataPacket page on the read replica', async () => {
    const load = rowsOn({ datapacket: [], read: [1, 2] });
    const onRescue = vi.fn();
    const rows = await hydrateWithReadRescue({ dbTarget: 'datapacket' }, load, onRescue);
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[1][0]).toEqual({ dbTarget: 'read' });
    expect(onRescue).toHaveBeenCalledWith('rescued');
  });

  it('reports a page empty on both as still empty', async () => {
    const onRescue = vi.fn();
    const rows = await hydrateWithReadRescue(
      { dbTarget: 'datapacket' },
      rowsOn({ datapacket: [], read: [] }),
      onRescue
    );
    expect(rows).toEqual([]);
    expect(onRescue).toHaveBeenCalledWith('still-empty');
  });

  it('leaves a page with rows, or any other target, to its single read', async () => {
    const withRows = rowsOn({ datapacket: [3] });
    expect((await hydrateWithReadRescue({ dbTarget: 'datapacket' }, withRows)).length).toBe(1);
    expect(withRows).toHaveBeenCalledTimes(1);
    const onRead = rowsOn({ read: [] });
    expect(await hydrateWithReadRescue({ dbTarget: 'read' }, onRead)).toEqual([]);
    expect(onRead).toHaveBeenCalledTimes(1);
  });
});

// hq:feed_service_exclude_19zf: the feed picks a CivitaiOfficial follower's Followed page with
// shipped trees in it and the hydrate drops them. Ids 30-33 stand for trees.
describe('topUpFeedPage', () => {
  const pages: Record<string, FeedAnswer> = {
    '': answer([30, 31], { nextCursor: '1700000000000|31' }),
    '1700000000000|31': answer([12, 32], { nextCursor: '1700000000000|32' }),
    '1700000000000|32': answer([11, 33], { nextCursor: '1700000000000|33' }),
    '1700000000000|33': answer([10], { nextCursor: '1700000000000|10' }),
  };
  const run = (limit: number, feed = pages) => {
    const asked: string[] = [];
    const deps = {
      fetchFeed: async (query: string) => {
        const at = new URLSearchParams(query).get('cursor') ?? '';
        asked.push(at);
        return feed[at] ?? answer([], { status: 503 });
      },
      hydrate: async (ids: number[]) => rows(ids.filter((id) => id < 30)),
      topUp: true as const,
    };
    const served = topUpFeedPage(
      limit,
      undefined as unknown,
      (cursor) => serveFromFeed({ ...base, limit, cursor }, deps),
      3
    );
    return served.then((result) => ({ result, asked }));
  };

  it('makes the page up from the next pages, at most three feed calls', async () => {
    const { result, asked } = await run(2);
    expect(asked).toEqual(['', '1700000000000|31', '1700000000000|32']);
    expect(result).toMatchObject({
      ok: true,
      page: { data: rows([12, 11]), nextCursor: 'feed:1700000000000:33' },
    });
  });

  it('answers the short page at the cap, with the last call cursor', async () => {
    const { result, asked } = await run(3);
    expect(asked).toHaveLength(3);
    expect(result).toMatchObject({
      ok: true,
      page: { data: rows([12, 11]), nextCursor: 'feed:1700000000000:33' },
    });
  });

  it('keeps an emptied page a hydrate:empty when the top-up after it fails', async () => {
    const failing = { '': answer([30], { nextCursor: '1700000000000|30' }) };
    const { result, asked } = await run(2, failing);
    expect(asked).toEqual(['', '1700000000000|30']);
    expect(result).toEqual({
      ok: false,
      reason: 'hydrate:empty',
      nextCursor: 'feed:1700000000000:30',
    });
  });

  it('answers the gathered rows on the failed call cursor when a later top-up fails', async () => {
    const failsThird = {
      '': answer([30], { nextCursor: '1700000000000|30' }),
      '1700000000000|30': answer([12], { nextCursor: '1700000000000|12' }),
    };
    const { result, asked } = await run(2, failsThird);
    expect(asked).toEqual(['', '1700000000000|30', '1700000000000|12']);
    expect(result).toMatchObject({
      ok: true,
      page: { data: rows([12]), nextCursor: 'feed:1700000000000:12' },
    });
  });

  it.each([{ stale: true as const }, { servedSort: ImageSort.MostReactions as const }])(
    'drops a %o page mid-scroll and answers the gathered rows on its cursor',
    async (mark) => {
      const page = (data: number[], nextCursor: string) => ({
        ok: true as const,
        page: { data, nextCursor, feedMs: 5 },
      });
      const answers = [
        page([1], 'c1'),
        { ...page([99], 'c2'), page: { ...page([99], 'c2').page, ...mark } },
      ];
      const asked: unknown[] = [];
      const result = await topUpFeedPage(
        2,
        'c0',
        async (cursor) => {
          asked.push(cursor);
          return answers[asked.length - 1];
        },
        3
      );
      expect(asked).toEqual(['c0', 'c1']);
      expect(result).toEqual({
        ok: true,
        page: { data: [1], nextCursor: 'c1', feedMs: 5, route: undefined },
      });
    }
  );

  // The caller falls back to the DB on a failed first call; it must not read as an emptied page.
  it('passes a failed first call through unchanged', async () => {
    const { result, asked } = await run(2, {});
    expect(asked).toEqual(['']);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ reason: 'hydrate:empty' });
  });

  it.each([{ stale: true as const }, { servedSort: ImageSort.MostReactions as const }])(
    'passes a %o first page through unchanged',
    async (mark) => {
      const first = {
        ok: true as const,
        page: { data: [1], nextCursor: 'c1', feedMs: 5, ...mark },
      };
      const asked: unknown[] = [];
      const result = await topUpFeedPage(
        2,
        'c0',
        async (cursor) => {
          asked.push(cursor);
          return first;
        },
        3
      );
      expect(asked).toEqual(['c0']);
      expect(result).toBe(first);
    }
  );

  it('answers hydrate:empty with the cursor when every call was emptied', async () => {
    const allTrees = {
      '': answer([30], { nextCursor: '1700000000000|30' }),
      '1700000000000|30': answer([31], { nextCursor: '1700000000000|31' }),
      '1700000000000|31': answer([32], { nextCursor: '1700000000000|32' }),
    };
    const { result } = await run(2, allTrees);
    expect(result).toEqual({
      ok: false,
      reason: 'hydrate:empty',
      nextCursor: 'feed:1700000000000:32',
    });
  });
});
