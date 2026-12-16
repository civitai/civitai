import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as ImageService from '~/server/services/image.service';
import type * as PromClient from '~/server/prom/client';
import type * as SystemCache from '~/server/services/system-cache';
import type * as UserPreferences from '~/server/services/user-preferences.service';
import type * as BlocklistService from '~/server/services/blocklist.service';
import type * as Audit from '~/utils/metadata/audit';
import type { SemanticImageSearchInput } from '~/server/schema/semantic-image-search.schema';
import type { SessionUser } from '~/types/session';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { blockedNSFW } from '@civitai/mod-utils/prompt-audit/lists';

// Qdrant's payload lags Postgres: an image blocked, unpublished, made private or re-rated a moment
// ago can still be a candidate. These tests pin that the search only ever returns what the
// image fetch path returns, and that the fetch path keeps every visibility filter for an id list.
import { describeSemanticAuditContract } from './semantic-audit.harness';

const h = vi.hoisted(() => {
  return {
    recordAudit: vi.fn(),
    queryWithTimeout: vi.fn(),
    fakeGetAllImages: undefined as
      | undefined
      | ((input: { ids: number[]; include?: string[] }) => unknown),
    stripBenignPhrases: vi.fn(async (text: string) => text),
    includesInappropriate:
      vi.fn<(input: { prompt?: string }, nsfw?: boolean) => 'minor' | 'poi' | false>(),
    includesPoi: vi.fn<(prompt?: string) => string | false>(),
    includesMinor: vi.fn<(prompt?: string) => boolean>(),
    isFlipt: vi.fn<(flag: string) => Promise<boolean>>(),
    evalBoolean: vi.fn<() => { enabled: unknown }>(),
    fliptClient: null as null | { evaluateBoolean: () => { enabled: unknown } },
  };
});

vi.mock('~/server/services/semantic-search-audit.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordSemanticAudit: h.recordAudit,
  recordRefusedSemanticAudit: h.recordAudit,
}));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  stripBenignPhrases: h.stripBenignPhrases,
}));
vi.mock('~/utils/metadata/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof Audit>()),
  includesInappropriate: h.includesInappropriate,
  includesPoi: h.includesPoi,
  includesMinor: h.includesMinor,
}));

vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  registerCounter: () => ({ inc: vi.fn() }),
}));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  queryWithTimeout: h.queryWithTimeout,
}));
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTags: vi.fn().mockResolvedValue({ emptyResult: false }),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: h.isFlipt,
  ensureFliptInitialized: async () => undefined,
  getFliptClientSync: () => h.fliptClient,
}));
vi.mock('~/server/services/image.service', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageService>();
  return {
    ...actual,
    getAllImages: (input: Parameters<typeof actual.getAllImages>[0]) =>
      h.fakeGetAllImages
        ? h.fakeGetAllImages(input as { ids: number[] })
        : actual.getAllImages(input),
  };
});
vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserPreferences>()),
  getAllHiddenForUser: vi.fn().mockResolvedValue({
    hiddenUsers: [{ id: 901 }],
    blockedUsers: [{ id: 902 }],
    blockedByUsers: [{ id: 903 }],
    hiddenTags: [
      { id: 801, hidden: true },
      { id: 802, hidden: false },
    ],
    hiddenImages: [{ id: 109 }, { id: 110, tagId: 801 }, { id: 111, tagId: 802 }],
  }),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getBlockedBrowsingTags: vi.fn().mockResolvedValue([{ id: 601, name: 'not browsable' }]),
  getBrowsingSettingAddons: vi.fn().mockResolvedValue([
    {
      type: 'some',
      nsfwLevels: [1],
      disablePoi: true,
      disableMinor: true,
      excludedTagIds: [701],
    },
  ]),
}));

import {
  searchSemanticImages,
  searchSimilarImages,
} from '~/server/services/semantic-image-search.service';

/** A session's views (`credentialViews`); the narrow-key cases pass their own after it. */
const SESSION_VIEWS = { asModerator: true, asOwner: true };
import { anchorBrowsingLevel } from '~/server/services/semantic-query-guard';
import { semanticImageCsamFlaggedText } from '~/server/services/semantic-image-flags.sql';
import { getBrowsingSettingAddons } from '~/server/services/system-cache';
import type { CandidateSource } from '~/server/services/semantic-search-client';

const VIEWER = { id: 500, isModerator: false } as SessionUser;
const PG = 1;

const ANCHOR = 1;
const input = (over: Partial<SemanticImageSearchInput> = {}) =>
  ({ imageId: ANCHOR, browsingLevel: PG, limit: 50, ...over } as SemanticImageSearchInput);

/** A Qdrant stand-in that serves a fixed ranking and records how often it was asked. */
function rankedSource(ranking: number[]) {
  const calls: Parameters<CandidateSource>[0][] = [];
  const source: CandidateSource = async (args) => {
    const { offset, limit } = args;
    calls.push(args);
    return { ids: ranking.slice(offset, offset + limit) };
  };
  return { source, calls };
}

/** The image fetch path's verdict: rows for visible ids only, in its own (id) order. */
function visibleOnly(visible: Set<number>) {
  return async ({ ids }: { ids: number[] }) => ({
    items: ids
      .filter((id) => id === ANCHOR || visible.has(id))
      .sort((a, b) => b - a)
      .map((id) => ({ id })),
    nextCursor: undefined,
  });
}

beforeEach(() => {
  installFakeCacheRedis();
  h.fakeGetAllImages = undefined;
  h.queryWithTimeout.mockReset().mockRejectedValue(new Error('stop here'));
  h.stripBenignPhrases.mockReset().mockImplementation(async (text: string) => text);
  h.includesInappropriate.mockReset().mockReturnValue(false);
  h.includesPoi.mockReset().mockReturnValue(false);
  h.includesMinor.mockReset().mockReturnValue(false);
  h.isFlipt.mockReset().mockResolvedValue(false);
  h.evalBoolean.mockReset().mockReturnValue({ enabled: false });
  h.fliptClient = { evaluateBoolean: () => h.evalBoolean() };
  dbMock.dbRead.$queryRaw.mockReset().mockResolvedValue([] as never);
});

it('includes creator pictures only for searches that request them', async () => {
  const picture = { id: 900, url: 'creator-avatar', nsfwLevel: PG };
  h.fakeGetAllImages = async ({ ids, include }) => ({
    items: ids.map((id) => ({
      id,
      user: { id: 50, profilePicture: include?.includes('profilePictures') ? picture : null },
    })),
  });
  const { source } = rankedSource([101]);
  const search = (includeProfilePictures?: boolean) =>
    searchSemanticImages({
      input: input({ includeProfilePictures }),
      user: VIEWER,
      candidateSource: source,
    });

  const plain = await search();
  const withPictures = await search(true);
  expect(plain.items[0].user.profilePicture).toBeNull();
  expect(withPictures.items[0].user.profilePicture).toEqual(picture);
  expect(plain.items.map(({ id }) => id)).toEqual(withPictures.items.map(({ id }) => id));
});

