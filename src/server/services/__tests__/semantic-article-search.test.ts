import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type { CandidateFilter, CandidateSource } from '~/server/services/semantic-search-client';
import type { SessionUser } from '~/types/session';
import { stripBlockedForNonModerator } from '~/server/utils/browsing-level';
import { describeSemanticAuditContract } from './semantic-audit.harness';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { setEnv } from '~/__tests__/mocks/env.mock';

const h = vi.hoisted(() => ({
  recordAudit: vi.fn(),
  fetched: [] as number[][],
  // The feed filters each hydration was asked for.
  fetchArgs: [] as Record<string, unknown>[],
  follows: [] as number[],
  // Ratings by article id; PG when not named.
  coverLevels: {} as Record<number, number>,
  pictureLevels: {} as Record<number, number>,
  // Block state by article id; a scanned, unblocked cover when not named.
  coverBlocks: {} as Record<number, { ingestion: string; blockedFor: string | null }>,
  stripBenignPhrases: vi.fn(async (text: string) => text),
  includesInappropriate:
    vi.fn<(input: { prompt?: string }, nsfw?: boolean) => 'minor' | 'poi' | false>(),
  includesPoi: vi.fn<(prompt?: string) => string | false>(),
  includesMinor: vi.fn<(prompt?: string) => boolean>(),
  addons: [] as unknown[],
  isFlipt: vi.fn<(flag: string) => Promise<boolean>>(),
  evalBoolean: vi.fn<() => { enabled: unknown }>(),
  fliptClient: null as null | { evaluateBoolean: () => { enabled: unknown } },
}));
vi.mock('~/server/services/semantic-search-audit.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordSemanticAudit: h.recordAudit,
  recordRefusedSemanticAudit: h.recordAudit,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: h.isFlipt,
  ensureFliptInitialized: async () => undefined,
  getFliptClientSync: () => h.fliptClient,
}));

vi.mock('~/server/services/blocklist.service', () => ({
  stripBenignPhrases: h.stripBenignPhrases,
}));
vi.mock('~/server/services/search-query-rules', () => ({ matchesQueryRule: async () => false }));
vi.mock('~/utils/metadata/audit', () => ({
  includesNsfw: () => false,
  includesInappropriate: h.includesInappropriate,
  includesPoi: h.includesPoi,
  includesMinor: h.includesMinor,
}));
vi.mock('~/server/services/system-cache', () => ({
  getBrowsingSettingAddons: async () => h.addons,
}));

vi.mock('~/server/redis/caches', () => ({ getUserFollows: async () => h.follows }));

// The feed's fetch path: every id it is asked for comes back, owned by `owner(id)`.
const owner = (id: number) => (id >= 20 ? 7 : id);
vi.mock('~/server/services/article.service', () => ({
  getArticles: async (args: { ids: number[] }) => {
    const { ids } = args;
    h.fetched.push(ids);
    h.fetchArgs.push(args);
    return {
      items: ids.map((id) => ({
        id,
        user: {
          id: owner(id),
          image: `image-${id}`,
          profilePicture: { id: id * 100, nsfwLevel: h.pictureLevels[id] ?? 1 },
        },
        coverImage:
          id === 13
            ? undefined
            : {
                id: id * 10,
                tags: [],
                nsfwLevel: h.coverLevels[id] ?? 1,
                ...(h.coverBlocks[id] ?? { ingestion: 'Scanned', blockedFor: null }),
              },
      })),
    };
  },
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  getAllHiddenForUser: async () => ({
    hiddenUsers: [{ id: 901 }],
    blockedUsers: [],
    blockedByUsers: [],
    hiddenTags: [
      { id: 801, hidden: true },
      { id: 802, hidden: false },
    ],
  }),
}));

const { searchSemanticArticles, MAX_HITS_PER_USER } = await import(
  '~/server/services/semantic-article-search.service'
);

