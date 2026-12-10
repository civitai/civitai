import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { ModelSort, NsfwLevel } from '~/server/common/enums';
import type { SemanticModelSearchInput } from '~/server/schema/semantic-model-search.schema';
import { semanticModelSearchSchema } from '~/server/schema/semantic-model-search.schema';
import type * as SearchClient from '~/server/services/semantic-search-client';
import type { CandidateFilter, CandidateSource } from '~/server/services/semantic-search-client';
import { canonicalHashFileArgs } from '~/server/utils/canonical-hash-file';
import { MetricTimeframe, ModelType } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';
import { describeSemanticAuditContract } from './semantic-audit.harness';

// The index lags Postgres: a model unpublished, made private or re-rated a moment ago can still be
// a candidate. The search shows only what the models feed's own query returns for the candidates.

type FeedCall = {
  input: Record<string, unknown>;
  user?: SessionUser;
  onlyModelIds?: number[];
  imagesPerModel?: number;
};

const h = vi.hoisted(() => ({
  recordAudit: vi.fn(),
  // The ids the feed's query returns, as getModelsWithImagesAndModelVersions would.
  visible: new Set<number>(),
  calls: [] as FeedCall[],
  isPrivate: false,
  // Models whose last version is older than any period but All Time.
  outOfPeriod: new Set<number>(),
  nextCursor: undefined as string | undefined,
  includesInappropriate:
    vi.fn<(input: { prompt?: string }, nsfw?: boolean) => 'minor' | 'poi' | false>(),
  hidden: {
    hiddenUsers: [{ id: 901 }],
    blockedUsers: [] as { id: number }[],
    blockedByUsers: [] as { id: number }[],
    hiddenTags: [] as { id: number; hidden: boolean }[],
    hiddenModels: [{ id: 7, hidden: true }],
  },
  users: new Map<string, number>([['someone', 42]]),
  // Weights-locked version ids, as the lock read returns them from Postgres.
  locked: [] as number[],
  // Name and counts per model, as the name-match ordering reads them from Postgres.
  models: new Map<
    number,
    { name: string; thumbsUpCount: number; downloadCount: number; exactTag?: boolean }
  >(),
}));

vi.mock('~/server/services/semantic-search-audit.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordSemanticAudit: h.recordAudit,
  recordRefusedSemanticAudit: h.recordAudit,
}));
vi.mock('~/server/services/model.service', () => ({
  getModelsWithImagesAndModelVersions: async (args: FeedCall) => {
    h.calls.push(args);
    const { period, periodMode } = args.input;
    const periodApplies = period !== MetricTimeframe.AllTime && periodMode !== 'stats';
    const ids = (args.onlyModelIds ?? []).filter(
      (id) => h.visible.has(id) && !(periodApplies && h.outOfPeriod.has(id))
    );
    // The feed's order, not the candidates': hydration must not decide the ranking.
    return {
      items: [...ids].sort((a, b) => b - a).map((id) => ({ id })),
      isPrivate: h.isPrivate,
      nextCursor: h.nextCursor,
    };
  },
}));
vi.mock('~/server/services/semantic-search-client', async (importOriginal) => ({
  ...(await importOriginal<typeof SearchClient>()),
  resolveUserIds: async (names: string[]) => names.flatMap((n) => h.users.get(n) ?? []),
}));
vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registerCounter: () => ({ inc: vi.fn() }),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: async () => false,
  ensureFliptInitialized: async () => undefined,
  // The non-moderator clamp off, so the requested levels reach the index.
  getFliptClientSync: () => ({ evaluateBoolean: () => ({ enabled: false }) }),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  stripBenignPhrases: async (text: string) => text,
}));
vi.mock('~/server/services/search-query-rules', () => ({ matchesQueryRule: async () => false }));
vi.mock('~/utils/metadata/audit', () => ({
  includesNsfw: () => false,
  includesInappropriate: h.includesInappropriate,
  includesPoi: () => false,
  includesMinor: () => false,
}));
vi.mock('~/server/services/system-cache', () => ({ getBrowsingSettingAddons: async () => [] }));
vi.mock('~/server/services/user-preferences.service', () => ({
  getAllHiddenForUser: async () => h.hidden,
}));

const { searchSemanticModels } = await import('~/server/services/semantic-model-search.service');