describe('a stale index cannot surface a hidden image', () => {
  // The index still holds all of these; Postgres says only the first, third and last are visible.
  const BLOCKED = 102;
  const UNPUBLISHED_POST = 104;
  const PRIVATE_POST = 105;
  const ABOVE_BROWSING_LEVEL = 106;
  const BLOCKED_CREATOR = 107;
  const ranking = [
    101,
    BLOCKED,
    103,
    UNPUBLISHED_POST,
    PRIVATE_POST,
    ABOVE_BROWSING_LEVEL,
    BLOCKED_CREATOR,
    108,
  ];

  it('returns only what hydration returned, in the index order', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([101, 103, 108]));
    const { source } = rankedSource(ranking);

    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: 1 }),
      user: VIEWER,
      candidateSource: source,
    });

    expect(items.map((x) => x.id)).toEqual([101, 103, 108]);
  });

  it('fills a page from further candidates when hydration drops most of them', async () => {
    // Every fourth candidate is visible.
    const long = Array.from({ length: 40 }, (_, i) => 1000 + i);
    const visible = new Set(long.filter((_, i) => i % 4 === 0));
    h.fakeGetAllImages = visibleOnly(visible);
    const { source, calls } = rankedSource(long);

    const first = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 3 }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(first.items.map((x) => x.id)).toEqual([1000, 1004, 1008]);
    expect(calls.length).toBeLessThanOrEqual(3);

    const second = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 3, cursor: first.nextCursor }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(second.items.map((x) => x.id)).toEqual([1012, 1016, 1020]);
  });

  it('resumes after the last candidate shown when a page fills mid-batch', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([11, 12, 13, 14, 15]));
    const { source } = rankedSource([11, 12, 13, 14, 15]);

    const first = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 2 }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(first.items.map((x) => x.id)).toEqual([11, 12]);

    const second = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 2, cursor: first.nextCursor }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(second.items.map((x) => x.id)).toEqual([13, 14]);
  });

  it('ends paging when the index runs out', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([101, 103]));
    const { source } = rankedSource([101, 102, 103]);
    const page = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 10 }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(page.items.map((x) => x.id)).toEqual([101, 103]);
    expect(page.nextCursor).toBeUndefined();
  });

  it("the image page's Similar tab: 8 at most, counted under the similar-tab source", async () => {
    const { semanticSearchCandidateCache } = await import(
      '~/server/metrics/semantic-search.metrics'
    );
    const counter = semanticSearchCandidateCache();
    counter.reset();
    const ids = Array.from({ length: 12 }, (_, i) => 20 + i);
    h.fakeGetAllImages = visibleOnly(new Set(ids));
    const { source } = rankedSource(ids);

    const items = await searchSimilarImages({
      ...SESSION_VIEWS,
      imageId: 20,
      browsingLevel: PG,
      user: VIEWER,
      candidateSource: source,
    });

    expect(items.map((x) => x.id)).toEqual([21, 22, 23, 24, 25, 26, 27, 28]);
    const series = (await counter.get()).values.map((v) => [v.labels.index, v.labels.source]);
    expect(series).toEqual([['images', 'similar-tab']]);
  });

  it('never returns the source image of "more like this"', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([5, 6, 7]));
    const { source } = rankedSource([5, 6, 7]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: 6 }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([5, 7]);
  });

  it('leaves the viewer\'s own images out of "more like this" when asked, but still finds the source', async () => {
    const asked: { ids: number[]; excludedUserIds?: number[] }[] = [];
    h.fakeGetAllImages = async (args) => {
      asked.push(args as { ids: number[]; excludedUserIds?: number[] });
      return visibleOnly(new Set([5, 6, 7]))(args as { ids: number[] });
    };
    const { source } = rankedSource([5, 6, 7]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: 6, excludeOwn: true }),
      user: VIEWER,
      candidateSource: source,
    });
    const anchorCheck = asked.find((call) => call.ids.length === 1 && call.ids[0] === 6);
    const results = asked.find((call) => call.ids.includes(5));
    expect(anchorCheck).toBeDefined();
    expect(anchorCheck?.excludedUserIds ?? []).not.toContain(VIEWER.id);
    expect(results?.excludedUserIds).toContain(VIEWER.id);
  });

  // The image query has no per-viewer hidden-image filter, so this one is the search's own job.
  it('drops images the viewer hid, and those hidden through a tag they still hide', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([108, 109, 110, 111]));
    const { source } = rankedSource([108, 109, 110, 111]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input(),
      user: VIEWER,
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([108, 111]);
  });

  it('refuses "more like this" from an image the viewer cannot see', async () => {
    h.fakeGetAllImages = async () => ({ items: [], nextCursor: undefined });
    const { source, calls } = rankedSource([5, 7]);
    await expect(
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: input({ imageId: 6 }),
        user: VIEWER,
        candidateSource: source,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(calls).toEqual([]);
  });
});

describe("the Similar tab's cache metric", () => {
  it("counts the request's candidate blocks under the source it names", async () => {
    const { semanticSearchCandidateCache } = await import(
      '~/server/metrics/semantic-search.metrics'
    );
    const count = async (source: string) => {
      const { values } = await semanticSearchCandidateCache().get();
      return values
        .filter((v) => v.labels.index === 'images' && v.labels.source === source)
        .reduce((sum, v) => sum + v.value, 0);
    };
    const before = { similar: await count('similar-tab'), other: await count('other') };
    h.fakeGetAllImages = visibleOnly(new Set([101, 102]));
    const { source } = rankedSource([101, 102]);

    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ source: 'similar-tab' }),
      user: VIEWER,
      candidateSource: source,
    });

    expect(await count('similar-tab')).toBe(before.similar + 1);
    expect(await count('other')).toBe(before.other);
  });
});

describe('the CSAM-flag rule', () => {
  const FLAGGED_IMAGE = 202;
  const FLAGGED_IMAGE_2 = 204;
  const FLAGGED = new Set([FLAGGED_IMAGE, FLAGGED_IMAGE_2]);

  /** Postgres answering the flag query: the flagged ids among those it was asked about. */
  function heldQuery() {
    const asked: { ids: number[]; rule: string; statement: string }[] = [];
    dbMock.dbRead.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ids: number[],
      rule: { sql: string }
    ) => {
      // The statement as Postgres would get it, with the rule spliced in and the ids as $1.
      const statement = strings[0] + '$1' + strings[1] + rule.sql + strings[2];
      asked.push({ ids, rule: rule.sql, statement: statement.replace(/\s+/g, ' ') });
      return ids.filter((id) => FLAGGED.has(id)).map((id) => ({ id }));
    }) as never);
    return asked;
  }

  it('drops CSAM-flagged images from the results, for every viewer, moderators included', async () => {
    for (const user of [VIEWER, { id: 501, isModerator: true } as SessionUser]) {
      const asked = heldQuery();
      h.fakeGetAllImages = visibleOnly(new Set([201, FLAGGED_IMAGE, 203, FLAGGED_IMAGE_2]));
      const { source } = rankedSource([201, FLAGGED_IMAGE, 203, FLAGGED_IMAGE_2]);

      const { items } = await searchSemanticImages({
        ...SESSION_VIEWS,
        input: input(),
        user,
        candidateSource: source,
      });

      expect(items.map((x) => x.id)).toEqual([201, 203]);
      expect(asked.at(-1)?.rule).toBe(semanticImageCsamFlaggedText('i'));
    }
  });

  it('asks about the hydrated ids, with the rule on the same "Image" alias', async () => {
    const asked = heldQuery();
    h.fakeGetAllImages = visibleOnly(new Set([201, FLAGGED_IMAGE]));
    const { source } = rankedSource([201, FLAGGED_IMAGE]);

    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input(),
      user: VIEWER,
      candidateSource: source,
    });

    const { ids, statement } = asked.at(-1)!;
    // The last call is the page's hydration; the anchor's came first.
    expect([...ids].sort()).toEqual([201, FLAGGED_IMAGE]);
    expect(statement).toMatch(
      /^ ?SELECT i\.id FROM "Image" i WHERE i\.id = ANY\(\$1::int\[\]\) AND /
    );
    expect(statement.endsWith(semanticImageCsamFlaggedText('i').replace(/\s+/g, ' '))).toBe(true);
  });

  it('fills the page from further candidates when flagged images are dropped', async () => {
    heldQuery();
    h.fakeGetAllImages = visibleOnly(new Set([201, FLAGGED_IMAGE, FLAGGED_IMAGE_2, 205, 206]));
    const { source } = rankedSource([FLAGGED_IMAGE, 201, FLAGGED_IMAGE_2, 205, 206]);

    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ limit: 3 }),
      user: VIEWER,
      candidateSource: source,
    });

    expect(items.map((x) => x.id)).toEqual([201, 205, 206]);
  });

  it('fails the search, rather than serving unfiltered results, when the flag query fails', async () => {
    dbMock.dbRead.$queryRaw.mockRejectedValue(new Error('replica down') as never);
    h.fakeGetAllImages = visibleOnly(new Set([201]));
    const { source } = rankedSource([201]);

    await expect(
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: input(),
        user: VIEWER,
        candidateSource: source,
      })
    ).rejects.toThrow('replica down');
  });

  it('answers "more like this" from a flagged image as not found', async () => {
    heldQuery();
    // Visible to the feed path, so only the flag rule can refuse it.
    h.fakeGetAllImages = visibleOnly(new Set([201, FLAGGED_IMAGE]));
    const { source, calls } = rankedSource([201]);

    await expect(
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: input({ imageId: FLAGGED_IMAGE }),
        user: VIEWER,
        candidateSource: source,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(calls).toHaveLength(0);
  });
});

