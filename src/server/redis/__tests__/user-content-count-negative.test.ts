import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The profile-overview counters behind USER_CONTENT_COUNT_CACHE_NEGATIVE, through the real cache
 * definitions and `getUserContentOverview*`, with the cache cluster faked as a store. Most users
 * have no bounty, bounty entry, 3D model or comic and have received no review, and those counters
 * re-queried on every profile view while their zero was never cached. Each counter query is a raw
 * tagged-template query (dbRead on a read, dbWrite on a refresh); those are what is counted.
 */

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(),
}));

const { isFlipt, FLIPT_FEATURE_FLAGS } = await import('~/server/flipt/client');
const caches = await import('~/server/redis/caches');
const { markComicProjectsChapterPublished } = await import(
  '~/server/services/comics/chapter-publish.service'
);

// Pairwise distinct, and distinct from every count the assertions name.
const NONE = 770_013; // a user with nothing
const SOME = 770_029; // a user with one of everything
const PROJECT = 4_411;
const MODEL = 5_521;

type Table = 'Bounty' | 'BountyEntry' | 'Model3D' | 'ComicProject' | 'ResourceReview' | 'Model';
// The per-user count each table's query answers (a user absent here gets no row).
let counts: Record<Table, Map<number, number>>;
let flagOn = false;
let store: ReturnType<typeof installFakeCacheRedis>;

// The table a counter query reads, from its SQL text. ResourceReview first: its query also joins Model.
const tableOf = (sql: string): Table | undefined => {
  if (sql.includes('"ResourceReview"')) return 'ResourceReview';
  if (sql.includes('FROM "BountyEntry"')) return 'BountyEntry';
  if (sql.includes('FROM "Bounty"')) return 'Bounty';
  if (sql.includes('FROM "Model3D"')) return 'Model3D';
  if (sql.includes('FROM "ComicProject"')) return 'ComicProject';
  if (sql.includes('FROM "Model"')) return 'Model';
  return undefined;
};
const columnOf: Record<Table, string> = {
  Bounty: 'bountyCount',
  BountyEntry: 'bountyEntryCount',
  Model3D: 'model3dCount',
  ComicProject: 'comicCount',
  ResourceReview: 'hasReceivedReviews',
  Model: 'modelCount',
};
// The user ids a counter query asked for. The counter's statement is replayed from its flattened
// pieces (runHotRead13), so the ids arrive as the tag's own values, next to the level flag of the
// sfw and public variants, which no user id here equals; a Prisma.join(...) argument is unpacked too.
const idsOf = (values: unknown[]) =>
  values.flatMap((v) =>
    typeof v === 'number'
      ? [v]
      : v && typeof v === 'object' && Array.isArray((v as { values?: unknown[] }).values)
      ? ((v as { values: unknown[] }).values as number[])
      : []
  );

type Call = [TemplateStringsArray | unknown, ...unknown[]];
const calls = (): Call[] => [
  ...(dbMock.dbRead.$queryRaw.mock.calls as unknown as Call[]),
  ...(dbMock.dbWrite.$queryRaw.mock.calls as unknown as Call[]),
];
const sqlOf = (first: unknown) => (Array.isArray(first) ? (first as string[]).join('?') : '');
// How many counter queries against `table` asked about `userId`.
const lookedUp = (table: Table, userId: number) =>
  calls().filter(
    ([first, ...values]) => tableOf(sqlOf(first)) === table && idsOf(values).includes(userId)
  ).length;

const respond = async (first: unknown, ...values: unknown[]) => {
  const table = tableOf(sqlOf(first));
  if (!table) return [];
  return idsOf(values)
    .filter((id) => (counts[table].get(id) ?? 0) > 0)
    .map((id) =>
      table === 'ResourceReview'
        ? { id, hasReceivedReviews: true }
        : { id, [columnOf[table]]: counts[table].get(id) }
    );
};

const NEGATIVE_TABLES: Table[] = [
  'Bounty',
  'BountyEntry',
  'Model3D',
  'ComicProject',
  'ResourceReview',
];

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.$queryRaw.mockClear();
  dbMock.dbWrite.$queryRaw.mockClear();
  store = installFakeCacheRedis();
  flagOn = false;
  counts = {
    Bounty: new Map([[SOME, 1]]),
    BountyEntry: new Map([[SOME, 1]]),
    Model3D: new Map([[SOME, 1]]),
    ComicProject: new Map([[SOME, 1]]),
    ResourceReview: new Map([[SOME, 1]]),
    Model: new Map([[SOME, 1]]),
  };
  vi.mocked(isFlipt).mockImplementation(async (flag: string) =>
    flag === 'user-content-count-cache-negative' ? flagOn : false
  );
  dbMock.dbRead.$queryRaw.mockImplementation(respond);
  dbMock.dbWrite.$queryRaw.mockImplementation(respond);
});

