import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as GenerativeContent from '~/server/games/daily-challenge/generative-content';
import type * as ChallengeHelpers from '~/server/games/daily-challenge/challenge-helpers';
import type * as DailyChallengeUtils from '~/server/games/daily-challenge/daily-challenge.utils';
import type * as FliptClient from '~/server/flipt/client';

// The daily job must set `metadata.autoTagId` on the collection it creates — that field is the
// entire mechanism by which challenge entries get tagged (applyCollectionAutoTag reads it on
// submission), and the "hide challenge entries" feed filter is worthless without it.
//
// This drives the real `createChallengesBatch` down to the `dbWrite.collection.create` call rather
// than asserting on source text, so it pins the tag to the code path that actually runs. Tagging
// added to a helper the job never calls would leave this red.
//
// `dbRead.$queryRaw` is routed by SQL shape, not call order, so reordering or adding an unrelated
// query upstream doesn't silently mis-feed the test.

const {
  mockGetChallengeConfig,
  mockCreateChallengeRecord,
  mockGenerateCollectionDetails,
  mockGenerateArticle,
  mockGenerateResourceConcept,
} = vi.hoisted(() => ({
  mockGetChallengeConfig: vi.fn(),
  mockCreateChallengeRecord: vi.fn().mockResolvedValue(31337),
  mockGenerateCollectionDetails: vi.fn().mockResolvedValue({ name: 'Challenge collection' }),
  mockGenerateResourceConcept: vi.fn().mockResolvedValue(undefined),
  mockGenerateArticle: vi.fn().mockResolvedValue({
    title: 'A challenge',
    content: 'body',
    theme: 'theme',
    invitation: 'invitation',
    themeElements: ['a'],
  }),
}));

// Imported at module scope but not reached by the creation path; cuts its
// clickhouse/redis/discord chain.
vi.mock('~/server/events', () => ({ eventEngine: {} }));

// Flipt is a separate service; the plan flags are read through it.
const { fliptFlagsOn } = vi.hoisted(() => ({ fliptFlagsOn: { value: false } }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) =>
    flag.startsWith('daily-challenge-') ? fliptFlagsOn.value : true
  ),
}));

vi.mock('~/server/games/daily-challenge/generative-content', async (importOriginal) => ({
  ...(await importOriginal<typeof GenerativeContent>()),
  generateCollectionDetails: mockGenerateCollectionDetails,
  generateArticle: mockGenerateArticle,
  generateResourceConcept: mockGenerateResourceConcept,
}));

vi.mock('~/server/games/daily-challenge/challenge-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof ChallengeHelpers>()),
  createChallengeRecord: mockCreateChallengeRecord,
}));

vi.mock('~/server/games/daily-challenge/daily-challenge.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof DailyChallengeUtils>()),
  getChallengeConfig: mockGetChallengeConfig,
}));

import { createChallengesBatch } from '../daily-challenge-processing';
import { dailyChallengeConfig } from '~/server/games/daily-challenge/daily-challenge.utils';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbReadQueryRaw = dbMock.dbRead.$queryRaw;
const mockDbWriteQueryRaw = dbMock.dbWrite.$queryRaw;
const mockDbWriteQueryRawUnsafe = dbMock.dbWrite.$queryRawUnsafe;
const mockDbWriteExecuteRaw = dbMock.dbWrite.$executeRaw;
const mockDbWriteExecuteRawUnsafe = dbMock.dbWrite.$executeRawUnsafe;
const mockCollectionCreate = dbMock.dbWrite.collection.create;
dbMock.dbWrite.$queryRawUnsafe.mockResolvedValue([{ id: 1000 }]);
dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
dbMock.dbWrite.$executeRawUnsafe.mockResolvedValue(1);
dbMock.dbWrite.collection.create.mockResolvedValue({ id: 4242 });