describe('a query searched as typed', () => {
  it('asks the service for the text with its spelling correction off', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    const { source, calls } = rankedSource([101]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'Shikata nee', spellcheck: false }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].query).toEqual({ text: 'Shikata nee', spellcheck: false });
  });
});

describe('tags that cannot be browsed', () => {
  it('returns an empty page when every chosen tag is one', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([5]));
    const { source, calls } = rankedSource([5]);
    const page = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ tagIds: [601] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(page.items).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('drops one from the index filter and from hydration', async () => {
    const hydratedTags: unknown[] = [];
    h.fakeGetAllImages = async (args) => {
      hydratedTags.push((args as { tags?: number[] }).tags);
      return visibleOnly(new Set([5]))(args);
    };
    const { source, calls } = rankedSource([5]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ tagIds: [601, 42] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(JSON.stringify(calls[0].filter)).not.toContain('601');
    expect(JSON.stringify(calls[0].filter)).toContain('42');
    expect(hydratedTags.at(-1)).toEqual([42]);
  });
});

describe('search by model version', () => {
  it('narrows the candidates to images made with any of them', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([5]));
    const { source, calls } = rankedSource([5]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ modelVersionIds: [128078, 290640] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.anyOf?.modelVersionIds).toEqual([128078, 290640]);
  });
});

describe('Made On-site and Metadata only', () => {
  it('applies both to hydration only, not the anchor check', async () => {
    const hydrated: unknown[] = [];
    h.fakeGetAllImages = async (args) => {
      const { fromPlatform, withMeta } = args as { fromPlatform?: boolean; withMeta?: boolean };
      hydrated.push({ fromPlatform, withMeta });
      return visibleOnly(new Set([5]))(args);
    };
    const { source } = rankedSource([5]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ fromPlatform: true, withMeta: true }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(hydrated).toEqual([
      { fromPlatform: undefined, withMeta: false },
      { fromPlatform: true, withMeta: true },
    ]);
  });
});

// The own-images search asks for candidates at every level, so hydration is the only filter on
// what the owner is shown: it must keep the review and minor filters for the owner too.
describe("the own-images search's image query", () => {
  async function ownImageSql() {
    const { source } = rankedSource([101, 102]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ query: 'kuro', imageId: undefined, userIds: [VIEWER.id], browsingLevel: 1 }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    }).catch(() => undefined);
    expect(h.queryWithTimeout, 'the search no longer reaches the image query').toHaveBeenCalled();
    const stmt = h.queryWithTimeout.mock.calls[0][2] as { text: string; values: unknown[] };
    return { text: stmt.text.replace(/\s+/g, ' '), values: stmt.values };
  }

  it('never serves the owner their own images awaiting review', async () => {
    const { text } = await ownImageSql();
    // Unconditional: the pending read's form, `(... IS NULL OR i."userId" = $n)`, exempts the owner.
    expect(text).toMatch(/i\."needsReview" IS NULL(?! OR)/);
    expect(text).not.toMatch(/i\."needsReview" IS NULL OR i\."userId"/);
    expect(text).toMatch(/i\."acceptableMinor" = FALSE(?! OR)/);
  });

  // Control: the owner's candidates do reach that query, so the filter is what decides.
  it("still asks for the owner's candidates", async () => {
    const { text, values } = await ownImageSql();
    expect(text).toMatch(/i\."id" = ANY\(/);
    expect(values).toContainEqual([101, 102]);
  });
});

// The video path fakes hydration elsewhere; here the real image query runs, so a restricted clip
// stays a candidate and is dropped by the licence rule, as for images.
describe('the video query', () => {
  it.each([
    ['the base-model licence rule', /OR NOT i\."modelRestricted"/],
    ['no blocked ingestion', /i\."ingestion" != 'Blocked'/],
    ["the viewer's browsing level", /i\."nsfwLevel" & \$\d+/],
  ])('keeps %s', async (_clause, clause) => {
    const { source } = rankedSource([101, 102, 103]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ query: 'a red fox', imageId: undefined }),
      user: VIEWER,
      candidateSource: source,
      collection: 'videos',
    }).catch(() => undefined);
    expect(h.queryWithTimeout, 'the search no longer reaches the image query').toHaveBeenCalled();
    const stmt = h.queryWithTimeout.mock.calls[0][2] as { text: string };
    expect(stmt.text.replace(/\s+/g, ' ')).toMatch(clause);
  });
});

// Songs are Image rows. A viewer who may see songs (here a moderator) must still get none from
// image search, whatever types the client asks for.
describe('the image query never serves a song', () => {
  it.each([
    ['no types asked for', undefined],
    ['audio asked for', ['image', 'audio']],
  ])('%s', async (_name, types) => {
    const { source } = rankedSource([101, 102, 103]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ query: 'a red fox', imageId: undefined, types } as never),
      user: { ...VIEWER, isModerator: true } as SessionUser,
      candidateSource: source,
    }).catch(() => undefined);
    expect(h.queryWithTimeout, 'the search no longer reaches the image query').toHaveBeenCalled();
    const stmt = h.queryWithTimeout.mock.calls[0][2] as { text: string; values: unknown[] };
    expect(stmt.text.replace(/\s+/g, ' ')).toMatch(/i\.type = ANY\(ARRAY\[/);
    expect(stmt.values.flat()).not.toContain('audio');
  });
});