// What the site's eligibility re-check reads. Article 11 is unlisted, 12's owner is banned, 14's
// owner is deleted: Qdrant can still propose all three.
const SCHEMA = `
  CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published');
  CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable');
  CREATE TABLE "User" (id int PRIMARY KEY, "bannedAt" timestamp(3), "deletedAt" timestamp(3));
  CREATE TABLE "Article" (
    id int PRIMARY KEY, "userId" int NOT NULL REFERENCES "User"(id), unlisted boolean NOT NULL,
    "publishedAt" timestamp(3), status "ArticleStatus" NOT NULL,
    ingestion "ArticleIngestionStatus" NOT NULL, "tosViolation" boolean NOT NULL,
    availability "Availability" NOT NULL, title text NOT NULL DEFAULT ''
  );
`;
const ELIGIBLE = `now(), 'Published', 'Scanned', false, 'Public'`;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
  await harness.pg.exec(`
    INSERT INTO "User" VALUES (7, NULL, NULL), (10, NULL, NULL), (11, NULL, NULL),
      (12, now(), NULL), (13, NULL, NULL), (14, NULL, now());
    INSERT INTO "Article" VALUES (10, 10, false, ${ELIGIBLE}), (11, 11, true, ${ELIGIBLE}),
      (12, 12, false, ${ELIGIBLE}), (13, 13, false, ${ELIGIBLE}), (14, 14, false, ${ELIGIBLE});
    INSERT INTO "Article" SELECT g, 7, false, ${ELIGIBLE} FROM generate_series(20, 25) g;
  `);
});
afterAll(() => harness.stop());

let sent: CandidateFilter[];
// `wordMatches`: the points holding every query word (`allWords`), in their similarity order.
const ranking =
  (ids: number[], correctedQuery?: string, wordMatches: number[] = []): CandidateSource =>
  async ({ filter, offset, limit }) => {
    sent.push(filter);
    const excluded = new Set(filter.excludedIds);
    const pool = (filter.allWords ? wordMatches : ids).filter((id) => !excluded.has(id));
    return { ids: pool.slice(offset, offset + limit), correctedQuery };
  };

beforeEach(() => {
  installFakeCacheRedis();
  h.isFlipt.mockReset().mockResolvedValue(false);
  h.evalBoolean.mockReset().mockReturnValue({ enabled: false });
  h.fliptClient = { evaluateBoolean: () => h.evalBoolean() };
  sent = [];
  h.fetched = [];
  h.fetchArgs = [];
  h.follows = [];
  h.coverLevels = {};
  h.pictureLevels = {};
  h.coverBlocks = {};
  h.stripBenignPhrases.mockReset().mockImplementation(async (text: string) => text);
  h.includesInappropriate.mockReset().mockReturnValue(false);
  h.includesPoi.mockReset().mockReturnValue(false);
  h.includesMinor.mockReset().mockReturnValue(false);
  h.addons = [];
  dbMock.dbRead.article.findMany.mockImplementation((args: never) =>
    harness.prisma.article.findMany(args)
  );
  // Calls are asserted per test, so none may carry over from an earlier one.
  dbMock.dbRead.articleEngagement.findMany.mockClear();
  dbMock.dbRead.collectionItem.findMany.mockClear();
});

// The database lives for the whole file; a test that retitles articles must not rank a later one.
afterEach(() => harness.pg.exec(`UPDATE "Article" SET title = ''`));

const MOD = { id: 501, isModerator: true } as SessionUser;
const search = (ids: number[], browsingLevel = 1, user?: SessionUser) =>
  searchSemanticArticles({
    input: { query: 'guide', browsingLevel, limit: 10 },
    user,
    asModerator: true,
    candidateSource: ranking(ids),
  });