// The literal, not `dailyChallengeConfig.challengeTagId`. Reading the id from config makes the
// assertion below `undefined === undefined` on a tree where the field doesn't exist yet — it would
// pass against the exact code it exists to reject.
const CHALLENGE_TAG_ID = 676575;

// Routes each $queryRaw by a fragment unique to that query.
function routeQuery(strings: TemplateStringsArray | string[]) {
  const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
  if (sql.includes('DISTINCT m."userId"')) return [{ userId: 11 }]; // source-collection creators
  if (sql.includes('resourceUserId')) return []; // users on cooldown
  if (sql.includes('unnest')) return []; // resources on cooldown
  if (sql.includes('DATE_TRUNC')) return []; // no challenge exists for the date yet
  if (sql.includes('DISTINCT(ci."modelId")')) return [{ id: 555 }];
  if (sql.includes('as creator')) return [{ modelId: 555, creator: 'someone', title: 'A model' }];
  if (sql.includes('FROM "ModelVersion" mv')) return [{ id: 777 }];
  if (sql.includes('JOIN "Post" p')) return [{ id: 999, url: 'cover-url' }]; // cover image
  throw new Error(`Unrouted $queryRaw in test: ${sql.slice(0, 120)}`);
}

// preComputeContext throws unless defaultJudge is populated.
const configWithJudge = (overrides: Record<string, unknown> = {}) => ({
  ...dailyChallengeConfig,
  defaultJudge: {
    judgeId: 1,
    userId: 5,
    sourceCollectionId: 123,
    prompts: {
      systemMessage: '',
      collection: '',
      article: '',
      content: '',
      review: '',
      winner: '',
    },
    reviewTemplate: null,
  },
  ...overrides,
});

describe('daily challenge creation applies the challenge auto-tag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbReadQueryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(routeQuery(strings))
    );
    mockDbWriteQueryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(routeQuery(strings))
    );
    mockCollectionCreate.mockResolvedValue({ id: 4242 });
    mockCreateChallengeRecord.mockResolvedValue(31337);
    mockGetChallengeConfig.mockResolvedValue(configWithJudge());
  });

  it('carries the challenge tag id in the daily config', () => {
    expect(dailyChallengeConfig.challengeTagId).toBe(CHALLENGE_TAG_ID);
  });

  it('sets metadata.autoTagId to the configured challenge tag id', async () => {
    const result = await createChallengesBatch([new Date('2026-09-01T00:00:00Z')]);

    // createChallengesBatch swallows per-challenge errors into `failed`, so a green assertion
    // below would be meaningless without confirming the creation actually completed.
    expect(result).toMatchObject({ created: 1, failed: 0 });

    expect(mockCollectionCreate).toHaveBeenCalledTimes(1);
    const metadata = mockCollectionCreate.mock.calls[0][0].data.metadata;
    expect(metadata.autoTagId).toBe(CHALLENGE_TAG_ID);
  });

  it('takes the tag id from config rather than a hardcoded literal', async () => {
    mockGetChallengeConfig.mockResolvedValue(configWithJudge({ challengeTagId: 999001 }));

    const result = await createChallengesBatch([new Date('2026-09-01T00:00:00Z')]);
    expect(result).toMatchObject({ created: 1, failed: 0 });

    const metadata = mockCollectionCreate.mock.calls[0][0].data.metadata;
    expect(metadata.autoTagId).toBe(999001);
  });
});