describe.each([
  ['a text query', { query: 'a red fox', imageId: undefined }],
  ['the "more like this" anchor check', {}],
])('the image query behind %s keeps every visibility filter', (_name, over) => {
  async function firstImageSql() {
    const { source } = rankedSource([101, 102, 103]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input(over),
      user: VIEWER,
      candidateSource: source,
    }).catch(() => undefined);
    expect(h.queryWithTimeout, 'the search no longer reaches the image query').toHaveBeenCalled();
    const stmt = h.queryWithTimeout.mock.calls[0][2] as { text: string; values: unknown[] };
    return { text: stmt.text.replace(/\s+/g, ' '), values: stmt.values };
  }

  it.each([
    ['the candidate ids', /i\."id" = ANY\(/],
    ['published posts only', /p\."publishedAt" < now\(\)/],
    ['no private posts', /p\."availability" != \$\d+/],
    ['no blocked ingestion', /i\."ingestion" != 'Blocked'/],
    ['no blocked images', /i\."blockedFor" IS NULL/],
    ['no images awaiting review', /i\."needsReview" IS NULL/],
    ["the viewer's browsing level", /i\."nsfwLevel" & \$\d+/],
    ['the person-of-interest add-on', /i\."poi" != TRUE/],
    ['the minor add-on', /i\."minor" != TRUE/],
    ['hidden and blocked creators', /i\."userId" != ALL\(/],
    ['hidden tags', /FROM "TagsOnImageDetails" toi/],
    ['the base-model licence rule', /OR NOT i\."modelRestricted"/],
  ])('%s', async (_clause, clause) => {
    const { text } = await firstImageSql();
    expect(text).toMatch(clause);
  });

  it("binds the viewer's hidden users and tags, and the add-on's tags", async () => {
    const { values } = await firstImageSql();
    expect(values).toContainEqual(expect.arrayContaining([901, 902, 903]));
    expect(values).toEqual(expect.arrayContaining([801, 701]));
    expect(values).not.toContain(802);
  });
});

describe('filters', () => {
  const textQuery = (over: Partial<SemanticImageSearchInput> = {}) =>
    input({ imageId: undefined, query: 'a red fox', ...over });

  it('searches for a signed-out visitor', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([101, 103]));
    const { source } = rankedSource([101, 102, 103]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery(),
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([101, 103]);
  });

  it("narrows to the chosen users' images", async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([{ id: 31 }, { id: 32 }]);
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    const { source, calls } = rankedSource([101]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ usernames: ['fox', 'vixen'] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.userIds).toEqual([31, 32]);
  });

  it("narrows to the feed's user, by id", async () => {
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    const { source, calls } = rankedSource([101]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ userIds: [40] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.userIds).toEqual([40]);
  });

  it("returns nothing, without asking the index, when a named user is not the feed's user", async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([{ id: 31 }]);
    const { source, calls } = rankedSource([101]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ usernames: ['fox'], userIds: [40] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('returns nothing, without asking the index, when no chosen user exists', async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([]);
    const { source, calls } = rankedSource([101]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ usernames: ['nobody'] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('narrows to tags chosen by name', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: 77 }]);
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ tagNames: ['Fox'] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.tagIds).toEqual([77]);
  });

  it('returns nothing, without asking the index, for a tag name that does not exist', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([]);
    const { source, calls } = rankedSource([101]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ tagNames: ['no-such-tag'] }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("leaves the viewer's hidden tags, users and images out of the Qdrant filter", async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery(),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter).not.toHaveProperty('excludedTagIds');
    expect(calls[0].filter).not.toHaveProperty('excludedUserIds');
    expect(calls[0].filter).not.toHaveProperty('excludedIds');
  });

  it('bounds the posted date', async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ postedAfter: new Date('2026-01-01T00:00:00Z') }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.range).toMatchObject({ key: 'sortAt', gte: '2026-01-01T00:00:00.000Z' });
  });

  it.each([
    ['a moderator', { id: 501, isModerator: true } as SessionUser],
    ['a non-moderator', VIEWER],
  ])('leaves the base-model licence rule to hydration for %s at NSFW levels', async (_, user) => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: 1 | 2 | 4 | 8 | 16 }),
      user,
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4, 8, 16]);
    expect(calls[0].filter.mustNot ?? []).toEqual([]);
  });

  it("sends the viewer's browsing level, never an empty one", async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: 0 }),
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels.length).toBeGreaterThan(0);
  });

  // Hydration serves no Blocked image to anyone, so a Blocked candidate only costs a page slot.
  const BLOCKED_LEVEL = 32;
  const MOD = { id: 501, isModerator: true } as SessionUser;

  it("keeps Blocked out of a moderator's image gate", async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: PG | BLOCKED_LEVEL }),
      user: MOD,
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([PG]);
  });

  it('still gives a moderator every other level they asked for', async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: 1 | 2 | 4 | 8 | 16 | BLOCKED_LEVEL }),
      user: MOD,
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4, 8, 16]);
  });

  it('answers a request for Blocked alone with an empty page, without asking the index', async () => {
    const { source, calls } = rankedSource([5]);
    const page = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: BLOCKED_LEVEL }),
      user: MOD,
      candidateSource: source,
    });
    expect(page.items).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('"more like this" never rates above its anchor', () => {
  const PG13 = 2;
  const R = 4;
  const X = 8;
  const ALL_LEVELS = 1 | 2 | 4 | 8 | 16;

  it.each([
    ['a PG anchor, for a viewer at every level', ALL_LEVELS, PG, PG],
    ['an R anchor, for a viewer at every level', ALL_LEVELS, R, PG | PG13 | R],
    ['an X anchor, for a viewer at PG and PG13', PG | PG13, X, PG | PG13],
    ['an anchor with no level, for a viewer at every level', ALL_LEVELS, undefined, PG | PG13],
    ['an anchor at level 0, for a viewer at every level', ALL_LEVELS, 0, PG | PG13],
    ['an anchor with no level, for an X-only viewer', X, undefined, PG],
  ])('caps %s', (_name, viewer, anchor, expected) => {
    expect(anchorBrowsingLevel(viewer, anchor)).toBe(expected);
  });

  const run = (anchorLevel: number | undefined, user: SessionUser) => {
    const { source, calls } = rankedSource([101]);
    const seen: unknown[] = [];
    h.fakeGetAllImages = async (args) => {
      seen.push((args as { browsingLevel?: number }).browsingLevel);
      return {
        items: args.ids.map((id) => ({ id, nsfwLevel: id === ANCHOR ? anchorLevel : PG })),
        nextCursor: undefined,
      };
    };
    return searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: ANCHOR, browsingLevel: ALL_LEVELS }),
      user,
      candidateSource: source,
    }).then(() => ({ gate: calls[0].filter.gate.nsfwLevels, hydrated: seen.slice(1) }));
  };

  it('narrows a PG13 viewer to PG from a PG anchor, in the index filter and in hydration', async () => {
    const { gate, hydrated } = await run(PG, VIEWER);
    expect(gate).toEqual([PG]);
    expect(hydrated).toEqual([PG]);
  });

  it('leaves a moderator at every level', async () => {
    const { gate } = await run(PG, { id: 501, isModerator: true } as SessionUser);
    expect(gate).toEqual([1, 2, 4, 8, 16]);
  });

  it('lifts the cap when the kill switch is on', async () => {
    h.isFlipt.mockImplementation(async (flag) => flag === 'semantic-similar-anchor-cap-off');
    const { gate } = await run(PG, VIEWER);
    expect(gate).toEqual([1, 2, 4, 8, 16]);
  });
});
// Pins the anchor rule shared with the card button (isMoreLikeThisRefused, #10245).
describe('"more like this" refuses a minor- or POI-flagged anchor at every level', () => {
  const run = (anchor: Record<string, unknown>, user: SessionUser, browsingLevel = PG) => {
    const { source, calls } = rankedSource([101]);
    h.fakeGetAllImages = async (args) => ({
      items: args.ids.map((id) => (id === ANCHOR ? { id, nsfwLevel: PG, ...anchor } : { id })),
      nextCursor: undefined,
    });
    const result = searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: ANCHOR, browsingLevel }),
      user,
      candidateSource: source,
    });
    return { result, calls };
  };
  const MOD = { id: 501, isModerator: true } as SessionUser;
  const ALL_LEVELS = 1 | 2 | 4 | 8 | 16;

  it.each([
    ['a minor-flagged anchor for a PG viewer', { minor: true }, VIEWER, PG],
    ['a POI-flagged anchor for a PG viewer', { poi: true }, VIEWER, PG],
    ['a minor-flagged anchor for a moderator', { minor: true }, MOD, PG],
    [
      'a minor-flagged anchor for a viewer browsing every level',
      { minor: true },
      VIEWER,
      ALL_LEVELS,
    ],
    ['a POI-flagged anchor for a moderator browsing every level', { poi: true }, MOD, ALL_LEVELS],
    ['a blocked anchor for a PG viewer', { blockedFor: 'Moderated' }, VIEWER, PG],
    ['an anchor still pending its scan for a PG viewer', { ingestion: 'Pending' }, VIEWER, PG],
    ['an anchor whose ingestion is blocked for a PG viewer', { ingestion: 'Blocked' }, VIEWER, PG],
  ])('refuses %s, before any search', async (_name, anchor, user, browsingLevel) => {
    const { result, calls } = run(anchor, user, browsingLevel);
    await expect(result).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(calls).toHaveLength(0);
  });

  it('still searches from an unflagged, scanned anchor', async () => {
    const { result, calls } = run({ minor: false, poi: false, ingestion: 'Scanned' }, VIEWER);
    const { items } = await result;
    expect(items.map((x) => x.id)).toEqual([101]);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('"more like this" with a preferred tag', () => {
  const run = (
    preferTagIds: number[],
    over: Partial<SemanticImageSearchInput> = {},
    collection: 'images' | 'videos' = 'images'
  ) => {
    const { source, calls } = rankedSource([101, 102, 103]);
    h.fakeGetAllImages = visibleOnly(new Set([101, 102, 103]));
    return searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ preferTagIds, ...over }),
      user: VIEWER,
      collection,
      candidateSource: source,
    }).then(() => calls.filter((call) => call.filter.ids?.length));
  };

  it('asks for the tag within the closest matches', async () => {
    const matches = await run([555]);
    expect(matches).toHaveLength(1);
    expect(matches[0].filter.tagIds).toContain(555);
    expect(matches[0].filter.ids).toEqual([101, 102, 103]);
  });

  it.each([
    ['a blocked tag', 601],
    ['a tag the viewer hides', 801],
    ['a tag a browsing add-on excludes', 701],
  ])('does not boost %s', async (_name, tagId) => {
    expect(await run([tagId])).toHaveLength(0);
  });

  it('does not boost a video search', async () => {
    expect(await run([555], {}, 'videos')).toHaveLength(0);
  });

  it('does not boost a text search', async () => {
    expect(await run([555], { imageId: undefined, query: 'otters' })).toHaveLength(0);
  });
});

