import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { NsfwLevel } from '~/server/common/enums';
import type { CandidateFilter, CandidateSource } from '~/server/services/semantic-search-client';
import type { SessionUser } from '~/types/session';
import { csamReportListingSql } from '@civitai/shared/csam-report-listing-harness';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });
import { describeSemanticAuditContract } from './semantic-audit.harness';

const h = vi.hoisted(() => ({
  recordAudit: vi.fn(),
  pg: null as null | PGlite,
  // The feed card of each id, as getModel3DFeedItemsByIds reads it: owner and tags.
  cards: new Map<number, { userId: number; tags: number[] }>(),
  fetched: [] as number[][],
  includesInappropriate:
    vi.fn<(input: { prompt?: string }, nsfw?: boolean) => 'minor' | 'poi' | false>(),
  evalBoolean: vi.fn<() => { enabled: unknown }>(),
  fliptClient: null as null | { evaluateBoolean: () => { enabled: unknown } },
  blockedTags: [] as { id: number; name: string }[],
}));

vi.mock('~/server/services/semantic-search-audit.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordSemanticAudit: h.recordAudit,
  recordRefusedSemanticAudit: h.recordAudit,
}));
vi.mock('~/server/services/model3d.service', () => ({
  getModel3DFeedItemsByIds: async ({ ids }: { ids: number[] }) => {
    h.fetched.push(ids);
    return ids.flatMap((id) => (h.cards.has(id) ? [{ id, ...h.cards.get(id)! }] : []));
  },
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureFliptInitialized: async () => undefined,
  getFliptClientSync: () => h.fliptClient,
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
vi.mock('~/server/services/system-cache', () => ({
  getBrowsingSettingAddons: async () => [],
  getBlockedBrowsingTags: async () => h.blockedTags,
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  getAllHiddenForUser: async () => ({
    hiddenUsers: [{ id: 901 }],
    blockedUsers: [],
    blockedByUsers: [],
    hiddenTags: [{ id: 66, hidden: true }],
  }),
}));

const { searchSemanticModels3D, MAX_HITS_PER_USER } = await import(
  '~/server/services/semantic-model3d-search.service'
);

const SCHEMA =
  `
  CREATE TABLE "User" (id int PRIMARY KEY, "bannedAt" timestamp, "deletedAt" timestamp);
  CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int, ingestion text, "needsReview" text,
    "tosViolation" boolean DEFAULT false, "blockedFor" text, "nsfwLevel" int,
    minor boolean DEFAULT false, poi boolean DEFAULT false, "acceptableMinor" boolean DEFAULT false);
  CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean DEFAULT false);
  CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, details jsonb NOT NULL DEFAULT '{}',
    images jsonb NOT NULL DEFAULT '[]');
  CREATE TABLE "Model3D" (id int PRIMARY KEY, "userId" int, "thumbnailImageId" int, status text,
    "deletedAt" timestamp, "nsfwLevel" int, "tosViolation" boolean DEFAULT false,
    unlisted boolean DEFAULT false, minor boolean DEFAULT false, poi boolean DEFAULT false,
    availability text DEFAULT 'Public');
` + csamReportListingSql();

const { PG, R } = NsfwLevel;

/** An eligible 3D model `id` with its own scanned thumbnail `id * 10`, and its feed card. */
async function model(
  id: number,
  {
    owner = id,
    level = PG,
    thumb = level,
    tags = [],
  }: { owner?: number; level?: number; thumb?: number; tags?: number[] } = {}
) {
  await h.pg!.query(`INSERT INTO "User" (id) VALUES ($1) ON CONFLICT DO NOTHING`, [owner]);
  await h.pg!.query(
    `INSERT INTO "Image" (id, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, 'Scanned', $3)`,
    [id * 10, owner, thumb]
  );
  await h.pg!.query(
    `INSERT INTO "Model3D" (id, "userId", "thumbnailImageId", status, "nsfwLevel")
     VALUES ($1, $2, $3, 'Published', $4)`,
    [id, owner, id * 10, level]
  );
  h.cards.set(id, { userId: owner, tags });
}

let sent: CandidateFilter[];
const ranking =
  (ids: number[], correctedQuery?: string): CandidateSource =>
  async ({ filter, offset, limit }) => {
    sent.push(filter);
    return { ids: ids.slice(offset, offset + limit), correctedQuery };
  };

const MOD = { id: 501, isModerator: true } as SessionUser;
const search = (
  ids: number[],
  {
    browsingLevel = PG,
    user,
    asModerator = !!user?.isModerator,
    tagIds,
    correctedQuery,
  }: {
    browsingLevel?: number;
    user?: SessionUser;
    asModerator?: boolean;
    tagIds?: number[];
    correctedQuery?: string;
  } = {}
) =>
  searchSemanticModels3D({
    input: { query: 'robot', browsingLevel, tagIds, limit: 10 },
    user,
    asModerator,
    candidateSource: ranking(ids, correctedQuery),
  });
const shown = (r: { items: { id: number }[] }) => r.items.map((m) => m.id);

beforeAll(async () => {
  h.pg = new PGlite();
});

beforeEach(async () => {
  // The eligibility read runs as written, against a Postgres stand-in.
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = Prisma.sql(strings, ...values);
    return (await h.pg!.query(sql.text, sql.values)).rows;
  }) as never);
  await h.pg!.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${SCHEMA}`);
  sent = [];
  h.cards = new Map();
  h.fetched = [];
  h.includesInappropriate.mockReset().mockReturnValue(false);
  h.evalBoolean.mockReset().mockReturnValue({ enabled: true });
  h.fliptClient = { evaluateBoolean: () => h.evalBoolean() };
  h.blockedTags = [];
  loggingMock.logToAxiom.mockClear();
});

describe('semantic 3D model search', () => {
  it("asks for the viewer's levels, without hidden creators and tags", async () => {
    await search([], { browsingLevel: PG | R, user: MOD, tagIds: [5] });
    expect(sent[0]).toMatchObject({
      gate: { kind: 'level', nsfwLevels: [PG, R] },
      tagIds: [5],
      excludedUserIds: [901],
      excludedTagIds: [66],
    });
  });

  it('holds a moderator searching without the moderator view to the safe levels', async () => {
    await search([], { browsingLevel: PG | R, user: MOD, asModerator: false });
    expect(sent[0].gate).toMatchObject({ nsfwLevels: expect.arrayContaining([PG]) });
    expect(sent[0].gate).not.toMatchObject({ nsfwLevels: expect.arrayContaining([R]) });
  });

  it('serves an eligible model, in rank order', async () => {
    await model(1);
    await model(2);
    expect(shown(await search([2, 1]))).toEqual([2, 1]);
  });

  // A held owner does not hide the row (civitai/civitai#10360).
  it('serves a model whose owner is named on a report', async () => {
    await model(1);
    await model(2, { owner: 77 });
    await model(3, { owner: 78 });
    await h.pg!.exec(`INSERT INTO "CsamReport" ("userId") VALUES (77), (78);`);
    expect(shown(await search([3, 2, 1]))).toEqual([3, 2, 1]);
  });

  it('does not serve a model that lost eligibility since it was indexed', async () => {
    for (const id of [1, 2, 3, 4, 5]) await model(id);
    await h.pg!.exec(`
      UPDATE "User" SET "bannedAt" = now() WHERE id = 2;
      UPDATE "Model3D" SET status = 'Unpublished' WHERE id = 3;
      UPDATE "Image" SET "needsReview" = 'poi' WHERE id = 40;
      UPDATE "Model3D" SET "thumbnailImageId" = NULL WHERE id = 5;`);
    expect(shown(await search([5, 4, 3, 2, 1]))).toEqual([1]);
  });

  it("re-checks the model's and the thumbnail's level against the viewer's", async () => {
    await model(1);
    // Each rated apart: the model above the viewer's level, then only its thumbnail.
    await model(2, { level: R, thumb: PG });
    await model(3, { level: PG, thumb: R });
    expect(shown(await search([3, 2, 1], { browsingLevel: PG }))).toEqual([1]);
    expect(shown(await search([3, 2, 1], { browsingLevel: PG | R, user: MOD }))).toEqual([3, 2, 1]);
  });

  it('drops hidden creators and tags, honours the tag filter, and caps one creator', async () => {
    await model(1, { owner: 901 });
    await model(2, { tags: [66] });
    await model(3, { tags: [5] });
    for (const id of [10, 11, 12, 13]) await model(id, { owner: 7, tags: [5] });
    const result = await search([1, 2, 3, 10, 11, 12, 13]);
    expect(shown(result)).toEqual([3, 10, 11, 12]);
    expect(result.items.filter((m) => m.userId === 7)).toHaveLength(MAX_HITS_PER_USER);
    await model(20);
    expect(shown(await search([20, 3], { tagIds: [5] }))).toEqual([3]);
  });

  it('drops a blocked tag from the tag filter', async () => {
    h.blockedTags = [{ id: 77, name: 'blocked' }];
    await model(3, { tags: [5] });
    expect(shown(await search([3], { tagIds: [77, 5] }))).toEqual([3]);
    expect(sent[0].tagIds).toEqual([5]);
  });

  it.each([
    ['a signed-out viewer', undefined],
    ['the owner', { id: 3, isModerator: false } as SessionUser],
    ['a moderator', MOD],
  ])('returns an empty page to %s for a filter of only blocked tags', async (_, user) => {
    h.blockedTags = [{ id: 77, name: 'blocked' }];
    await model(3, { tags: [77] });
    expect(shown(await search([3], { tagIds: [77], user }))).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("narrows a non-moderator's minor query to the safe levels, gate and re-check both", async () => {
    // The containment clamp lifted, so the viewer's own R level is what the verdict narrows.
    h.evalBoolean.mockReturnValue({ enabled: false });
    await model(1);
    await model(2, { thumb: R });
    const viewer = { id: 500, isModerator: false } as SessionUser;
    expect(shown(await search([2, 1], { browsingLevel: PG | R, user: viewer }))).toEqual([2, 1]);
    expect(sent[0].gate).toMatchObject({ nsfwLevels: [PG, R] });

    sent = [];
    h.includesInappropriate.mockReturnValue('minor');
    expect(shown(await search([2, 1], { browsingLevel: PG | R, user: viewer }))).toEqual([1]);
    expect(sent[0].gate).toMatchObject({ nsfwLevels: expect.arrayContaining([PG]) });
    expect(sent[0].gate).not.toMatchObject({ nsfwLevels: expect.arrayContaining([R]) });
  });

  it('refuses a refused query before asking the index', async () => {
    h.includesInappropriate.mockReturnValue('poi');
    await model(1);
    expect(shown(await search([1], { user: MOD }))).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("returns nothing when the service's spelling correction is refused", async () => {
    h.includesInappropriate.mockImplementation(({ prompt }) =>
      prompt === 'corrected' ? 'poi' : false
    );
    await model(1);
    expect(shown(await search([1], { correctedQuery: 'corrected' }))).toEqual([]);
    expect(shown(await search([1], { correctedQuery: 'fine' }))).toEqual([1]);
  });

  it("drops hits scoring under 80% of the query's best, on later pages too", async () => {
    for (const id of [1, 2, 3, 4, 5]) await model(id);
    const scores = [0.58, 0.52, 0.47, 0.46, 0.39];
    const scored: CandidateSource = async ({ offset, limit }) => ({
      ids: [1, 2, 3, 4, 5].slice(offset, offset + limit),
      scores: scores.slice(offset, offset + limit),
    });
    const page = (cursor?: number) =>
      searchSemanticModels3D({
        input: { query: 'zombie', browsingLevel: PG, limit: 10, cursor },
        candidateSource: scored,
      });
    expect(shown(await page())).toEqual([1, 2, 3]);
    expect(shown(await page(1))).toEqual([2, 3]);
  });
});

describeSemanticAuditContract({
  index: 'models3d',
  run: async ({ source, user, cursor }) => {
    for (const id of [1, 2]) await model(id);
    return searchSemanticModels3D({
      input: { query: 'robot', browsingLevel: PG, limit: 10, cursor },
      user,
      asModerator: !!user?.isModerator,
      candidateSource: source,
    });
  },
  ids: [1, 2],
  recorded: h.recordAudit,
  narrowToMinor: () => h.includesInappropriate.mockReturnValue('minor'),
  refuse: () => h.includesInappropriate.mockReturnValue('poi'),
});
