import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type { SessionUser } from '~/types/session';
import { canViewPoiModel, poiModelVisibleSql } from '~/server/utils/poi-model-visibility';
import { PostSort } from '~/server/common/enums';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = { db: null as unknown as PGlite };
const statements: string[] = [];

let selected: number[] = [];

// The feed's own statement runs on PGlite; the hydration reads after it see no rows, so the test
// reads the posts that statement selected.
const toPglite = (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
  const sql = Array.isArray(strings)
    ? Prisma.sql(strings as TemplateStringsArray, ...(values as never[]))
    : (strings as Prisma.Sql);
  if (!sql.text.includes('FROM "Post" p')) return Promise.resolve([]);
  statements.push(sql.text);
  return holder.db.query<{ id: number }>(sql.text, sql.values as unknown[]).then((r) => {
    selected = r.rows.map((row) => row.id);
    return r.rows;
  });
};
dbMock.dbRead.$queryRaw.mockImplementation(toPglite as never);

const { getPostsInfinite } = await import('~/server/services/post.service');

const CREATOR = 10;
const STRANGER = 11;
const MODERATOR = 12;
const AUTHOR = 13; // posts on CREATOR's restricted model
const POI_MODEL = 1;
const PLAIN_MODEL = 2;
const POI_VERSION = 101;
const PLAIN_VERSION = 201;
const POI_POST = 1001;
const PLAIN_POST = 1002;
const LOOSE_POST = 1003; // no model version
const AUTHOR_POST = 1004;
const REMOVED_AUTHOR = 14; // owns only a post removed for a ToS violation, and a Private one
const TOS_POST = 1005;
const PRIVATE_POST = 1006;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, poi boolean);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int, "modelVersionId" int, "nsfwLevel" int, title text,
      "publishedAt" timestamp, "collectionId" int, availability text, detail text,
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Model" VALUES (${POI_MODEL}, ${CREATOR}, true), (${PLAIN_MODEL}, ${CREATOR}, false);
    INSERT INTO "ModelVersion" VALUES (${POI_VERSION}, ${POI_MODEL}), (${PLAIN_VERSION}, ${PLAIN_MODEL});
    INSERT INTO "Post" VALUES
      (${POI_POST}, ${CREATOR}, ${POI_VERSION}, 1, 'a', now() - interval '3 day', null, 'Public', null),
      (${PLAIN_POST}, ${CREATOR}, ${PLAIN_VERSION}, 1, 'b', now() - interval '2 day', null, 'Public', null),
      (${LOOSE_POST}, ${CREATOR}, null, 1, 'c', now() - interval '1 day', null, 'Public', null),
      (${AUTHOR_POST}, ${AUTHOR}, ${POI_VERSION}, 1, 'd', now() - interval '1 day', null, 'Public', null),
      (${PRIVATE_POST}, ${REMOVED_AUTHOR}, null, 1, 'f', now() - interval '1 day', null, 'Private', null);
    INSERT INTO "Post" VALUES
      (${TOS_POST}, ${REMOVED_AUTHOR}, null, 1, 'e', now() - interval '1 day', null, 'Public', 'd', true);
  `);
});

beforeEach(() => {
  statements.length = 0;
  selected = [];
});

const viewer = (id: number, isModerator = false) => ({ id, isModerator } as SessionUser);

const feed = async (
  input: Partial<Parameters<typeof getPostsInfinite>[0]>,
  user?: SessionUser,
  roles: { asOwner?: boolean; asModerator?: boolean } = {}
) => {
  await getPostsInfinite({
    limit: 20,
    sort: PostSort.Newest,
    period: 'AllTime',
    browsingLevel: 1,
    user,
    ...roles,
    ...input,
  } as Parameters<typeof getPostsInfinite>[0]);
  return [...selected].sort();
};

// The rule is canViewPoiModel (src/server/utils/poi-model-visibility.ts), plus an author listing their
// own posts on their own profile (a request that resolves to the owner).
describe('post feeds and models restricted to their owner', () => {
  it.each([
    ['anonymous', undefined, {}],
    ['a signed-in stranger', viewer(STRANGER), { asOwner: true }],
  ])("leave such a model's posts out of a creator's feed for %s", async (_l, user, roles) => {
    expect(await feed({ userId: CREATOR }, user, roles)).toEqual([PLAIN_POST, LOOSE_POST]);
  });

  it('leave them out of the general feed', async () => {
    expect(await feed({}, viewer(STRANGER), { asOwner: true })).toEqual([PLAIN_POST, LOOSE_POST]);
  });

  it.each([
    ['the owner on their own profile', viewer(CREATOR), { asOwner: true }],
    ['a moderator', viewer(MODERATOR, true), { asModerator: true }],
  ])('still show them to %s', async (_l, user, roles) => {
    expect(await feed({ userId: CREATOR }, user, roles)).toEqual([
      POI_POST,
      PLAIN_POST,
      LOOSE_POST,
    ]);
  });

  it("show an author their own post on another creator's such model, on their own profile", async () => {
    expect(await feed({ userId: AUTHOR }, viewer(AUTHOR), { asOwner: true })).toEqual([
      AUTHOR_POST,
    ]);
  });

  it("leave it out for the author's own narrow-scope key, which reads as a stranger", async () => {
    expect(await feed({ userId: AUTHOR }, viewer(AUTHOR), { asOwner: false })).toEqual([]);
  });

  it("leave that post out of the author's profile for a stranger", async () => {
    expect(await feed({ userId: AUTHOR }, viewer(STRANGER), { asOwner: true })).toEqual([]);
  });

  it('serve every non-owner the same cacheable statement, naming no viewer', async () => {
    await feed({}, undefined);
    await feed({}, viewer(STRANGER), { asOwner: true });
    await feed({}, viewer(STRANGER + 1), { asOwner: true });

    expect(new Set(statements).size).toBe(1);
  });
});

// A Private or ToS-removed post shows only to its owner (on their own profile) and moderators, the
// rule post.get applies (`canViewRestrictedPost`).
describe('post feeds and Private or ToS-removed posts', () => {
  it.each([
    ['anonymous', undefined, {}],
    ['a signed-in stranger', viewer(STRANGER), { asOwner: true }],
  ])("leave them out of their author's profile for %s", async (_l, user, roles) => {
    expect(await feed({ userId: REMOVED_AUTHOR }, user, roles)).toEqual([]);
    expect(await feed({ userId: REMOVED_AUTHOR, include: ['detail'] }, user, roles)).toEqual([]);
  });

  it('leave them out of the general feed', async () => {
    expect(await feed({}, undefined)).not.toContain(TOS_POST);
    expect(await feed({}, viewer(STRANGER), { asOwner: true })).not.toContain(TOS_POST);
  });

  it.each([
    ['their owner on their own profile', viewer(REMOVED_AUTHOR), { asOwner: true }],
    ['a moderator', viewer(MODERATOR, true), { asModerator: true }],
  ])('still show them to %s', async (_l, user, roles) => {
    expect(await feed({ userId: REMOVED_AUTHOR }, user, roles)).toEqual([TOS_POST, PRIVATE_POST]);
  });

  it("leave them out for the owner's narrow-scope key, which reads as a stranger", async () => {
    expect(
      await feed({ userId: REMOVED_AUTHOR }, viewer(REMOVED_AUTHOR), { asOwner: false })
    ).toEqual([]);
  });
});

describe('poiModelVisibleSql', () => {
  it.each([
    ['anonymous', undefined],
    ['a viewer with no id', {}],
    ['a signed-in stranger', { id: STRANGER }],
    ['the owner', { id: CREATOR }],
    ['a moderator', { id: MODERATOR, isModerator: true }],
  ])('agrees with canViewPoiModel for %s', async (_l, who) => {
    for (const poi of [true, false, null]) {
      const { rows } = await holder.db.query<{ visible: boolean }>(
        ...(() => {
          const sql = Prisma.sql`SELECT ${poiModelVisibleSql('m', who)} AS visible
            FROM (SELECT ${CREATOR}::int AS "userId", ${poi}::boolean AS poi) m`;
          return [sql.text, sql.values] as const;
        })()
      );
      expect(rows[0].visible).toBe(canViewPoiModel(poi, CREATOR, who));
    }
  });
});