const view = () => caches.getUserContentOverview([NONE, SOME]);

describe('user content counts: USER_CONTENT_COUNT_CACHE_NEGATIVE', () => {
  it('reads the flag by its flag-state key', () => {
    expect(FLIPT_FEATURE_FLAGS.USER_CONTENT_COUNT_CACHE_NEGATIVE).toBe(
      'user-content-count-cache-negative'
    );
  });

  it.each(NEGATIVE_TABLES)(
    'on: a user with no %s rows is looked up once across two profile views',
    async (table) => {
      flagOn = true;
      const first = await view();
      const second = await view();
      expect(second).toEqual(first);
      expect(lookedUp(table, NONE)).toBe(1);
    }
  );

  it.each(NEGATIVE_TABLES)(
    'off (control): a user with no %s rows is looked up on every profile view',
    async (table) => {
      await view();
      await view();
      expect(lookedUp(table, NONE)).toBe(2);
    }
  );

  it('on: the other counters (models) still look up a zero on every view', async () => {
    flagOn = true;
    await view();
    await view();
    expect(lookedUp('Model', NONE)).toBe(2);
  });

  it('on: the overview a zero user gets is unchanged', async () => {
    const off = await view();
    flagOn = true;
    await view(); // writes the markers
    const on = await view(); // served from them
    expect(on).toEqual(off);
    expect(on[NONE]).toMatchObject({
      bountyCount: 0,
      bountyEntryCount: 0,
      model3dCount: 0,
      comicCount: 0,
      hasReceivedReviews: false,
    });
    expect(on[SOME]).toMatchObject({
      bountyCount: 1,
      bountyEntryCount: 1,
      model3dCount: 1,
      comicCount: 1,
      hasReceivedReviews: true,
    });
  });

  // A count is stale-while-revalidate: a day fresh plus a day's stale tail.
  it('on: the "none" marker lives an hour, a count its day plus stale tail', async () => {
    flagOn = true;
    await view();
    const packedSet = (redisMock.redis as unknown as { packed: { set: Mock } }).packed.set;
    const sets = packedSet.mock.calls as unknown as [
      string,
      unknown,
      { EX?: number; NX?: boolean }
    ][];
    const optionsFor = (id: number) =>
      sets.find(([key]) => key.endsWith(`:overview-users:bountyCount:${id}`))?.[2];
    expect(optionsFor(NONE)).toEqual({ EX: 3600, NX: true });
    expect(optionsFor(SOME)).toEqual({ EX: 172800 });
  });

  it('on: a first bounty shows in every variant once its writer refreshes the count', async () => {
    flagOn = true;
    await caches.getUserContentOverview([NONE]);
    await caches.getUserContentOverviewSfw([NONE]);
    await caches.getUserContentOverviewPublic([NONE]);
    counts.Bounty.set(NONE, 1);
    await caches.userBountyCountCache.refresh(NONE); // what createBounty / updateBounty do
    expect((await caches.getUserContentOverview([NONE]))[NONE].bountyCount).toBe(1);
    expect((await caches.getUserContentOverviewSfw([NONE]))[NONE].bountyCount).toBe(1);
    expect((await caches.getUserContentOverviewPublic([NONE]))[NONE].bountyCount).toBe(1);
  });

  it('on: a first comic chapter going live shows in every variant', async () => {
    flagOn = true;
    await caches.getUserContentOverview([NONE]);
    await caches.getUserContentOverviewSfw([NONE]);
    await caches.getUserContentOverviewPublic([NONE]);
    counts.ComicProject.set(NONE, 1);
    dbMock.dbWrite.comicProject.findMany.mockResolvedValue([{ userId: NONE }]);
    await markComicProjectsChapterPublished([PROJECT]); // publishChapter and the scheduled job
    expect(dbMock.dbWrite.comicProject.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [PROJECT] } } })
    );
    expect((await caches.getUserContentOverview([NONE]))[NONE].comicCount).toBe(1);
    expect((await caches.getUserContentOverviewSfw([NONE]))[NONE].comicCount).toBe(1);
    expect((await caches.getUserContentOverviewPublic([NONE]))[NONE].comicCount).toBe(1);
  });

  it("on: a first review received shows once the model's owner is refreshed", async () => {
    flagOn = true;
    await view();
    counts.ResourceReview.set(NONE, 1);
    dbMock.dbWrite.model.findMany.mockResolvedValue([{ userId: NONE }]);
    await caches.refreshHasReceivedReviewsForModels([MODEL]); // review create / toggle / move (a bust)
    expect(dbMock.dbWrite.model.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [MODEL] } } })
    );
    expect((await view())[NONE].hasReceivedReviews).toBe(true);
  });

  it('on: a first bounty entry and 3D model show once their writers refresh', async () => {
    flagOn = true;
    await caches.getUserContentOverview([NONE]);
    await caches.getUserContentOverviewPublic([NONE]);
    counts.BountyEntry.set(NONE, 1);
    counts.Model3D.set(NONE, 1);
    await caches.userBountyEntryCountCache.refresh(NONE); // upsertBountyEntry
    await caches.userContentOverviewCache.refresh(NONE); // publishModel3D / restoreModel3D
    const all = (await caches.getUserContentOverview([NONE]))[NONE];
    expect(all.bountyEntryCount).toBe(1);
    expect(all.model3dCount).toBe(1);
    expect((await caches.getUserContentOverviewPublic([NONE]))[NONE].model3dCount).toBe(1);
  });

  it('on: a refresh reads the primary in every variant, so a lagging replica cannot pin 0', async () => {
    flagOn = true;
    await caches.getUserContentOverviewPublic([NONE]); // "none" cached in the public variant
    counts.Bounty.set(NONE, 1); // on the primary only: the replica has not caught up
    dbMock.dbRead.$queryRaw.mockImplementation(async (first: unknown, ...values: unknown[]) =>
      tableOf(sqlOf(first)) === 'Bounty' ? [] : respond(first, ...values)
    );
    await caches.userBountyCountCache.refresh(NONE);
    expect((await caches.getUserContentOverviewPublic([NONE]))[NONE].bountyCount).toBe(1);
  });

  it('off: a review write leaves the has-received-reviews cache alone and costs no owner lookup', async () => {
    await view(); // caches SOME's "yes" (NONE's zero is not cached while off)
    // What the owner lookup would answer, so a write that ran anyway would touch both users.
    dbMock.dbWrite.model.findMany.mockResolvedValue([{ userId: SOME }, { userId: NONE }]);
    dbMock.dbWrite.model.findMany.mockClear();
    const reviewEntries = () =>
      [...store.entries()]
        .filter(([key]) => key.includes(':hasReceivedReviews:'))
        .map(([key, { expiresAt }]) => [key, store.peek(key), expiresAt]);
    const before = reviewEntries();
    expect(before.length).toBeGreaterThan(0); // the view did cache something to disturb
    const queriedBefore = lookedUp('ResourceReview', SOME) + lookedUp('ResourceReview', NONE);

    await caches.refreshHasReceivedReviewsForModels([MODEL]);

    expect(reviewEntries()).toEqual(before);
    expect(lookedUp('ResourceReview', SOME) + lookedUp('ResourceReview', NONE)).toBe(queriedBefore);
    expect(dbMock.dbWrite.model.findMany).not.toHaveBeenCalled();
  });

  it('a failing comic-count refresh leaves the chapter publish succeeding', async () => {
    flagOn = true;
    const down = new Error('primary down');
    dbMock.dbWrite.comicProject.findMany.mockRejectedValueOnce(down);
    await expect(markComicProjectsChapterPublished([PROJECT])).resolves.toBeUndefined();
    // The refresh really ran and rejected; the project writes before it went through.
    expect(dbMock.dbWrite.comicProject.findMany).toHaveBeenCalledTimes(1);
    await expect(dbMock.dbWrite.comicProject.findMany.mock.results[0].value).rejects.toBe(down);
    expect(dbMock.dbWrite.comicProject.updateMany).toHaveBeenCalledTimes(2);
  });

  it('turned off, a bounty created while the zero was cached shows on the next view', async () => {
    flagOn = true;
    await view();
    counts.Bounty.set(NONE, 1);
    flagOn = false;
    expect((await view())[NONE].bountyCount).toBe(1);
  });
});