// More like this steered by text (docs/features/semantic-image-search-page.md): each text is judged as a query is.
describe('"more like this" steered by text', () => {
  const MOD = { id: 501, isModerator: true } as SessionUser;
  const ALL_LEVELS = 1 | 2 | 4 | 8 | 16;
  const SAFE = [1, 2];
  const MINOR_TEXT = 'judged minor';
  const POI_TEXT = 'judged poi';
  const run = (
    over: Partial<SemanticImageSearchInput>,
    user: SessionUser = VIEWER,
    anchorLevel = 16
  ) => {
    const { source, calls } = rankedSource([101, 102]);
    h.fakeGetAllImages = async ({ ids }) => ({
      items: ids.map((id) => ({ id, nsfwLevel: id === ANCHOR ? anchorLevel : PG })),
      nextCursor: undefined,
    });
    return searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ browsingLevel: ALL_LEVELS, ...over }),
      user,
      candidateSource: source,
    }).then((result) => ({ result, calls, audited: h.recordAudit.mock.lastCall?.[0] }));
  };
  beforeEach(() => {
    h.recordAudit.mockReset();
    // 'minor' is the verdict that refuses a moderator and only narrows anyone else.
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === MINOR_TEXT ? 'minor' : false
    );
  });

  it.each([
    ['less-of', { steerText: 'monochrome', steerNotText: MINOR_TEXT }],
    ['more-of', { steerText: MINOR_TEXT, steerNotText: 'people' }],
  ])('refuses a moderator whose %s text is refused, before asking the index', async (_, texts) => {
    const { result, calls, audited } = await run(texts, MOD);
    expect(result).toEqual({
      items: [],
      nextCursor: undefined,
      correctedQuery: undefined,
      refused: true,
      refusedBy: 'minor',
    });
    expect(calls).toHaveLength(0);
    expect(audited).toMatchObject({ searchPath: 'refused_steer', wordVerdict: 'minor' });
  });

  it('searches the steered query and records both texts', async () => {
    const { result, calls, audited } = await run(
      { steerText: 'monochrome', steerNotText: 'people', preferTagIds: [55] },
      MOD
    );
    expect(result.items.map((i) => i.id)).toEqual([101, 102]);
    // One call: the preferred tag is not applied to a steered search.
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toEqual({ similarTo: ANCHOR, steer: 'monochrome', steerNot: 'people' });
    expect(audited).toMatchObject({
      searchPath: 'steered',
      query: 'monochrome',
      negativeQuery: 'people',
    });
  });

  it('narrows a non-moderator to the safe levels on a minor steer text', async () => {
    const plain = await run({ steerText: 'monochrome' });
    expect(plain.calls[0].filter.gate.nsfwLevels).toContain(16);
    const { calls, audited } = await run({ steerText: MINOR_TEXT });
    expect(calls[0].filter.gate.nsfwLevels).toEqual(SAFE);
    expect(audited).toMatchObject({ searchPath: 'narrowed' });
  });

  it.each([
    ['a narrowing more-of', { steerText: MINOR_TEXT, steerNotText: POI_TEXT }],
    ['a narrowing less-of', { steerText: POI_TEXT, steerNotText: MINOR_TEXT }],
  ])('refuses a non-moderator when %s sits beside a refused text', async (_, texts) => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === MINOR_TEXT ? 'minor' : prompt === POI_TEXT ? 'poi' : false
    );
    const { result, calls, audited } = await run(texts);
    expect(result).toMatchObject({ items: [], refused: true });
    expect(calls).toHaveLength(0);
    expect(audited).toMatchObject({ searchPath: 'refused_steer' });
  });

  it('caps the steered search at its anchor, as "more like this" does', async () => {
    const { calls } = await run({ steerNotText: 'people' }, VIEWER, PG);
    expect(calls[0].filter.gate.nsfwLevels).toEqual([PG]);
  });
});