describe('semantic article search', () => {
  it('re-checks eligibility: never shows an unlisted, banned-owner or deleted-owner article', async () => {
    const { items } = await search([11, 12, 14, 10]);
    expect(items.map((a) => a.id)).toEqual([10]);
    // The feed's fetch path is only asked for what passed the re-check.
    expect(h.fetched).toEqual([[10]]);
  });

  it('keeps rank order, caps one creator per page, and drops an article with no card image', async () => {
    const { items } = await search([20, 13, 21, 10, 22, 23, 24]);
    expect(items.map((a) => a.id)).toEqual([20, 21, 10, 22]);
    expect(items.filter((a) => a.user.id === 7)).toHaveLength(MAX_HITS_PER_USER);
  });

  describe('ratings of what a card shows', () => {
    it("drops an article whose cover is outside the viewer's levels, and keeps it inside them", async () => {
      h.coverLevels = { 20: 2 };
      expect((await search([20, 10])).items.map((a) => a.id)).toEqual([10]);
      expect((await search([20, 10], 3)).items.map((a) => a.id)).toEqual([20, 10]);
    });

    it('does not count a dropped article toward its creator', async () => {
      h.coverLevels = { 20: 2, 21: 2 };
      const { items } = await search([20, 21, 22, 23, 24]);
      expect(items.map((a) => a.id)).toEqual([22, 23, 24]);
    });

    it("withholds an author picture outside the viewer's levels, with its unrated fallback", async () => {
      h.pictureLevels = { 20: 4 };
      const { items } = await search([20, 10]);
      expect(items.map((a) => a.user)).toEqual([
        { id: 7, image: null, profilePicture: null },
        { id: 10, image: 'image-10', profilePicture: { id: 1000, nsfwLevel: 1 } },
      ]);
      const wider = await search([20], 5);
      expect(wider.items[0].user.profilePicture).toEqual({ id: 2000, nsfwLevel: 4 });
    });

    it('withholds an unrated author picture from everyone but its owner', async () => {
      h.pictureLevels = { 10: 0 };
      const pictureFor = async (id: number) =>
        (await search([10], 1, { id } as SessionUser)).items[0].user.profilePicture;
      expect(await pictureFor(99)).toBeNull();
      expect(await pictureFor(10)).toEqual({ id: 1000, nsfwLevel: 0 });
    });

    it('lists an unrated article for its author and moderators only', async () => {
      h.coverLevels = { 10: 0 };
      const listedFor = async (user?: SessionUser) => (await search([10], 1, user)).items.length;
      expect(await listedFor()).toBe(0);
      expect(await listedFor({ id: 99 } as SessionUser)).toBe(0);
      expect(await listedFor({ id: 10 } as SessionUser)).toBe(1);
      expect(await listedFor(MOD)).toBe(1);
    });

    it.each([
      ['with a reason', { ingestion: 'Scanned', blockedFor: 'tos' }],
      ['whose reason is withheld', { ingestion: 'Blocked', blockedFor: null }],
    ])('lists no article with a blocked cover %s, rated or not', async (_, block) => {
      h.coverBlocks = { 10: block };
      for (const user of [{ id: 10 } as SessionUser, MOD]) {
        for (const level of [1, 0]) {
          h.coverLevels = { 10: level };
          expect((await search([10, 20], 1, user)).items.map((a) => a.id)).toEqual([20]);
        }
      }
    });
  });

  it('ranks the articles holding every query word first, those titled with them ahead', async () => {
    await harness.pg.exec(`
      UPDATE "Article" SET title = CASE id
        WHEN 10 THEN 'Anima LoRA train settings'
        WHEN 21 THEN 'Anima Ports!'
        WHEN 22 THEN 'Anima Training, a guide'
        ELSE 'Something else' END;
    `);
    const { items } = await searchSemanticArticles({
      input: { query: 'anima train', browsingLevel: 1, limit: 10 },
      asModerator: false,
      // By meaning: 23 and 21 first. 21, 22 and 10 hold both words, 21 only in its body.
      candidateSource: ranking([23, 21, 22, 10], undefined, [21, 22, 10]),
    });
    // Whole title words, then title words starting with them, then the body match, then the rest.
    expect(items.map((a) => a.id)).toEqual([10, 22, 21, 23]);
    expect(sent[0].allWords).toEqual({ key: 'search_text', text: 'anima train' });
  });

  describe('a level after stripBlockedForNonModerator, which the procedure middleware runs', () => {
    const VIEWER = { id: 500, isModerator: false } as SessionUser;
    const askedLevels = async (browsingLevel: number, user: SessionUser) => {
      const input = { browsingLevel };
      stripBlockedForNonModerator(input, user.isModerator);
      await search([10], input.browsingLevel, user);
      return (sent[0]?.gate as { nsfwLevels?: number[] } | undefined)?.nsfwLevels;
    };

    it('asks for an XXX article for a non-moderator (control)', async () => {
      expect(await askedLevels(16, VIEWER)).toEqual([16]);
    });

    it('never asks for a Blocked article for a non-moderator', async () => {
      expect(await askedLevels(16 | 32, VIEWER)).toEqual([16]);
    });

    it('asks for it for a moderator', async () => {
      expect(await askedLevels(16 | 32, MOD)).toEqual([16, 32]);
    });
  });

  it("asks the service for the viewer's browsing level, without hidden users or tags", async () => {
    await search([10], 1 | 4, MOD);
    expect(sent[0]).toMatchObject({
      gate: { kind: 'level', nsfwLevels: [1, 4] },
      excludedUserIds: [901],
      excludedTagIds: [801],
    });
  });
});

