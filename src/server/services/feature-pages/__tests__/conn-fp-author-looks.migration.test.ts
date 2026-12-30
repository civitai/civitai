import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migration } from '~/server/services/__tests__/comment-v3-fixture';

// The connector's views of a comment author, over cut-down site tables: what they must never return.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TABLES = `
CREATE TABLE "User"(id int PRIMARY KEY, username text, "deletedAt" timestamp, "bannedAt" timestamp,
  muted boolean NOT NULL DEFAULT false, image text, "profilePictureId" int);
CREATE TABLE "CommentV3"(id serial PRIMARY KEY, "entityType" text, "entityId" int, "userId" int, content text,
  "createdAt" timestamp, "deletedAt" timestamp, "tosViolation" boolean, hidden boolean);
CREATE TABLE "TextScanHold"("entityType" text, "entityId" int, label text, status text);
CREATE TABLE "EntityModeration"("entityType" text, "entityId" int, status text, "triggeredLabels" text[], "contentHash" text);
CREATE TABLE "FeaturePageCommentMirror"("commentId" int, "goneCause" text, version int, "removeWantedAt" timestamp,
  "liftGrantedVersion" int, "scanClearVersion" int);
CREATE TABLE "FeaturePageTopic"(id int, urn text);
CREATE TABLE "FeaturePageAuthorErasure"("userId" int);
CREATE TABLE "Image"(id int PRIMARY KEY, url text NOT NULL, type text NOT NULL, ingestion text NOT NULL,
  "scannedAt" timestamp, "nsfwLevel" int NOT NULL, "tosViolation" boolean NOT NULL, "needsReview" text, "blockedFor" text);
CREATE TABLE "Cosmetic"(id int PRIMARY KEY, type text NOT NULL, name text NOT NULL, data jsonb,
  "createdById" int, flags int NOT NULL DEFAULT 0);