describe('the query audit and the browsing level', () => {
  const MOD = { id: 501, isModerator: true } as SessionUser;
  const SAFE = 1 | 2;
  const ALL_LEVELS = 1 | 2 | 4 | 8 | 16;
  const textQuery = (over: Partial<SemanticImageSearchInput> = {}) =>
    input({ imageId: undefined, query: 'q', ...over });
  const run = (
    over: Partial<SemanticImageSearchInput>,
    user: SessionUser = VIEWER,
    views = SESSION_VIEWS
  ) => {
    const { source, calls } = rankedSource([101]);
    const track = { action: vi.fn().mockResolvedValue(undefined) };
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    return searchSemanticImages({
      ...views,
      input: textQuery(over),
      user,
      track,
      candidateSource: source,
    }).then((result) => ({ result, calls, track }));
  };

  // The blanket non-moderator clamp already sits at the safe levels; this pins search-not-refuse.
  it('searches a minor query for a non-moderator instead of refusing it, and records it', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { result, track } = await run({ browsingLevel: ALL_LEVELS });
    expect(result.items.map((i) => i.id)).toEqual([101]);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  // The showcase picker's own-images search refuses where the general search narrows.
  it('refuses a minor query on the own-images search, at an NSFW level with the clamp off', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { source, calls } = rankedSource([101]);
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: ALL_LEVELS }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    });
    expect(result).toEqual({
      items: [],
      nextCursor: undefined,
      correctedQuery: undefined,
      refused: true,
    });
    expect(calls).toHaveLength(0);
  });

  it('audits the own-images query at one level, whatever level is asked for', async () => {
    const { source } = rankedSource([101]);
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: SAFE }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    });

    expect(h.includesInappropriate).toHaveBeenCalledWith(expect.anything(), true);
  });

  it('asks every level for own-images candidates and keeps the viewer’s level on the page', async () => {
    const levelOf: Record<number, number> = { 101: 1, 102: 16 };
    h.fakeGetAllImages = async (args) => {
      const { ids, browsingLevel } = args as { ids: number[]; browsingLevel: number };
      return {
        items: ids
          .filter((id) => (levelOf[id] & browsingLevel) !== 0)
          .map((id) => ({ id, nsfwLevel: levelOf[id] })),
        nextCursor: undefined,
      };
    };
    const { source, calls } = rankedSource([101, 102]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: 1 }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    });
    expect(calls[0].filter.gate).toMatchObject({ nsfwLevels: [1, 2, 4, 8, 16] });
    expect(result.items.map((i) => i.id)).toEqual([101]);
  });

  it('recomputes the add-ons at the narrowed level', async () => {
    vi.mocked(getBrowsingSettingAddons).mockResolvedValueOnce([
      { type: 'none', nsfwLevels: [4, 8, 16], excludedTagIds: [9200] },
    ]);
    h.includesInappropriate.mockReturnValue('minor');
    const seen: number[][] = [];
    h.fakeGetAllImages = async (args) => {
      seen.push((args as { excludedTagIds?: number[] }).excludedTagIds ?? []);
      return visibleOnly(new Set([101]))(args);
    };
    const { source } = rankedSource([101]);
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: ALL_LEVELS }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(seen[0]).toContain(9200);
  });

  it('audits the query as NSFW when the resolved level includes an NSFW level', async () => {
    await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), true);
  });

  it('audits the query as before at the safe levels', async () => {
    await run({ browsingLevel: SAFE }, MOD);
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), false);
  });

  it('audits the text left after the benign phrases are stripped', async () => {
    h.stripBenignPhrases.mockResolvedValue('stripped');
    const { result } = await run({});
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(
      { prompt: 'stripped' },
      expect.any(Boolean)
    );
    expect(result.items.map((x) => x.id)).toEqual([101]);
  });

  it('refuses when the benign list cannot be read', async () => {
    h.stripBenignPhrases.mockRejectedValue(new Error('redis down'));
    const { result, calls, track } = await run({});
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(track.action).not.toHaveBeenCalled();
  });

  it('refuses any flagged verdict, for a moderator without the POI add-on too', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    const { result, calls, track } = await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(track.action).not.toHaveBeenCalled();
  });

  it('searched as typed, still refuses a flagged verdict before asking the index', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    const { result, calls } = await run({ browsingLevel: ALL_LEVELS, spellcheck: false }, MOD);
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('refuses, and records, a masked minor match for a non-moderator', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    h.includesMinor.mockReturnValue(true);
    const { result, calls, track } = await run({ browsingLevel: ALL_LEVELS });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  it('refuses a minor query for a moderator, before asking the index', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { result, calls } = await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(result).toEqual({
      items: [],
      nextCursor: undefined,
      correctedQuery: undefined,
      refused: true,
      refusedBy: 'minor',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses, and records, a minor match that a POI verdict came back ahead of', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    h.includesMinor.mockReturnValue(true);
    const { result, calls, track } = await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  it('refuses a person-of-interest query when the add-on disables them', async () => {
    h.includesPoi.mockReturnValue('someone');
    const { result, calls } = await run({});
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('refuses a person-of-interest query from a non-moderator with no add-on', async () => {
    vi.mocked(getBrowsingSettingAddons).mockResolvedValueOnce([]);
    h.includesPoi.mockReturnValue('someone');
    const { result, calls } = await run({});
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('lets a moderator with no add-on search a person-of-interest query', async () => {
    vi.mocked(getBrowsingSettingAddons).mockResolvedValueOnce([]);
    h.includesPoi.mockReturnValue('someone');
    const { result } = await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(result.items.map((i) => i.id)).toEqual([101]);
  });

  const blockedWordQuery = `a ${blockedNSFW[0]} fox`;

  it('refuses a query with a blocked word from a non-moderator, before asking the index', async () => {
    const { result, calls } = await run({ query: blockedWordQuery });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('refuses a blocked word even when the benign-phrase pass strips it', async () => {
    h.stripBenignPhrases.mockResolvedValue('a fox');
    const { result, calls } = await run({ query: blockedWordQuery });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('lets a moderator search a query with a blocked word', async () => {
    const { result } = await run({ query: blockedWordQuery, browsingLevel: ALL_LEVELS }, MOD);
    expect(result.items.map((i) => i.id)).toEqual([101]);
  });

  it("refuses a blocked word from a moderator's scoped key, as from anyone", async () => {
    const { result, calls } = await run(
      { query: blockedWordQuery, browsingLevel: ALL_LEVELS },
      MOD,
      {
        asModerator: false,
        asOwner: false,
      }
    );
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("hydrates a moderator's scoped-key search with no moderator or owner view", async () => {
    let views: unknown;
    const { source } = rankedSource([101]);
    h.fakeGetAllImages = async (args) => {
      const { asModerator, asOwner } = args as { asModerator?: boolean; asOwner?: boolean };
      views = { asModerator, asOwner };
      return { items: [], nextCursor: undefined };
    };
    await searchSemanticImages({
      input: textQuery({}),
      user: MOD,
      candidateSource: source,
    });
    expect(views).toEqual({ asModerator: false, asOwner: false });
  });

  const clampOn = () => h.evalBoolean.mockReturnValue({ enabled: true });

  it('lifts the clamp when the key is present and disabled', async () => {
    h.evalBoolean.mockReturnValue({ enabled: false });
    const { calls } = await run({ browsingLevel: ALL_LEVELS });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4, 8, 16]);
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), true);
  });

  it.each([
    ['the client is unavailable', () => (h.fliptClient = null)],
    [
      'the key is missing',
      () =>
        h.evalBoolean.mockImplementation(() => {
          throw new Error('flag not found');
        }),
    ],
    ['the answer is malformed', () => h.evalBoolean.mockReturnValue({ enabled: undefined })],
  ])('holds the clamp when %s', async (_name, arrange) => {
    arrange();
    const { calls } = await run({ browsingLevel: ALL_LEVELS });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2]);
  });

  it('clamps a non-moderator to the safe levels, in the index filter and in hydration', async () => {
    clampOn();
    const seen: unknown[] = [];
    const { source, calls } = rankedSource([101]);
    h.fakeGetAllImages = async (args) => {
      seen.push((args as { browsingLevel?: number }).browsingLevel);
      return visibleOnly(new Set([101]))(args);
    };
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: ALL_LEVELS }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2]);
    expect(seen).toEqual([SAFE]);
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), false);
  });

  it.each([
    ['R and X', 4 | 8],
    ['XXX alone', 16],
  ])('gives a non-moderator who asks only for %s the public level', async (_name, level) => {
    clampOn();
    const seen: unknown[] = [];
    const { source, calls } = rankedSource([101]);
    h.fakeGetAllImages = async (args) => {
      seen.push((args as { browsingLevel?: number }).browsingLevel);
      return visibleOnly(new Set([101]))(args);
    };
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ browsingLevel: level }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([PG]);
    expect(seen).toEqual([PG]);
  });

  it("refuses when the service's spelling correction fails the audit", async () => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'corrected' ? 'minor' : false
    );
    const hydrated: number[][] = [];
    h.fakeGetAllImages = async (args) => {
      hydrated.push(args.ids);
      return visibleOnly(new Set([101]))(args);
    };
    const track = { action: vi.fn().mockResolvedValue(undefined) };
    const source: CandidateSource = async () => ({ ids: [101], correctedQuery: 'corrected' });
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery(),
      user: VIEWER,
      track,
      candidateSource: source,
    });
    expect(result).toMatchObject({ items: [], correctedQuery: undefined });
    expect(hydrated).toEqual([]);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
    expect(h.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchPath: 'refused_correction', resultIds: [] }),
      expect.any(Function)
    );
  });

  it('refuses, and records as the own-images path, a verdict that would narrow the own-images search', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { source, calls } = rankedSource([101]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery(),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    });
    expect(result.items).toEqual([]);
    expect(calls).toEqual([]);
    expect(h.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        wordVerdict: 'minor',
        searchPath: 'refused_own_images',
        resultIds: [],
      }),
      expect.any(Function)
    );
  });

  it('records the own-images path for a refused own-images search from an image', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { source, calls } = rankedSource([101]);
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ imageId: 101 }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
    });
    expect(result.items).toEqual([]);
    expect(calls).toEqual([]);
    expect(h.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchPath: 'refused_own_images', resultIds: [] })
    );
  });

  it('audits a correction that changes between hydration rounds of one page', async () => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'corrected' ? 'minor' : false
    );
    h.fakeGetAllImages = visibleOnly(new Set([1, 150]));
    const source: CandidateSource = async ({ offset, limit }) => ({
      ids: Array.from({ length: limit }, (_, i) => offset + i + 1),
      correctedQuery: offset < 100 ? 'fine' : 'corrected',
    });
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: textQuery({ limit: 50 }),
      user: VIEWER,
      candidateSource: source,
    });
    expect(result.items).toEqual([]);
  });

  it('refuses a cached later page whose correction fails the audit, without asking the service again', async () => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'corrected' ? 'minor' : false
    );
    h.fakeGetAllImages = visibleOnly(new Set([101]));
    let calls = 0;
    const source: CandidateSource = async () => {
      calls++;
      return { ids: Array.from({ length: 100 }, (_, i) => 101 + i), correctedQuery: 'corrected' };
    };
    const page2 = () =>
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: textQuery({ cursor: 100 }),
        user: VIEWER,
        candidateSource: source,
      });
    expect((await page2()).items).toEqual([]);
    expect((await page2()).items).toEqual([]);
    expect(calls).toBe(1);
  });

  it("keeps a moderator's requested level", async () => {
    const { calls } = await run({ browsingLevel: ALL_LEVELS }, MOD);
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4, 8, 16]);
  });
});