describe("daily challenge creation applies the day's plan", () => {
  const dec1 = new Date('2026-12-01T00:00:00Z');

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbReadQueryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(routeQuery(strings))
    );
    mockDbWriteQueryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(routeQuery(strings))
    );
    mockCollectionCreate.mockResolvedValue({ id: 4242 });
    mockCreateChallengeRecord.mockResolvedValue(31337);
    mockGetChallengeConfig.mockResolvedValue(configWithJudge());
    dbMock.dbRead.challengeCategory.findMany.mockResolvedValue([]);
    dbMock.dbRead.challengeJudge.findFirst.mockResolvedValue({ id: 7 } as never);
    dbMock.dbRead.challengeJudge.findUnique.mockResolvedValue({
      id: 7,
      userId: 5,
      sourceCollectionId: 123,
      systemPrompt: 'holiday',
      collectionPrompt: '',
      contentPrompt: '',
      reviewPrompt: '',
      reviewTemplate: null,
      winnerSelectionPrompt: '',
    } as never);
  });

  it('stores the scheduled judge, rubric and plan when the flags are on', async () => {
    fliptFlagsOn.value = true;

    expect(await createChallengesBatch([dec1])).toMatchObject({ created: 1, failed: 0 });

    const record = mockCreateChallengeRecord.mock.calls[0][0];
    expect(record.judgeId).toBe(7);
    expect(record.judgingCategories?.length).toBeGreaterThan(1);
    expect(record.metadata.dailyPlan).toMatchObject({ source: 'schedule' });
    expect(mockGenerateArticle.mock.calls[0][0].occasion).toBeDefined();
  });

  it('keeps the default judge and rubric when the flags are off', async () => {
    fliptFlagsOn.value = false;

    expect(await createChallengesBatch([dec1])).toMatchObject({ created: 1, failed: 0 });

    const record = mockCreateChallengeRecord.mock.calls[0][0];
    expect(record.judgeId).toBe(1);
    expect(record.judgingCategories).toBeUndefined();
    expect(record.metadata).not.toHaveProperty('dailyPlan');
    expect(mockGenerateArticle.mock.calls[0][0].occasion).toBeUndefined();
  });
});

// #11848: daily challenges were stored with modelVersionIds = [] while the picked model had
// Published versions. An empty version read must be replaced by another pick, not stored.
describe('daily challenge creation needs a featured model version', () => {
  const EMPTY_MODEL = 555;
  const GOOD_MODEL = 556;

  // The replica returns no versions for any model; the primary has them for GOOD_MODEL only.
  function route(onPrimary: boolean) {
    return ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      let rows: unknown;
      if (sql.includes('DISTINCT(ci."modelId")'))
        rows = [
          { id: JSON.stringify(values).includes(String(EMPTY_MODEL)) ? GOOD_MODEL : EMPTY_MODEL },
        ];
      else if (sql.includes('as creator'))
        rows = [{ modelId: values[0], creator: 'someone', title: 'A model' }];
      else if (sql.includes('FROM "ModelVersion" mv'))
        rows = onPrimary && values[0] === GOOD_MODEL ? [{ id: 778, trainedWords: [] }] : [];
      else rows = routeQuery(strings);
      return Promise.resolve(rows);
    }) as never;
  }

  const primaryVersionReads = () =>
    mockDbWriteQueryRaw.mock.calls
      .filter(([strings]) =>
        (strings as unknown as string[]).join(' ').includes('"ModelVersion" mv')
      )
      .map(([, modelId]) => modelId);

  beforeEach(() => {
    vi.clearAllMocks();
    fliptFlagsOn.value = false;
    mockDbReadQueryRaw.mockImplementation(route(false));
    mockDbWriteQueryRaw.mockImplementation(route(true));
    mockCollectionCreate.mockResolvedValue({ id: 4242 });
    mockCreateChallengeRecord.mockResolvedValue(31337);
    mockGetChallengeConfig.mockResolvedValue(configWithJudge());
  });

  it('reads versions on the primary and re-picks past a model with none', async () => {
    expect(await createChallengesBatch([new Date('2026-12-08T00:00:00Z')])).toMatchObject({
      created: 1,
      failed: 0,
    });

    expect(primaryVersionReads()).toEqual([EMPTY_MODEL, GOOD_MODEL]);
    const record = mockCreateChallengeRecord.mock.calls[0][0];
    expect(record.modelVersionIds).toEqual([778]);
    expect(record.metadata.resourceModelId).toBe(GOOD_MODEL);
  });
});
