import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  getPostCommentsVisibility,
  getPostDetailVisibility,
} from '~/server/services/post-detail-visibility';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const OWNER = 11;
const STRANGER = 12;
const MANAGER = 13; // manages collection 1, which every post below is in
const MODERATOR = 14;

// Every post is published, rated and in a collection MANAGER manages: the post detail rule finds
// each one for every signed-in viewer below, so only the comment rule's own clauses can refuse.
const PUBLIC = 1;
const TOS = 2;
const PRIVATE = 3;
const TOS_PRIVATE_UNLISTED = 4;
const UNSEARCHABLE = 5;
const EARLY_ACCESS = 6;
const UNLISTED = 7;
const DRAFT_TOS = 8; // unpublished: the detail rule already refuses a stranger

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "Collection" (id int PRIMARY KEY);
    CREATE TABLE "CollectionContributor" ("collectionId" int, "userId" int, permissions text[]);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, "modelVersionId" int, "nsfwLevel" int NOT NULL DEFAULT 1,
      "publishedAt" timestamp(3), "collectionId" int REFERENCES "Collection"(id),
      "tosViolation" boolean NOT NULL DEFAULT false, unlisted boolean NOT NULL DEFAULT false,
      availability "Availability" NOT NULL DEFAULT 'Public'
    );
    INSERT INTO "Collection" VALUES (1);
    INSERT INTO "CollectionContributor" VALUES (1, ${MANAGER}, ARRAY['MANAGE']);
    INSERT INTO "Post" (id, "userId", "publishedAt", "collectionId", "tosViolation", availability, unlisted) VALUES
      (${PUBLIC}, ${OWNER}, now() - interval '1 day', 1, false, 'Public', false),
      (${TOS}, ${OWNER}, now() - interval '1 day', 1, true, 'Public', false),
      (${PRIVATE}, ${OWNER}, now() - interval '1 day', 1, false, 'Private', false),
      (${TOS_PRIVATE_UNLISTED}, ${OWNER}, now() - interval '1 day', 1, true, 'Private', true),
      (${UNSEARCHABLE}, ${OWNER}, now() - interval '1 day', 1, false, 'Unsearchable', false),
      (${EARLY_ACCESS}, ${OWNER}, now() - interval '1 day', 1, false, 'EarlyAccess', false),
      (${UNLISTED}, ${OWNER}, now() - interval '1 day', 1, false, 'Public', true),
      (${DRAFT_TOS}, ${OWNER}, null, null, true, 'Public', false);
  `);
});

afterAll(async () => {
  await h?.stop();
});

type Viewer = { id: number; isModerator?: boolean } | undefined;

const found = async (
  rule: (v: Viewer) => ReturnType<typeof getPostDetailVisibility>,
  id: number,
  viewer: Viewer
) => !!(await h.prisma.post.findFirst({ where: { id, ...rule(viewer) }, select: { id: true } }));

const owner = { id: OWNER, isModerator: false };
const moderator = { id: MODERATOR, isModerator: true };
const stranger = { id: STRANGER, isModerator: false };
const manager = { id: MANAGER, isModerator: false };

describe("a post's comment section", () => {
  it.each([
    ['removed for a ToS violation', TOS],
    ['set to Private', PRIVATE],
    ['removed, Private and unlisted', TOS_PRIVATE_UNLISTED],
  ])('%s is kept by its owner and moderators, and refused to everyone else', async (_l, id) => {
    expect(await found(getPostCommentsVisibility, id, owner)).toBe(true);
    expect(await found(getPostCommentsVisibility, id, moderator)).toBe(true);
    expect(await found(getPostCommentsVisibility, id, stranger)).toBe(false);
    expect(await found(getPostCommentsVisibility, id, manager)).toBe(false);
    expect(await found(getPostCommentsVisibility, id, undefined)).toBe(false);
  });

  it.each([
    ['public', PUBLIC],
    ['Unsearchable', UNSEARCHABLE],
    ['EarlyAccess', EARLY_ACCESS],
    ['unlisted', UNLISTED],
  ])('%s is open to every viewer', async (_l, id) => {
    for (const viewer of [owner, moderator, stranger, manager, undefined])
      expect(await found(getPostCommentsVisibility, id, viewer)).toBe(true);
  });

  it("still applies the post detail rule: a stranger is refused the owner's ToS'd draft", async () => {
    expect(await found(getPostCommentsVisibility, DRAFT_TOS, owner)).toBe(true);
    expect(await found(getPostCommentsVisibility, DRAFT_TOS, moderator)).toBe(true);
    expect(await found(getPostCommentsVisibility, DRAFT_TOS, stranger)).toBe(false);
  });

  // Control: the post detail rule alone (the post page's read) finds every refused post above for
  // every viewer, so the refusals are the comment rule's own.
  it.each([TOS, PRIVATE, TOS_PRIVATE_UNLISTED])(
    'refuses post %i where the post detail rule alone finds it',
    async (id) => {
      for (const viewer of [stranger, manager, undefined])
        expect(await found(getPostDetailVisibility, id, viewer)).toBe(true);
    }
  );
});