describe('the search service call', () => {
  type SentBody = {
    query: unknown;
    filter: { must: unknown[]; must_not: unknown[] };
  } & Record<string, unknown>;
  type Sent = { url: string; auth: string | null; body: SentBody };
  function stubService(respond: (url: string) => Response) {
    const sent: Sent[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({
        url,
        auth: new Headers(init.headers).get('authorization'),
        body: JSON.parse(String(init.body)),
      });
      return respond(url);
    });
    return sent;
  }

  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    setEnv({ SEARCH_SERVICE_URL: 'http://search.test/', SEARCH_SERVICE_TOKEN: 'tok' });
    h.fakeGetAllImages = visibleOnly(new Set([101, 102]));
  });

  it('sends text, the token and the Qdrant filter, and returns the spelling correction', async () => {
    const sent = stubService(() =>
      Response.json({
        query: 'batmen',
        corrected: 'batman',
        changes: [{ from: 'batmen', to: 'batman', distance: 1 }],
        hits: [
          { id: 101, score: 0.7 },
          { id: 102, score: 0.6 },
        ],
      })
    );
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'batmen', tagIds: [42] }),
      user: VIEWER,
    });

    expect(result.items.map((x) => x.id)).toEqual([101, 102]);
    expect(result.correctedQuery).toBe('batman');
    expect(sent[0].url).toBe('http://search.test/v1/search');
    expect(sent[0].auth).toBe('Bearer tok');
    expect(sent[0].body).toMatchObject({ collection: 'images', query: 'batmen', offset: 0 });
    expect(sent[0].body.filter.must).toEqual(
      expect.arrayContaining([
        { key: 'nsfwLevel', match: { any: [PG] } },
        { key: 'tagIds', match: { value: 42 } },
      ])
    );
    // A PG gate carries no base-model license rule: it could never match.
    expect(sent[0].body.filter.must_not ?? []).not.toContainEqual(
      expect.objectContaining({ must: expect.any(Array) })
    );
  });

  it('asks the service for newest first only when the caller picks it', async () => {
    const sent = stubService(() =>
      Response.json({ query: 'fox', corrected: 'fox', changes: [], hits: [] })
    );
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'fox', sort: 'newest' }),
      user: VIEWER,
    });
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'fox' }),
      user: VIEWER,
    });
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'fox', sort: 'relevance' }),
      user: VIEWER,
    });

    expect(sent[0].body).toMatchObject({ collection: 'images', query: 'fox', sort: 'newest' });
    // Relevance, picked or by default, sends the request as it always has: no sort field at all.
    expect(Object.keys(sent[1].body).sort()).toEqual([
      'collection',
      'filter',
      'limit',
      'offset',
      'query',
    ]);
    expect(sent[2].body).toEqual(sent[1].body);
    // Newest changes the order only: the filter is the one relevance sends.
    expect(sent[0].body.filter).toEqual(sent[1].body.filter);
  });

  it('keeps "more like this" in similarity order whatever the sort', async () => {
    const sent = stubService(() => Response.json({ result: { points: [{ id: 101 }] } }));
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: ANCHOR, sort: 'newest' }),
      user: VIEWER,
    });
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: ANCHOR }),
      user: VIEWER,
    });

    expect(sent[0].url).toBe('http://search.test/qdrant/collections/images/points/query');
    expect(sent[0].body).toEqual(sent[1].body);
  });

  it('reports no correction when the service changed nothing', async () => {
    stubService(() => Response.json({ query: 'fox', corrected: 'fox', changes: [], hits: [] }));
    const result = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'fox' }),
      user: VIEWER,
    });
    expect(result.correctedQuery).toBeUndefined();
  });

  it('asks "more like this" through the Qdrant pass-through, without the source image', async () => {
    const sent = stubService(() => Response.json({ result: { points: [{ id: 101 }] } }));
    await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: ANCHOR }),
      user: VIEWER,
    });

    expect(sent[0].url).toBe('http://search.test/qdrant/collections/images/points/query');
    expect(sent[0].body.query).toBe(ANCHOR);
    expect(sent[0].body.filter.must_not).toContainEqual({ has_id: [ANCHOR] });
  });

  it('answers NOT_FOUND for an image the index does not hold', async () => {
    stubService(() => new Response('{}', { status: 404 }));
    await expect(
      searchSemanticImages({ ...SESSION_VIEWS, input: input({ imageId: ANCHOR }), user: VIEWER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers BAD_GATEWAY when the service fails', async () => {
    stubService(() => new Response('{}', { status: 503 }));
    await expect(
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: input({ imageId: undefined, query: 'fox' }),
        user: VIEWER,
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });
});

describeSemanticAuditContract({
  index: 'images',
  run: ({ source, user, cursor }) => {
    h.fakeGetAllImages = visibleOnly(new Set([101, 103]));
    return searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'fox', cursor }),
      user,
      candidateSource: source,
    });
  },
  ids: [101, 103],
  recorded: h.recordAudit,
  narrowToMinor: () => h.includesInappropriate.mockReturnValue('minor'),
  refuse: () => h.includesInappropriate.mockReturnValue('poi'),
  ownCache: true,
});

describe('the showcase picker ranks images tagged with the query first', () => {
  const TAG = 900;
  // The model ranks lookalikes (1, 2) above the images carrying the rare tag (7, 3).
  function taggedIndex() {
    const calls: Parameters<CandidateSource>[0][] = [];
    const source: CandidateSource = async (args) => {
      calls.push(args);
      const excluded = new Set(args.filter.excludedIds ?? []);
      const pool = args.filter.tagIds?.includes(TAG)
        ? [7, 3]
        : [1, 2, 7, 3, 4].filter((id) => !excluded.has(id));
      return { ids: pool.slice(args.offset, args.offset + args.limit) };
    };
    return { source, calls };
  }
  const picker = (source: CandidateSource, tagMatchesFirst: boolean) =>
    searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ query: 'Tiefling', imageId: undefined, userIds: [VIEWER.id], limit: 25 }),
      user: VIEWER,
      candidateSource: source,
      refuseNarrowing: true,
      tagMatchesFirst,
    });

  beforeEach(() => {
    h.fakeGetAllImages = visibleOnly(new Set([1, 2, 3, 4, 7]));
  });

  it('puts the tagged images ahead of the semantic ranking', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: TAG, name: 'tiefling' }]);
    const { source } = taggedIndex();
    const { items } = await picker(source, true);
    expect(items.map((x) => x.id)).toEqual([7, 3, 1, 2, 4]);
  });

  // Control: the same index without the option is the model's order.
  it('is the semantic ranking without the option', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: TAG, name: 'tiefling' }]);
    const { source, calls } = taggedIndex();
    const { items } = await picker(source, false);
    expect(items.map((x) => x.id)).toEqual([1, 2, 7, 3, 4]);
    expect(calls.some((call) => call.filter.tagIds?.includes(TAG))).toBe(false);
  });

  it('keeps the viewer filter on the tagged pass', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: TAG, name: 'tiefling' }]);
    const { source, calls } = taggedIndex();
    await picker(source, true);
    const tagged = calls.find((call) => call.filter.tagIds?.includes(TAG));
    expect(tagged?.filter.userIds).toEqual([VIEWER.id]);
  });

  it('does not order by a tag that cannot be browsed', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: 601, name: 'not browsable' }]);
    const { source, calls } = taggedIndex();
    await picker(source, true);
    expect(calls.some((call) => call.filter.tagIds?.includes(601))).toBe(false);
  });
});

