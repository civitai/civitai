import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPostDetailRow } from '@civitai/db-queries/hot-reads-6';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  getPostDetailVisibility,
  postDetailReader,
} from '~/server/services/post-detail-visibility';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const MODEL_OWNER = 10;
const AUTHOR = 11; // posts on MODEL_OWNER's restricted model
const STRANGER = 12;
const MANAGER = 13; // manages the collection the drafts below are in
const POST_ON_RESTRICTED = 1;
const POST_ON_PLAIN = 2;
const POST_WITHOUT_MODEL = 3;
const DRAFT_ON_RESTRICTED = 4; // unpublished, in a managed collection
const DRAFT_ON_PLAIN = 5;
const POST_ON_MISSING_VERSION = 6; // its version row is gone
const POST_ON_MISSING_MODEL = 7; // its version's model row is gone
const POST_REMOVED = 8; // removed for a ToS violation

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, "publishedAt" timestamp(3));
    CREATE TABLE "Collection" (id int PRIMARY KEY);
    CREATE TABLE "CollectionContributor" ("collectionId" int, "userId" int, permissions text[]);
    CREATE TABLE "Tag" (id int PRIMARY KEY, name text, "isCategory" boolean);
    CREATE TABLE "TagsOnPost" ("postId" int, "tagId" int);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, nsfw boolean NOT NULL DEFAULT false, "nsfwLevel" int NOT NULL DEFAULT 1,
      title text, detail text, "modelVersionId" int, "userId" int NOT NULL,
      "publishedAt" timestamp(3), availability text NOT NULL DEFAULT 'Public',
      "collectionId" int REFERENCES "Collection"(id), "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Collection" VALUES (1);
    INSERT INTO "CollectionContributor" VALUES (1, ${MANAGER}, ARRAY['MANAGE']);
    INSERT INTO "Model" VALUES (1, ${MODEL_OWNER}, true), (2, ${MODEL_OWNER}, false);
    INSERT INTO "ModelVersion" VALUES (101, 1, now()), (201, 2, now()), (301, 99, now());
    INSERT INTO "Post" (id, "modelVersionId", "userId", "publishedAt") VALUES
      (${POST_ON_RESTRICTED}, 101, ${AUTHOR}, now() - interval '1 day'),
      (${POST_ON_PLAIN}, 201, ${AUTHOR}, now() - interval '1 day'),
      (${POST_WITHOUT_MODEL}, null, ${AUTHOR}, now() - interval '1 day');
    INSERT INTO "Post" (id, "modelVersionId", "userId", "publishedAt", "collectionId") VALUES
      (${DRAFT_ON_RESTRICTED}, 101, ${AUTHOR}, null, 1),
      (${DRAFT_ON_PLAIN}, 201, ${AUTHOR}, null, 1);
    INSERT INTO "Post" (id, "modelVersionId", "userId", "publishedAt") VALUES
      (${POST_ON_MISSING_VERSION}, 999, ${AUTHOR}, now() - interval '1 day'),
      (${POST_ON_MISSING_MODEL}, 301, ${AUTHOR}, now() - interval '1 day');
    INSERT INTO "Post" (id, "userId", "publishedAt", "tosViolation") VALUES
      (${POST_REMOVED}, ${AUTHOR}, now() - interval '1 day', true);
  `);
});

afterAll(async () => {
  await h?.stop();
});

type Viewer = { id: number; isModerator?: boolean } | undefined;

// Both reads `getPostDetail` runs: the Kysely statement, and the Prisma fallback.
const readers = {
  kysely: async (id: number, viewer: Viewer) =>
    !!(await getPostDetailRow(
      pgliteKysely(() => h.pg),
      { id, viewer, now: new Date() }
    )),
  prisma: async (id: number, viewer: Viewer) =>
    !!(await h.prisma.post.findFirst({
      where: { id, ...getPostDetailVisibility(viewer) },
      select: { id: true },
    })),
};

describe.each(Object.entries(readers))('a post read by id (%s)', (_name, read) => {
  it.each([
    ['anonymous', undefined],
    ['a signed-in stranger', { id: STRANGER }],
  ])('is not found for %s when its model is restricted to its owner', async (_l, viewer) => {
    expect(await read(POST_ON_RESTRICTED, viewer)).toBe(false);
  });

  it.each([
    ['its author', { id: AUTHOR }],
    ["the model's owner", { id: MODEL_OWNER }],
    ['a moderator', { id: STRANGER, isModerator: true }],
  ])('is still found for %s', async (_l, viewer) => {
    expect(await read(POST_ON_RESTRICTED, viewer)).toBe(true);
  });

  it("is not found for a collection's manager, who sees the collection's other drafts", async () => {
    expect(await read(DRAFT_ON_RESTRICTED, { id: MANAGER })).toBe(false);
    expect(await read(DRAFT_ON_PLAIN, { id: MANAGER })).toBe(true);
  });

  it.each([
    ['its author', AUTHOR],
    ["the model's owner", MODEL_OWNER],
  ])('is not found for %s on a narrow-scope key, and found on their session', async (_l, id) => {
    const narrow = { asOwner: false, asModerator: false };
    const session = { asOwner: true, asModerator: false };
    expect(
      await read(
        POST_ON_RESTRICTED,
        postDetailReader<{ id: number; isModerator?: boolean }>({ id }, narrow)
      )
    ).toBe(false);
    expect(
      await read(
        POST_ON_RESTRICTED,
        postDetailReader<{ id: number; isModerator?: boolean }>({ id }, session)
      )
    ).toBe(true);
  });

  it.each([
    ['on an unrestricted model', POST_ON_PLAIN],
    ['without a model', POST_WITHOUT_MODEL],
    ['whose version row is gone', POST_ON_MISSING_VERSION],
    ["whose version's model row is gone", POST_ON_MISSING_MODEL],
  ])('control: a post %s is found for a stranger and anonymously', async (_l, id) => {
    expect(await read(id, { id: STRANGER })).toBe(true);
    expect(await read(id, undefined)).toBe(true);
  });
});

// `getPostDetail` refuses a ToS-removed post to all but its owner and moderators from this column, so
// the statement must select it (the row rule itself ignores it). Runs in the unit tier, unlike the
// DB-gated parity suite.
describe("the Kysely detail row's tosViolation", () => {
  it('is read from the post', async () => {
    const row = (id: number) =>
      getPostDetailRow(
        pgliteKysely(() => h.pg),
        { id, viewer: undefined, now: new Date() }
      );
    expect((await row(POST_REMOVED))?.tosViolation).toBe(true);
    expect((await row(POST_WITHOUT_MODEL))?.tosViolation).toBe(false);
  });
});