const { PG, PG13, R } = NsfwLevel;
const VIEWER = { id: 500, isModerator: false } as SessionUser;
const OPTIONS = { imagesPerModel: 4 } as Parameters<typeof searchSemanticModels>[0]['queryOptions'];

const input = (over: Partial<SemanticModelSearchInput> = {}) =>
  semanticModelSearchSchema.parse({ query: 'anime', browsingLevel: PG, ...over });

let sent: CandidateFilter[];
// The index: `ids` in similarity order; `words` the points whose text holds every query word.
const ranking =
  (ids: number[], correctedQuery?: string, words: number[] = []): CandidateSource =>
  async ({ filter, offset, limit }) => {
    sent.push(filter);
    const excluded = new Set(filter.excludedIds ?? []);
    const pool = ids.filter((id) => !excluded.has(id) && (!filter.allWords || words.includes(id)));
    return { ids: pool.slice(offset, offset + limit), correctedQuery };
  };

const run = (
  ids: number[],
  over: Partial<SemanticModelSearchInput> = {},
  user: SessionUser | undefined = VIEWER,
  correctedQuery?: string
) =>
  searchSemanticModels({
    asModerator: true,
    input: input(over),
    user,
    queryOptions: OPTIONS,
    candidateSource: ranking(ids, correctedQuery),
  });

// Only a page that found a hash carries the key; a refused page has no such field at all.
const hashMatchOf = (result: object) => ('hashMatch' in result ? result.hashMatch : undefined);

beforeEach(() => {
  installFakeCacheRedis();
  h.visible = new Set();
  h.calls = [];
  h.isPrivate = false;
  h.outOfPeriod = new Set();
  h.nextCursor = undefined;
  h.models = new Map();
  h.locked = [];
  dbMock.dbRead.$queryRaw.mockImplementation(async (sql: TemplateStringsArray, ...values) => {
    // The lock read is one Prisma.sql object with no array value; the name-match read binds its ids.
    if (String((sql as { sql?: string }).sql).includes('flags'))
      return h.locked.map((id) => ({ id }));
    return (values.find(Array.isArray) as number[]).flatMap((id) => {
      const model = h.models.get(id);
      return model ? [{ id, ...model }] : [];
    });
  });
  h.includesInappropriate.mockReset().mockReturnValue(false);
  sent = [];
});

describe('hydration through the models feed', () => {
  it("shows only what the feed's query returns, in the index's order", async () => {
    h.visible = new Set([1, 3, 4]);
    const result = await run([1, 2, 3, 4]);
    expect(result.items.map((m) => m.id)).toEqual([1, 3, 4]);
  });

  it("narrows the feed's query to the candidates, with the feed's options and no text query", async () => {
    h.visible = new Set([1]);
    await run([1, 2], {
      followed: true,
      fileFormats: ['SafeTensor'],
      sort: ModelSort.HighestRated,
    });
    const [call] = h.calls;
    expect(call.onlyModelIds).toEqual([1, 2]);
    expect(call.imagesPerModel).toBe(4);
    expect(call.input).toMatchObject({
      followed: true,
      fileFormats: ['SafeTensor'],
      sort: ModelSort.Newest,
      period: MetricTimeframe.AllTime,
      browsingLevel: PG,
    });
    expect(call.input).not.toHaveProperty('query');
    expect(call.input).not.toHaveProperty('ids');
  });

  it("keeps the viewer's hidden and blocked users out, beside the ones the feed sent", async () => {
    h.visible = new Set([1]);
    await run([1], { excludedUserIds: [77] });
    expect(h.calls[0].input.excludedUserIds).toEqual([77, 901]);
  });

  it('never shows a model the viewer hid, except in the Hidden view', async () => {
    h.visible = new Set([7, 8]);
    expect((await run([7, 8])).items.map((m) => m.id)).toEqual([8]);
    expect((await run([7, 8], { hidden: true })).items.map((m) => m.id)).toEqual([7, 8]);
  });

  it('reports a result that depends on the viewer', async () => {
    h.visible = new Set([1]);
    h.isPrivate = true;
    const onViewerDependent = vi.fn();
    await searchSemanticModels({
      asModerator: true,
      input: input(),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([1]),
      onViewerDependent,
    });
    expect(onViewerDependent).toHaveBeenCalled();
  });
});