describe('search by uploaded image', () => {
  const ALL_LEVELS = 1 | 2 | 4 | 8 | 16;
  const R = 4;
  const IMAGE_URL = 'https://image.test/upload.jpeg';
  const run = (nsfwLevel: number, browsingLevel: number, user: SessionUser = VIEWER) => {
    const { source, calls } = rankedSource([101, 102]);
    h.fakeGetAllImages = async (args) => ({
      items: args.ids.map((id) => ({ id, nsfwLevel: PG })),
      nextCursor: undefined,
    });
    return searchSemanticImages({
      ...SESSION_VIEWS,
      input: { browsingLevel, limit: 50 } as SemanticImageSearchInput,
      user,
      candidateSource: source,
      uploadAnchor: { nsfwLevel, imageUrl: IMAGE_URL },
    }).then((page) => ({ page, calls }));
  };

  it('queries by the image, capped at the upload level', async () => {
    const { page, calls } = await run(PG, ALL_LEVELS);
    expect(calls[0].query).toEqual({ imageUrl: IMAGE_URL });
    expect(calls[0].filter.gate.nsfwLevels).toEqual([PG]);
    expect(page.items.map((i) => i.id)).toEqual([101, 102]);
    expect(page).toMatchObject({ refused: false });
    expect(h.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchPath: 'served', resultIds: [101, 102] })
    );
  });

  it.each([
    ['a viewer', VIEWER],
    ['a moderator', { id: 501, isModerator: true } as SessionUser],
  ])('refuses an upload above the level, without asking the index, for %s', async (_, user) => {
    const { page, calls } = await run(R, PG | 2, user);
    expect(page.items).toEqual([]);
    // Marked refused, so the chip shows the refusal; no word check refused it, so none is named.
    expect(page).toMatchObject({ refused: true });
    expect(page).not.toHaveProperty('refusedBy');
    expect(page).toMatchObject({ uploadRefusal: { code: 'refused_upload_level', nsfwLevel: R } });
    expect(calls).toHaveLength(0);
    expect(h.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchPath: 'refused_upload_level', resultIds: [] })
    );
  });

  it("names the upload's level when the viewer's filters alone refused it", async () => {
    const { page } = await run(R, PG | 2);
    expect(page).toMatchObject({
      refused: true,
      uploadRefusal: { code: 'refused_upload_level', nsfwLevel: R },
    });
  });

  it('names no level that adding to the filters would not serve', async () => {
    const capped = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: { browsingLevel: PG | 2, limit: 50 } as SemanticImageSearchInput,
      user: VIEWER,
      candidateSource: rankedSource([101]).source,
      uploadAnchor: { nsfwLevel: R, imageUrl: IMAGE_URL },
      servableBrowsingLevels: PG | 2,
    });
    expect(capped).toMatchObject({ refused: true });
    expect(capped).not.toHaveProperty('uploadRefusal');

    h.evalBoolean.mockReturnValue({ enabled: true });
    const { page: clamped } = await run(R, PG | 2);
    expect(clamped).toMatchObject({ refused: true });
    expect(clamped).not.toHaveProperty('uploadRefusal');
  });

  it('gives no reason on a served upload', async () => {
    const { page } = await run(R, ALL_LEVELS);
    expect(page).not.toHaveProperty('uploadRefusal');
  });

  it('serves the same upload to a viewer who may see its level', async () => {
    const { page, calls } = await run(R, ALL_LEVELS);
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4]);
    expect(page.items.length).toBeGreaterThan(0);
  });

  it('never serves an upload from the shared candidate cache', async () => {
    const counted = (user: SessionUser) => {
      const { source, calls } = rankedSource([101, 102]);
      h.fakeGetAllImages = async (args) => ({
        items: args.ids.map((id) => ({ id, nsfwLevel: PG })),
        nextCursor: undefined,
      });
      const once = (over: object) =>
        searchSemanticImages({
          ...SESSION_VIEWS,
          input: { browsingLevel: ALL_LEVELS, limit: 50 } as SemanticImageSearchInput,
          user,
          candidateSource: source,
          ...over,
        });
      return { calls, once };
    };
    const upload = counted(VIEWER);
    await upload.once({ uploadAnchor: { nsfwLevel: PG, imageUrl: IMAGE_URL } });
    await upload.once({ uploadAnchor: { nsfwLevel: PG, imageUrl: IMAGE_URL } });
    expect(upload.calls).toHaveLength(2);
    // Control: the same repeat as a text search is answered from the cache the second time.
    const text = counted({ id: 502, isModerator: false } as SessionUser);
    await text.once({
      input: { browsingLevel: ALL_LEVELS, limit: 50, query: 'fox' } as SemanticImageSearchInput,
    });
    await text.once({
      input: { browsingLevel: ALL_LEVELS, limit: 50, query: 'fox' } as SemanticImageSearchInput,
    });
    expect(text.calls).toHaveLength(1);
  });

  it('leaves a moderator at every level', async () => {
    const { calls } = await run(PG, ALL_LEVELS, { id: 501, isModerator: true } as SessionUser);
    expect(calls[0].filter.gate.nsfwLevels).toEqual([1, 2, 4, 8, 16]);
  });
});

describe('the video index', () => {
  afterEach(() => {
    dbMock.dbRead.$queryRaw.mockReset().mockResolvedValue([]);
  });

  it('searches the clip index and hydrates videos only', async () => {
    const seen: Array<Record<string, unknown>> = [];
    h.fakeGetAllImages = async (args) => {
      seen.push(args as Record<string, unknown>);
      return visibleOnly(new Set([201, 202]))(args);
    };
    const { source, calls } = rankedSource([201, 202]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'a fox running', types: ['image'] }),
      user: VIEWER,
      collection: 'videos',
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([201, 202]);
    expect(seen.every((args) => JSON.stringify(args.types) === '["video"]')).toBe(true);
    // Every point is a clip: a media-type filter from the request is not passed on.
    expect(calls[0].filter.anyOf?.type).toBeUndefined();
  });

  it('a CSAM-flagged clip is not served', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([201, 202, 203]));
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 202 }]);
    const { source } = rankedSource([201, 202, 203]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'a fox running' }),
      user: VIEWER,
      collection: 'videos',
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([201, 203]);
  });

  it('hydration decides what is served', async () => {
    h.fakeGetAllImages = visibleOnly(new Set([201]));
    const { source } = rankedSource([201, 202]);
    const { items } = await searchSemanticImages({
      ...SESSION_VIEWS,
      input: input({ imageId: undefined, query: 'a fox running' }),
      user: VIEWER,
      collection: 'videos',
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([201]);
  });

  it('refuses search by upload, whose still is not comparable with clips', async () => {
    const { source, calls } = rankedSource([201]);
    await expect(
      searchSemanticImages({
        ...SESSION_VIEWS,
        input: input({ imageId: undefined }),
        user: VIEWER,
        collection: 'videos',
        candidateSource: source,
        uploadAnchor: { nsfwLevel: 1, imageUrl: 'https://cdn.example/x.jpeg' },
      })
    ).rejects.toThrow(/images only/);
    expect(calls).toEqual([]);
  });

  it('the Blocked level is dropped for a non-moderator who asks for it', async () => {
    const levels: Record<number, number> = { 201: 1, 202: 32 };
    h.fakeGetAllImages = async ({
      ids,
      browsingLevel,
    }: {
      ids: number[];
      browsingLevel?: number;
    }) => ({
      items: ids.filter((id) => ((browsingLevel ?? 0) & levels[id]) !== 0).map((id) => ({ id })),
      nextCursor: undefined,
    });
    const { source, calls } = rankedSource([201, 202]);
    const { items } = await searchSemanticImages({
      input: input({ imageId: undefined, query: 'a fox running', browsingLevel: 1 | 32 }),
      user: VIEWER,
      collection: 'videos',
      candidateSource: source,
    });
    expect(items.map((x) => x.id)).toEqual([201]);
    expect(calls[0].filter.gate).toMatchObject({ nsfwLevels: [1] });
  });

  it('a moderator keeps the Blocked level', async () => {
    const { source, calls } = rankedSource([]);
    await searchSemanticImages({
      input: input({ imageId: undefined, query: 'a fox running', browsingLevel: 1 | 32 }),
      user: { id: 501, isModerator: true } as SessionUser,
      asModerator: true,
      collection: 'videos',
      candidateSource: source,
    });
    expect(calls[0].filter.gate).toMatchObject({ nsfwLevels: [1, 32] });
  });

  it('a non-moderator asking for the Blocked level only gets nothing, not a wider search', async () => {
    const { source, calls } = rankedSource([201]);
    const { items } = await searchSemanticImages({
      input: input({ imageId: undefined, query: 'a fox running', browsingLevel: 32 }),
      user: VIEWER,
      collection: 'videos',
      candidateSource: source,
    });
    expect(items).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('searches the videos collection by default, and images by default for image search', async () => {
    setEnv({ SEARCH_SERVICE_URL: 'http://search.test/', SEARCH_SERVICE_TOKEN: 'tok' });
    const collections: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      collections.push(JSON.parse(String(init.body)).collection);
      return Response.json({ query: 'q', corrected: 'q', changes: [], hits: [] });
    });
    try {
      h.fakeGetAllImages = visibleOnly(new Set());
      await searchSemanticImages({
        input: input({ imageId: undefined, query: 'a fox running' }),
        user: VIEWER,
        collection: 'videos',
      });
      await searchSemanticImages({
        input: input({ imageId: undefined, query: 'a hare' }),
        user: VIEWER,
      });
      expect(collections).toEqual(['videos', 'images']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