CREATE TABLE "UserCosmetic"("userId" int, "cosmeticId" int, "equippedAt" timestamp, "equippedToId" int);
CREATE TABLE "CosmeticShopItem"(id serial PRIMARY KEY, "cosmeticId" int, "addedById" int, status text, meta jsonb);
`;
const ART = '11111111-2222-3333-4444-555555555555';
const CREATOR = 50;

let db: PGlite;
const rows = async <T>(sql: string) => (await db.query<T>(sql)).rows;
const pictures = () => rows<{ id: number }>('SELECT * FROM conn_fp."ProfilePicture"');
const worn = async () =>
  (
    await rows<{ cosmetics: Record<string, { name?: string }> }>(
      'SELECT * FROM conn_fp."AuthorCosmetics"'
    )
  )[0]?.cosmetics;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(TABLES);
  await db.exec(migration('20280108140000_conn_fp_scoping_views'));
  await db.exec(migration('20280108150000_conn_fp_no_label_values'));
  // Twice, as a re-run would.
  for (let i = 0; i < 2; i++) await db.exec(migration('20280203120000_conn_fp_author_looks'));
});

beforeEach(async () => {
  await db.exec(`
    TRUNCATE "User", "CommentV3", "Image", "Cosmetic", "UserCosmetic", "CosmeticShopItem";
    INSERT INTO "User"(id, username, image, "profilePictureId") VALUES (1, 'ada', 'unscanned', 10);
    INSERT INTO "CommentV3"("entityType", "entityId", "userId") VALUES ('featurePage', 1, 1);
    INSERT INTO "Image" VALUES (10, '${ART}', 'image', 'Scanned', now(), 1, false, NULL, NULL);
    INSERT INTO "Cosmetic" VALUES (20, 'Badge', 'Gold', '{"url":"${ART}"}', NULL, 0);
    INSERT INTO "UserCosmetic" VALUES (1, 20, now(), NULL);`);
});

describe('conn_fp."ProfilePicture"', () => {
  it("returns a comment author's scanned PG picture, and never User.image", async () => {
    expect(await pictures()).toMatchObject([{ id: 10, url: ART, inReview: false }]);
    expect(Object.keys((await rows<object>('SELECT * FROM conn_fp."User"'))[0])).not.toContain(
      'image'
    );
  });

  it.each([
    `ingestion = 'Pending'`,
    `"scannedAt" = NULL`,
    `"nsfwLevel" = 2`,
    `"tosViolation" = true`,
    `"needsReview" = 'minor'`,
    `"blockedFor" = 'tos'`,
    `type = 'video'`,
  ])('returns nothing when %s', async (change) => {
    await db.exec(`UPDATE "Image" SET ${change}`);
    expect(await pictures()).toEqual([]);
  });

  it('returns no picture that no commenter wears', async () => {
    await db.exec(`
      INSERT INTO "User"(id, username, "profilePictureId") VALUES (2, 'bob', 11);
      INSERT INTO "Image" SELECT v.id, url, type, ingestion, "scannedAt", "nsfwLevel", "tosViolation", "needsReview", "blockedFor"
        FROM "Image", (VALUES (11), (12)) v(id);`);
    expect((await pictures()).map((picture) => picture.id)).toEqual([10]);
  });

  it('returns nothing for someone who has not commented on a feature page', async () => {
    await db.exec(`UPDATE "CommentV3" SET "entityType" = 'image'`);
    expect(await pictures()).toEqual([]);
    expect(await worn()).toBeUndefined();
  });
});

describe('conn_fp."AuthorCosmetics"', () => {
  it('returns the badge put on last, and none that is owned or on an item only', async () => {
    await db.exec(`
      INSERT INTO "Cosmetic" VALUES (21, 'Badge', 'New', '{"url":"${ART}"}', NULL, 0),
        (22, 'NamePlate', 'Owned', '{"variant":"text","color":"#fff"}', NULL, 0),
        (23, 'ProfileDecoration', 'On an item', '{"url":"${ART}"}', NULL, 0);
      INSERT INTO "UserCosmetic" VALUES (1, 21, now() + interval '1 day', NULL), (1, 22, NULL, NULL), (1, 23, now(), 5);`);
    const cosmetics = await worn();
    expect(Object.keys(cosmetics)).toEqual(['badge']);
    expect(cosmetics.badge.name).toBe('New');
  });

  it.each([
    ['its listing is published', 'Published', '{}', true],
    ['an unpublished listing was approved', 'Archived', '{"displayApproved":true}', true],
    ['an unpublished listing has no verdict', 'Archived', '{}', false],
    ['it was refused', 'Rejected', '{"displayApproved":false}', false],
    ['it was taken down', 'Archived', '{"displayApproved":true,"takedown":{"at":1}}', false],
  ])("a creator's cosmetic when %s", async (_, status, meta, shown) => {
    await db.exec(`UPDATE "Cosmetic" SET "createdById" = ${CREATOR};
      INSERT INTO "CosmeticShopItem"("cosmeticId", "addedById", status, meta) VALUES (20, ${CREATOR}, '${status}', '${meta}');`);
    expect(!!(await worn())).toBe(shown);
  });

  it('hides a creator cosmetic whose listing was deleted while withheld', async () => {
    await db.exec(`UPDATE "Cosmetic" SET "createdById" = ${CREATOR}, flags = 4`);
    expect(await worn()).toBeUndefined();
  });

  const url = `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${ART}/width=96,optimized=true/${ART}.jpeg`;
  const offsets = { top: -50, right: 50, bottom: 0, left: 1.5 };
  const wear = async (type: string, data: object, name = 'Gold') => {
    await db.query('UPDATE "Cosmetic" SET type = $1, data = $2, name = $3', [
      type,
      JSON.stringify(data),
      name,
    ]);
    return worn();
  };

  // The platform drops a comment whose author has a value outside comment@v1's limits.
  it.each<[string, string, object, object | undefined]>([
    [
      'a badge',
      'Badge',
      { url: ART, animated: true },
      { badge: { url, name: 'Gold', animated: true } },
    ],
    ['a badge whose url is no image id', 'Badge', { url: `${ART}/x` }, undefined],
    [
      'a decoration',
      'ProfileDecoration',
      { url: ART, offset: '-4.5px', offsets },
      { decoration: { url, offset: '-4.5px', offsets } },
    ],
    [
      'a decoration whose url is no image id',
      'ProfileDecoration',
      { url: 'https://x.test/a.png' },
      undefined,
    ],
    [
      'an offset with another unit',
      'ProfileDecoration',
      { url: ART, offset: '4em' },
      { decoration: { url } },
    ],
    [
      'an offset of three digits',
      'ProfileDecoration',
      { url: ART, offset: '100px' },
      { decoration: { url } },
    ],
    ...(['top', 'right', 'bottom', 'left'] as const).flatMap((side) =>
      [-51, 51, '1', undefined].map((value): [string, string, object, object] => [
        `offsets with ${side} ${JSON.stringify(value)}`,
        'ProfileDecoration',
        { url: ART, offsets: { ...offsets, [side]: value } },
        { decoration: { url } },
      ])
    ),
    [
      'a text nameplate',
      'NamePlate',
      { variant: 'text', color: '#a1B2c3' },
      { nameplate: { variant: 'text', color: '#a1B2c3' } },
    ],
    [
      'a text nameplate with a named color',
      'NamePlate',
      { variant: 'text', color: 'red' },
      undefined,
    ],
    ['a color of five digits', 'NamePlate', { variant: 'text', color: '#12345' }, undefined],
    [
      'a gradient nameplate',
      'NamePlate',
      { variant: 'gradient', gradient: { from: '#fff', to: '#000', deg: 360 } },
      { nameplate: { variant: 'gradient', gradient: { from: '#fff', to: '#000', deg: 360 } } },
    ],
    [
      'a gradient from a bad color',
      'NamePlate',
      { variant: 'gradient', gradient: { from: 'x', to: '#000' } },
      undefined,
    ],
    [
      'a gradient to a bad color',
      'NamePlate',
      { variant: 'gradient', gradient: { from: '#fff', to: 'x' } },
      undefined,
    ],
    ...[-1, 361].map((deg): [string, string, object, object] => [
      `a gradient of ${deg} degrees`,
      'NamePlate',
      { variant: 'gradient', gradient: { from: '#fff', to: '#000', deg } },
      { nameplate: { variant: 'gradient', gradient: { from: '#fff', to: '#000' } } },
    ]),
  ])('keeps to the limits of comment@v1 for %s', async (_, type, data, expected) => {
    expect(await wear(type, data)).toEqual(expected);
  });

  it('cuts a long badge name, and leaves out a badge without one', async () => {
    expect((await wear('Badge', { url: ART }, 'n'.repeat(101))).badge.name).toBe('n'.repeat(100));
    expect(await wear('Badge', { url: ART }, '')).toBeUndefined();
  });
});