describe('sort and period', () => {
  it("keeps Best match by default, whatever the viewer's saved feed sort", async () => {
    h.visible = new Set([1, 2, 3]);
    const result = await run([2, 1, 3], { sort: ModelSort.MostLiked });
    expect(result.items.map((m) => m.id)).toEqual([2, 1, 3]);
  });

  it("a search sort orders the best matches by the feed's own sort, and pages by its cursor", async () => {
    h.visible = new Set([1, 2, 3]);
    h.nextCursor = 'next';
    const result = await run([2, 1, 3], { searchSort: ModelSort.MostLiked, limit: 2 });
    // The fake feed orders by id, descending, as its sort.
    expect(result.items.map((m) => m.id)).toEqual([3, 2, 1]);
    expect(result.nextCursor).toBe('next');
    expect(h.calls[0].input).toMatchObject({ sort: ModelSort.MostLiked, limit: 2 });

    await run([2, 1, 3], { searchSort: ModelSort.MostLiked, cursor: 'next' });
    expect(h.calls[1].input.cursor).toBe('next');
  });

  it('sorts only the first SORT_POOL matches, less the hidden ones', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => i + 1);
    h.visible = new Set(ids);
    await run(ids, { searchSort: ModelSort.Newest });
    const pool = h.calls[0].onlyModelIds ?? [];
    expect(pool).toEqual(ids.slice(0, 500).filter((id) => id !== 7));
  });

  it('a period drops the models outside it, under Best match and under a sort', async () => {
    h.visible = new Set([1, 2, 3]);
    h.outOfPeriod = new Set([2]);
    const over = { period: MetricTimeframe.Week };
    expect((await run([1, 2, 3], over)).items.map((m) => m.id)).toEqual([1, 3]);
    const sorted = await run([1, 2, 3], { ...over, searchSort: ModelSort.MostDownloaded });
    expect(sorted.items.map((m) => m.id)).toEqual([3, 1]);
    // All Time keeps them.
    expect((await run([1, 2, 3])).items.map((m) => m.id)).toEqual([1, 2, 3]);
  });
});