describe('semantic article search refinements', () => {
  // A refinement that names nothing must narrow to nothing, never fall back to every article.
  const refined = (input: { usernames?: string[]; tagNames?: string[] }) =>
    searchSemanticArticles({
      input: { query: 'guide', browsingLevel: 1, limit: 10, ...input },
      asModerator: true,
      candidateSource: ranking([10]),
    });

  it('returns nothing for a username that does not exist, without asking the service', async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([] as never);
    expect((await refined({ usernames: ['nobody'] })).items).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('returns nothing when any named tag does not exist, without asking the service', async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: 1 }] as never);
    expect((await refined({ tagNames: ['anime', 'missing'] })).items).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('searches with the ids of names that all exist', async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([{ id: 10 }] as never);
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: 1 }] as never);
    await refined({ usernames: ['someone'], tagNames: ['anime'] });
    expect(sent[0]).toMatchObject({ userIds: [10], tagIds: [1] });
  });
});

describe("the articles feed's filters", () => {
  const feedSearch = (input: Partial<Parameters<typeof searchSemanticArticles>[0]['input']>) =>
    searchSemanticArticles({
      input: { query: 'guide', browsingLevel: 1, limit: 10, ...input },
      user: { id: 5, isModerator: false } as SessionUser,
      asModerator: true,
      candidateSource: ranking([10, 11]),
    });

  it("narrows the index to the feed's tags, beside any named ones", async () => {
    dbMock.dbRead.tag.findMany.mockResolvedValue([{ id: 1 }] as never);
    await feedSearch({ tagIds: [4], tagNames: ['anime'] });
    expect(sent[0].tagIds).toEqual([1, 4]);
  });

  it("bounds the published date by the feed's period, to the hour, and not for all time", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-16T10:37:00Z'), toFake: ['Date'] });
    try {
      await feedSearch({ period: MetricTimeframe.Week });
      expect(sent[0].range).toEqual({ key: 'publishedAt', gte: '2026-11-09T10:00:00.000Z' });
      sent = [];
      await feedSearch({ period: MetricTimeframe.AllTime });
      expect(sent[0].range).toEqual({ key: 'publishedAt', gte: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  it('narrows the index to the creators the viewer follows', async () => {
    h.follows = [7, 8];
    await feedSearch({ followed: true });
    expect(sent[0].userIds).toEqual([7, 8]);
  });

  it('finds nothing in Followed for a viewer who follows no one, without asking the service', async () => {
    expect((await feedSearch({ followed: true })).items).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('leaves a very long follow list to hydration rather than the index filter', async () => {
    h.follows = Array.from({ length: 1001 }, (_, i) => i + 1);
    await feedSearch({ followed: true });
    expect(sent[0].userIds).toBeUndefined();
    expect(h.fetchArgs[0]).toMatchObject({ followed: true });
  });

  // The viewer's Bookmarked/Hidden list and the collection, as getArticles reads them.
  const lists = (over: { engaged?: number[]; collected?: number[] }) => {
    dbMock.dbRead.articleEngagement.findMany.mockResolvedValue(
      (over.engaged ?? []).map((articleId) => ({ articleId })) as never
    );
    dbMock.dbRead.collectionItem.findMany.mockResolvedValue(
      (over.collected ?? []).map((articleId) => ({ articleId })) as never
    );
  };

  it("narrows the index to the viewer's bookmarks, so a short list is not a page of misses", async () => {
    lists({ engaged: [10, 20] });
    await feedSearch({ favorites: true });
    expect(sent[0].ids).toEqual([10, 20]);
    expect(dbMock.dbRead.articleEngagement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 5, type: 'Favorite' } })
    );
  });

  it('narrows the index to the hidden list in the Hidden view', async () => {
    lists({ engaged: [11] });
    await feedSearch({ hidden: true });
    expect(sent[0].ids).toEqual([11]);
    expect(dbMock.dbRead.articleEngagement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 5, type: 'Hide' } })
    );
  });

  it("narrows the index to the collection's articles, within the bookmarks when both apply", async () => {
    lists({ engaged: [10, 20, 21], collected: [21, 10, 30] });
    await feedSearch({ favorites: true, collectionId: 9 });
    expect(sent[0].ids).toEqual([10, 21]);
  });

  it('finds nothing for an empty list, without asking the service', async () => {
    lists({ engaged: [10], collected: [20] });
    expect((await feedSearch({ favorites: true, collectionId: 9 })).items).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('leaves a very long list to hydration rather than the index filter', async () => {
    lists({ collected: Array.from({ length: 1001 }, (_, i) => i + 1) });
    await feedSearch({ collectionId: 9 });
    expect(sent[0].ids).toBeUndefined();
    expect(h.fetchArgs[0]).toMatchObject({ collectionId: 9 });
    // Reads one past the cap, never the whole collection.
    expect(dbMock.dbRead.collectionItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { collectionId: 9, articleId: { not: null } },
        take: 1001,
      })
    );
  });

  it('narrows by the short list alone when the other is past the cap', async () => {
    // The long list lacks 10: intersecting it in would leave nothing.
    lists({ engaged: Array.from({ length: 1001 }, (_, i) => i + 100), collected: [10] });
    await feedSearch({ favorites: true, collectionId: 9 });
    expect(sent[0].ids).toEqual([10]);
    expect(dbMock.dbRead.articleEngagement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1001 })
    );
  });

  it("reads no one's bookmarks for a signed-out visitor", async () => {
    lists({ engaged: [10] });
    await searchSemanticArticles({
      input: { query: 'guide', browsingLevel: 1, limit: 10, favorites: true, hidden: true },
      asModerator: true,
      candidateSource: ranking([10]),
    });
    expect(dbMock.dbRead.articleEngagement.findMany).not.toHaveBeenCalled();
    expect(sent[0].ids).toBeUndefined();
  });

  it("hydrates through the feed's views of the viewer's lists", async () => {
    h.follows = [10];
    lists({ engaged: [10], collected: [10] });
    await feedSearch({ followed: true, favorites: true, hidden: true, collectionId: 9 });
    expect(h.fetchArgs[0]).toMatchObject({
      followed: true,
      favorites: true,
      hidden: true,
      collectionId: 9,
    });
    // Bookmarked wins over Hidden, as in getArticles.
    expect(dbMock.dbRead.articleEngagement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 5, type: 'Favorite' } })
    );
  });
});

