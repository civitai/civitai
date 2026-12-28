import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * A reaction to a post is taken only once `post.get` would serve the post to the reactor, so a
 * scheduled post takes none before it publishes. Post rows live in an in-process Postgres; the
 * Kysely reads get the same answers as `$queryRaw`.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const pglite = vi.hoisted(() => ({ raw: undefined as undefined | ((...a: unknown[]) => unknown) }));
const answer = async (strings: readonly string[], ...values: unknown[]) =>
  ((await pglite.raw?.(strings, ...values)) ?? []) as unknown[];

vi.mock('~/server/db/kyselyDb', async () => {
  const { fakeKysely } = await import('~/test-utils/kysely-raw-fake');
  return { kyselyRead: fakeKysely(answer), kyselyWrite: fakeKysely(answer) };
});
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy } = await import('~/test-utils/kysely-raw-fake');
  return fakeKyselyDbLazy(answer, answer);
});

const { toggleReactionHandler } = await import('~/server/controllers/reaction.controller');

const OWNER = 5;
const STRANGER = 30;
const PUBLISHED = 1;
const SCHEDULED = 2;

beforeAll(async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "User" (
      id int PRIMARY KEY, username text, "deletedAt" timestamp, image text, "profilePictureId" int
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, name text, url text, "nsfwLevel" int, hash text, "userId" int,
      ingestion text, "needsReview" text, "modelRestricted" boolean, "blockedFor" text, type text,
      width int, height int, metadata jsonb
    );
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, name text, type text, data jsonb, source text);
    CREATE TABLE "UserCosmetic" (
      "userId" int, "cosmeticId" int, "equippedAt" timestamp, "equippedToId" int, data jsonb,
      "claimKey" text
    );
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "publishedAt" timestamp, "modelId" int);
    CREATE TABLE "Tag" (id int PRIMARY KEY, name text, "isCategory" boolean);
    CREATE TABLE "TagsOnPost" ("postId" int, "tagId" int);
    CREATE TABLE "Collection" (id int PRIMARY KEY);
    CREATE TABLE "CollectionContributor" ("collectionId" int, "userId" int, permissions text[]);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT ${OWNER}, nsfw boolean DEFAULT false,
      "nsfwLevel" int NOT NULL DEFAULT 1, title text, detail text, "modelVersionId" int,
      "publishedAt" timestamp, availability "Availability" NOT NULL DEFAULT 'Public',
      "collectionId" int, "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "User" (id, username) VALUES (${OWNER}, 'author');
    INSERT INTO "Post" (id, "publishedAt") VALUES
      (${PUBLISHED}, now() - interval '1 day'),
      (${SCHEDULED}, now() + interval '1 day');
  `);
  const raw = pgliteRaw(db);
  pglite.raw = (strings, ...values) =>
    raw.queryRaw(strings as TemplateStringsArray, ...(values as unknown[]));
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(raw.queryRaw);
});

const as = (id: number) =>
  ({
    user: { id, isModerator: false },
    track: { reaction: vi.fn(async () => undefined) },
  } as never);
const react = (postId: number) =>
  toggleReactionHandler({
    ctx: as(STRANGER),
    input: { entityType: 'post', entityId: postId, reaction: 'Like' },
  }).then(
    () => 'taken',
    (error: unknown) => error
  );
const notFound = expect.objectContaining({ code: 'NOT_FOUND' });

const narrowKey = {
  apiKeyId: 9,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9 },
  tokenScope: 1n,
};
const authorReacts = (credential: object) =>
  toggleReactionHandler({
    ctx: { ...(as(OWNER) as object), ...credential } as never,
    input: { entityType: 'post', entityId: SCHEDULED, reaction: 'Like' },
  }).then(
    () => 'taken',
    (error: unknown) => error
  );

describe("the author's reaction to their own scheduled post", () => {
  it('is taken on their session', async () => {
    dbMock.dbWrite.postReaction.count.mockResolvedValue(0);
    expect(await authorReacts({})).toBe('taken');
  });

  it('is refused as not found on their narrow-scope key, which reads as no one', async () => {
    dbMock.dbWrite.postReaction.count.mockResolvedValue(0);
    expect(await authorReacts(narrowKey)).toEqual(notFound);
  });
});

describe('a reaction to a post', () => {
  it('is taken on a published post (control)', async () => {
    dbMock.dbWrite.postReaction.count.mockResolvedValue(0);
    expect(await react(PUBLISHED)).toBe('taken');
  });

  it('is refused as not found on a post scheduled to publish later', async () => {
    dbMock.dbWrite.postReaction.count.mockResolvedValue(0);
    expect(await react(SCHEDULED)).toEqual(notFound);
  });

  it('can still be removed from a scheduled post by a user who holds it', async () => {
    dbMock.dbWrite.postReaction.count.mockResolvedValue(1);
    expect(await react(SCHEDULED)).toBe('taken');
  });
});