describe('name and keyword matches', () => {
  it('rank a model whose text holds every query word ahead of closer meanings', async () => {
    h.visible = new Set([1, 2, 3, 9]);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'civetai' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([1, 2, 3, 9], undefined, [9]),
    });
    expect(result.items.map((m) => m.id)).toEqual([9, 1, 2, 3]);
    // Name matches are read first, then a model tagged with a query word fills the window.
    expect(sent.map((filter) => filter.allWords).filter(Boolean)).toEqual([
      { key: 'name', text: 'civetai' },
      { key: 'name', text: 'civetai', orAnyOf: { key: 'tags', values: ['civetai'] } },
    ]);
  });

  it('order the matches: exact name, whole words, word prefixes, then most liked', async () => {
    h.visible = new Set([1, 2, 3, 4, 5, 6]);
    h.models = new Map([
      // Tagged "style" and far more liked: a tag match on one word.
      [1, { name: 'Anime Style Pack', thumbsUpCount: 90_000, downloadCount: 1 }],
      [2, { name: 'Lucyon Style + Characters', thumbsUpCount: 10, downloadCount: 1 }],
      [3, { name: 'Lucyon-Styled Outfits', thumbsUpCount: 500, downloadCount: 1 }],
      [4, { name: 'lucyon  STYLE', thumbsUpCount: 0, downloadCount: 0 }],
      [5, { name: 'Lucyon Style v2', thumbsUpCount: 10, downloadCount: 900 }],
    ]);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'Lucyon Style' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      // In similarity order; 6 is a word match the database no longer has.
      candidateSource: ranking([1, 6, 2, 3, 4, 5], undefined, [1, 6, 2, 3, 4, 5]),
    });
    // 3 only starts a word with "style" ("Styled"), so the whole-word names 5 and 2 come first.
    expect(result.items.map((m) => m.id)).toEqual([4, 5, 2, 3, 1, 6]);
  });

  it('rank whole-word name matches above longer words that start with the query', async () => {
    h.visible = new Set([1, 2, 3, 4]);
    h.models = new Map([
      [1, { name: 'Kuroinu', thumbsUpCount: 9_000, downloadCount: 1 }],
      [2, { name: 'Kuro Style', thumbsUpCount: 20, downloadCount: 1 }],
      [3, { name: 'outfit of Kuro Matsumi', thumbsUpCount: 30, downloadCount: 1 }],
      [4, { name: 'Kuro', thumbsUpCount: 0, downloadCount: 0 }],
    ]);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'kuro' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([1, 2, 3, 4], undefined, [1, 2, 3, 4]),
    });
    expect(result.items.map((m) => m.id)).toEqual([4, 3, 2, 1]);
  });

  it('keep the exact name first for a quoted query', async () => {
    h.visible = new Set([1, 2, 3]);
    h.models = new Map([
      [1, { name: 'Kuroinu', thumbsUpCount: 9_000, downloadCount: 1 }],
      [2, { name: 'Kuro Style', thumbsUpCount: 20, downloadCount: 1 }],
      [3, { name: 'Kuro', thumbsUpCount: 0, downloadCount: 0 }],
    ]);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: '\u201ckuro\u201d' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([1, 2, 3], undefined, [1, 2, 3]),
    });
    expect(result.items.map((m) => m.id)).toEqual([3, 2, 1]);
  });

  it('rank a model tagged exactly the query above one tagged with one of its words', async () => {
    h.visible = new Set([1, 2, 3]);
    h.models = new Map([
      // Tagged "village", and more liked.
      [1, { name: 'Alcina Dimitrescu', thumbsUpCount: 325, downloadCount: 1 }],
      [2, { name: 'Nami (One Piece)', thumbsUpCount: 116, downloadCount: 1, exactTag: true }],
      [3, { name: 'Syrup Village Scenery', thumbsUpCount: 0, downloadCount: 0 }],
    ]);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'Syrup Village' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([1, 2, 3], undefined, [1, 2, 3]),
    });
    expect(result.items.map((m) => m.id)).toEqual([3, 2, 1]);
    // The whole query as a tag is read before any one of its words.
    expect(sent.map((filter) => filter.allWords?.orAnyOf?.values).filter(Boolean)).toEqual([
      ['syrup village'],
      ['syrup village', 'syrup', 'village'],
    ]);
  });

  it('order 500 matches, in blocks of at most 100', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => i + 1);
    const popular = 450; // Past the 200 most similar.
    let inFlight = 0;
    h.visible = new Set(ids);
    h.models = new Map(
      ids.map((id) => [id, { name: `wai ${id}`, thumbsUpCount: 0, downloadCount: 0 }])
    );
    h.models.set(popular, {
      name: 'WAI-illustrious-SDXL',
      thumbsUpCount: 50_000,
      downloadCount: 0,
    });
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'wai', limit: 5 }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: async (args) => {
        expect(args.limit).toBeLessThanOrEqual(100);
        // One block at a time: a pod has fewer search slots than a head has blocks.
        expect(++inFlight).toBe(1);
        await Promise.resolve();
        inFlight--;
        return ranking(ids, undefined, ids)(args);
      },
    });
    expect(result.items[0].id).toBe(popular);
  });

  it("carry the first block's spelling correction when the matches span blocks", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => i + 1);
    h.visible = new Set(ids);
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'wia' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: async (args) => ({
        ...(await ranking(ids, undefined, ids)(args)),
        correctedQuery: args.offset === 0 ? 'wai' : 'via',
      }),
    });
    expect(result.correctedQuery).toBe('wai');
  });

  it('keep the similarity order when the order lookup fails', async () => {
    h.visible = new Set([1, 2, 3]);
    dbMock.dbRead.$queryRaw.mockRejectedValue(new Error('replica timeout'));
    const result = await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'wai' }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: ranking([3, 1, 2], undefined, [3, 1, 2]),
    });
    expect(result.items.map((m) => m.id)).toEqual([3, 1, 2]);
    // Logged: a broken lookup would otherwise turn the ordering off unseen.
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', name: 'semantic-model-search' })
    );
  });
});