describe('semantic article search: the query audit and the browsing level', () => {
  const VIEWER = { id: 500, isModerator: false } as SessionUser;
  const run = (
    over: {
      browsingLevel?: number;
      user?: SessionUser;
      correctedQuery?: string;
      spellcheck?: false;
    } = {}
  ) => {
    const track = { action: vi.fn().mockResolvedValue(undefined) };
    return searchSemanticArticles({
      input: {
        query: 'guide',
        browsingLevel: over.browsingLevel ?? 1,
        limit: 10,
        ...(over.spellcheck === false && { spellcheck: false }),
      },
      user: 'user' in over ? over.user : VIEWER,
      asModerator: true,
      track,
      candidateSource: ranking([10], over.correctedQuery),
    }).then((result) => ({ result, track }));
  };

  it('refuses a minor query for a moderator, before asking the service', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { result } = await run({ browsingLevel: 31, user: MOD });
    expect(result).toEqual({
      items: [],
      nextCursor: undefined,
      correctedQuery: undefined,
      refused: true,
      refusedBy: 'minor',
    });
    expect(sent).toHaveLength(0);
  });

  it('judges a moderator without the moderator view (a scoped key) as anyone', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    // Each search gets its own query text: the candidate cache writes fire-and-forget, so another
    // case's 'guide' block can land in this case's store and turn a request into a cache hit.
    const search = (query: string, user: SessionUser) =>
      searchSemanticArticles({
        input: { query, browsingLevel: 31, limit: 10 },
        user,
        asModerator: false,
        candidateSource: ranking([10]),
      });
    // The gate an ordinary signed-in viewer's requests carry: what "as anyone" means.
    await search('viewer scope reference', VIEWER);
    const anyone = sent.map((f) => f.gate);
    expect(anyone).toHaveLength(2);
    sent = [];

    const result = await search('moderator scope check', MOD);
    expect(result.items.map((a) => a.id)).toEqual([10]);
    // Word matches first (#11708), then by meaning: both asked, neither with the moderator view.
    expect(sent.map((f) => f.allWords)).toEqual([
      { key: 'search_text', text: 'moderator scope check' },
      undefined,
    ]);
    expect(sent.map((f) => f.gate)).toEqual(anyone);
  });

  it('searches a minor query for a non-moderator instead of refusing it, and records it', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const { result, track } = await run({ browsingLevel: 31 });
    expect(result.items.map((a) => a.id)).toEqual([10]);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  it('refuses a POI verdict for a moderator at NSFW levels, and records a masked minor match', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    h.includesMinor.mockReturnValue(true);
    const { result, track } = await run({ browsingLevel: 31, user: MOD });
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), true);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  it("refuses a person-of-interest query when the viewer's add-on disables them", async () => {
    h.addons = [{ type: 'some', nsfwLevels: [1], disablePoi: true }];
    h.includesPoi.mockReturnValue('someone');
    const { result } = await run();
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('refuses a person-of-interest query from a non-moderator with no add-on', async () => {
    h.includesPoi.mockReturnValue('someone');
    const { result } = await run();
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('counts each flagged query by verdict and stage', async () => {
    const { register } = await import('prom-client');
    const count = async () =>
      (
        (await register.getSingleMetric('semantic_search_query_verdicts_total')?.get())?.values ??
        []
      )
        .filter((v) => v.labels.verdict === 'poi' && v.labels.stage === 'query')
        .reduce((n, v) => n + v.value, 0);
    const before = await count();
    h.includesPoi.mockReturnValue('someone');
    await run();
    expect(await count()).toBe(before + 1);
  });

  it('lets a moderator with no add-on search a person-of-interest query', async () => {
    h.includesPoi.mockReturnValue('someone');
    const { result } = await run({ user: MOD });
    expect(result.items.map((a) => a.id)).toEqual([10]);
  });

  it('refuses when the benign list cannot be read', async () => {
    h.stripBenignPhrases.mockRejectedValue(new Error('redis down'));
    const { result } = await run();
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['all levels', 31, [1, 2]],
    ['NSFW levels only', 4 | 8, [1]],
  ])('clamps a non-moderator asking for %s to the safe levels', async (_name, level, expected) => {
    h.evalBoolean.mockReturnValue({ enabled: true });
    await run({ browsingLevel: level });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: expected });
    expect(h.includesInappropriate).toHaveBeenLastCalledWith(expect.anything(), false);
  });

  it('clamps a signed-out visitor too', async () => {
    h.evalBoolean.mockReturnValue({ enabled: true });
    await run({ browsingLevel: 31, user: undefined });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: [1, 2] });
  });

  it('lifts the clamp when the key is present and disabled', async () => {
    h.evalBoolean.mockReturnValue({ enabled: false });
    await run({ browsingLevel: 31 });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: [1, 2, 4, 8, 16] });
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
    await run({ browsingLevel: 31 });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: [1, 2] });
  });

  it("applies the level's add-on tag exclusions server-side", async () => {
    h.addons = [{ type: 'some', nsfwLevels: [4], excludedTagIds: [9001] }];
    await run({ browsingLevel: 31 });
    expect(sent[0].excludedTagIds).toContain(9001);
  });

  it('recomputes the add-ons at the narrowed level', async () => {
    h.addons = [{ type: 'none', nsfwLevels: [4, 8, 16], excludedTagIds: [9200] }];
    h.includesInappropriate.mockReturnValue('minor');
    await run({ browsingLevel: 31 });
    expect(sent[0].excludedTagIds).toContain(9200);
  });

  it('narrows a minor query to the safe levels once the clamp is off', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    await run({ browsingLevel: 31 });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: [1, 2] });
  });

  it("refuses when the service's spelling correction fails the audit", async () => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'corrected' ? 'minor' : false
    );
    const { register } = await import('prom-client');
    const counted = async () =>
      (
        (await register.getSingleMetric('semantic_search_query_verdicts_total')?.get())?.values ??
        []
      )
        .filter((v) => v.labels.verdict === 'minor' && v.labels.stage === 'correction')
        .reduce((n, v) => n + v.value, 0);
    const before = await counted();
    const { result, track } = await run({ correctedQuery: 'corrected' });
    expect(result).toMatchObject({ items: [], correctedQuery: undefined });
    expect(await counted()).toBe(before + 1);
    expect(h.fetched).toEqual([]);
    expect(track.action).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CSAM_Help_Triggered' })
    );
  });

  it('searched as typed, still refuses a refused query before asking the service', async () => {
    h.includesPoi.mockReturnValue('someone');
    const { result } = await run({ spellcheck: false });
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('searched as typed, asks the service for the text with its spelling correction off', async () => {
    const queries: unknown[] = [];
    await searchSemanticArticles({
      input: { query: 'Shikata nee', browsingLevel: 1, limit: 10, spellcheck: false },
      user: VIEWER,
      asModerator: true,
      candidateSource: async ({ query }) => {
        queries.push(query);
        return { ids: [] };
      },
    });
    expect(queries[0]).toEqual({ text: 'Shikata nee', spellcheck: false });
  });

  it('shows results for a spelling correction that passes the audit', async () => {
    const { result } = await run({ correctedQuery: 'corrected' });
    expect(result.items.map((a) => a.id)).toEqual([10]);
    expect(result.correctedQuery).toBe('corrected');
  });
});