describe('the index filter', () => {
  it("carries the viewer's levels and the feed's type, base model and checkpoint filters", async () => {
    await run([], {
      browsingLevel: PG | R,
      types: [ModelType.LORA],
      baseModels: ['SDXL 1.0'],
      checkpointType: 'Merge',
    });
    expect(sent[0]).toMatchObject({
      gate: { kind: 'level', nsfwLevels: [PG, R] },
      anyOf: { type: [ModelType.LORA], baseModels: ['SDXL 1.0'], checkpointType: ['Merge'] },
    });
  });

  it('bounds the published date by whole days', async () => {
    await run([], { publishedFrom: '2026-01-01', publishedTo: '2026-01-31' });
    expect(sent[0].range).toEqual({
      key: 'publishedAt',
      gte: '2026-01-01T00:00:00.000Z',
      lte: '2026-01-31T23:59:59.999Z',
    });
  });

  it("narrows to the feed's user, and finds nothing for a user who doesn't exist", async () => {
    await run([], { username: 'someone' });
    expect(sent[0].userIds).toEqual([42]);
    const asked = sent.length;
    expect((await run([1], { username: 'nobody' })).items).toEqual([]);
    expect(sent).toHaveLength(asked);
  });
});

describe('the query audit', () => {
  it('refuses a flagged query before asking the index', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    const result = await run([1]);
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('searched as typed, still refuses a flagged query before asking the index', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    const result = await run([1], { spellcheck: false });
    expect(result.items).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('searched as typed, asks the index for the text with its spelling correction off', async () => {
    const queries: unknown[] = [];
    await searchSemanticModels({
      asModerator: true,
      input: input({ query: 'Shikata nee', spellcheck: false }),
      user: VIEWER,
      queryOptions: OPTIONS,
      candidateSource: async ({ query }) => {
        queries.push(query);
        return { ids: [] };
      },
    });
    expect(queries[0]).toEqual({ text: 'Shikata nee', spellcheck: false });
  });

  it("refuses when the service's spelling correction fails the audit", async () => {
    h.visible = new Set([1]);
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'flagged' ? 'poi' : false
    );
    const result = await run([1], {}, VIEWER, 'flagged');
    expect(result.items).toEqual([]);
  });

  it('searches the safe levels for a minor-meaning query from a non-moderator', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    await run([], { browsingLevel: PG | PG13 | R });
    expect(sent[0].gate.nsfwLevels).toEqual([PG, PG13]);
  });

  it('judges a moderator without the moderator view (a scoped key) as anyone', async () => {
    h.includesInappropriate.mockReturnValue('minor');
    const MOD = { id: 501, isModerator: true } as SessionUser;
    const asMod = (asModerator: boolean) =>
      searchSemanticModels({
        asModerator,
        input: input({ browsingLevel: PG | PG13 | R }),
        user: MOD,
        queryOptions: OPTIONS,
        candidateSource: ranking([]),
      });
    await asMod(true);
    expect(sent).toHaveLength(0);
    await asMod(false);
    expect(sent[0].gate.nsfwLevels).toEqual([PG, PG13]);
  });

  it('hydrates a moderator without the moderator view (a scoped key) as anyone', async () => {
    h.visible = new Set([1]);
    const MOD = { id: 501, isModerator: true } as SessionUser;
    for (const searchSort of [undefined, ModelSort.HighestRated]) {
      h.calls = [];
      await searchSemanticModels({
        asModerator: false,
        input: input({ searchSort }),
        user: MOD,
        queryOptions: { ...OPTIONS, user: MOD },
        candidateSource: ranking([1]),
      });
      expect(h.calls.length).toBeGreaterThan(0);
      for (const call of h.calls) expect(call.user).toMatchObject({ id: 501, isModerator: false });
    }
  });
});