// The cover's review detail goes only to a moderator on a session or a full-access personal key;
// for anyone else getArticles strips it (article-cover-unscanned.test.ts). A scoped personal key is
// refused this route outright (it needs Full), so the credential that reaches it without the
// moderator view is a full-scope app token. Through the real router.
describe.each([
  ['a session', { apiKeyId: null, tokenScope: TokenScope.Full }, true],
  [
    'an app token',
    {
      apiKeyId: 9,
      apiKeyType: 'Access',
      subject: { type: 'oauth', id: 'client-1' },
      tokenScope: TokenScope.Full,
    },
    false,
  ],
])('semantic article search for a moderator on %s', (_label, credential, asModerator) => {
  beforeEach(() => {
    setEnv({ SEARCH_SERVICE_URL: 'http://search.test/' });
    // Article 10 matches, unless the request excludes it (the rest after the word matches).
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const { filter } = JSON.parse(init.body) as { filter: { must_not: { has_id?: number[] }[] } };
      const excluded = filter.must_not.some((c) => c.has_id?.includes(10));
      return Response.json({ corrected: 'guide', changes: [], hits: excluded ? [] : [{ id: 10 }] });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it(`hydrates covers as a moderator: ${asModerator}`, async () => {
    const { semanticArticleSearchRouter } = await import(
      '~/server/routers/semantic-article-search.router'
    );
    const caller = semanticArticleSearchRouter.createCaller({
      acceptableOrigin: true,
      user: { id: 501, isModerator: true, muted: false, onboarding: 0x1f },
      ...credential,
      req: { headers: { host: 'example.test' } },
      features: { semanticArticleSearch: true, trpcFlagGuardPerRequest: true },
      track: { search: async () => undefined, action: async () => undefined },
    } as never);

    await caller.search({ query: 'guide', browsingLevel: 1, limit: 10 } as never);

    expect(h.fetched).toEqual([[10]]);
    expect(h.fetchArgs[0]).toMatchObject({ asModerator });
  });
});

describeSemanticAuditContract({
  index: 'articles',
  run: ({ source, user, cursor }) =>
    searchSemanticArticles({
      input: { query: 'guide', browsingLevel: 1, limit: 10, cursor },
      user,
      asModerator: true,
      candidateSource: source,
    }),
  ids: [10, 20],
  recorded: h.recordAudit,
  narrowToMinor: () => h.includesInappropriate.mockReturnValue('minor'),
  refuse: () => h.includesInappropriate.mockReturnValue('poi'),
  ownCache: true,
});