describe('a pasted file hash', () => {
  const HASH = 'A5F58EB1C3';
  const findFile = dbMock.dbRead.modelFile.findMany;
  /** The files' models in the order the canonical query returns them; model N's version is N * 100. */
  const hashRows = (...modelIds: number[]) =>
    findFile.mockImplementation((async (args: {
      where: { modelVersion: { id?: { notIn: number[] } } };
    }) =>
      modelIds
        .map((modelId) => ({ modelVersionId: modelId * 100, modelVersion: { modelId } }))
        .filter((f) => !args.where.modelVersion.id?.notIn.includes(f.modelVersionId))) as never);
  // A block body: vitest runs a function returned from beforeEach as teardown, and mockReset returns the mock.
  beforeEach(() => {
    findFile.mockReset();
  });

  it("lands on the hash's model without asking the index", async () => {
    hashRows(30);
    h.visible = new Set([30, 1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([30]);
    expect(sent).toEqual([]);
    expect(findFile).toHaveBeenCalledWith(
      expect.objectContaining({ where: canonicalHashFileArgs(HASH).where })
    );
  });

  it('shows one model for a hash on several, the first in by-hash order', async () => {
    hashRows(31, 30);
    h.visible = new Set([30, 31, 1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([31]);
    expect(findFile).toHaveBeenCalledWith(expect.objectContaining(canonicalHashFileArgs(HASH)));
  });

  it('skips a canonical holder the viewer cannot see for the next one they can', async () => {
    hashRows(30, 31);
    h.visible = new Set([31, 1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([31]);
    expect(hashMatchOf(result)).toEqual({ modelId: 31, modelVersionId: 3100 });
    expect(sent).toEqual([]);
  });

  it('never resolves a hash to a weights-locked version', async () => {
    hashRows(30, 31);
    h.locked = [3000];
    h.visible = new Set([30, 31, 1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([31]);
    expect(hashMatchOf(result)).toEqual({ modelId: 31, modelVersionId: 3100 });
  });

  it("opens the version of the holder's first file when it holds several", async () => {
    findFile.mockResolvedValue([
      { modelVersionId: 3002, modelVersion: { modelId: 30 } },
      { modelVersionId: 3001, modelVersion: { modelId: 30 } },
    ] as never);
    h.visible = new Set([30, 1]);
    const result = await run([1], { query: HASH });
    expect(hashMatchOf(result)).toEqual({ modelId: 30, modelVersionId: 3002 });
  });

  it('searches by meaning when the hash belongs to a model the feed would not show', async () => {
    hashRows(30);
    h.visible = new Set([1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([1]);
    expect(hashMatchOf(result)).toBeUndefined();
  });

  it("never shows a hash's model the viewer hid", async () => {
    hashRows(7);
    h.visible = new Set([7, 1]);
    const result = await run([1], { query: HASH });
    expect(result.items.map((m) => m.id)).toEqual([1]);
    expect(hashMatchOf(result)).toBeUndefined();
  });

  it("pages on by meaning instead of repeating the hash's model", async () => {
    hashRows(30);
    h.visible = new Set([30, 1, 2]);
    const result = await run([1, 2], { query: HASH, cursor: 1 });
    expect(result.items.map((m) => m.id)).toEqual([2]);
    expect(sent).not.toEqual([]);
    expect(findFile).not.toHaveBeenCalled();
  });

  it.each([8, 10, 12, 64])('looks up a %i-character hex hash', async (width) => {
    hashRows();
    h.visible = new Set([1]);
    const hash = 'a5f58eb1c3'.repeat(7).slice(0, width);
    await run([1], { query: hash });
    expect(findFile).toHaveBeenCalledWith(
      expect.objectContaining({ where: canonicalHashFileArgs(hash).where })
    );
  });

  it('looks up only text shaped like a stored hash', async () => {
    h.visible = new Set([1]);
    await run([1], { query: 'A5F58EB1C' });
    await run([1], { query: 'cafe babe' });
    await run([1], { query: 'zzzzzzzz' });
    await run([1], { query: 'photorealism' });
    expect(findFile).not.toHaveBeenCalled();
  });
});

describe('the input', () => {
  it('never accepts ids, which would relax the private-model rule', () => {
    const parsed = semanticModelSearchSchema.parse({ query: 'x', ids: '1,2' } as object);
    expect(parsed).not.toHaveProperty('ids');
  });
});

describeSemanticAuditContract({
  index: 'models',
  run: ({ source, user, cursor }) => {
    h.visible = new Set([1, 2]);
    return searchSemanticModels({
      asModerator: true,
      input: input({ cursor }),
      user,
      queryOptions: OPTIONS,
      candidateSource: source,
    });
  },
  ids: [1, 2],
  recorded: h.recordAudit,
  narrowToMinor: () => h.includesInappropriate.mockReturnValue('minor'),
  refuse: () => h.includesInappropriate.mockReturnValue('poi'),
  ownCache: true,
});
