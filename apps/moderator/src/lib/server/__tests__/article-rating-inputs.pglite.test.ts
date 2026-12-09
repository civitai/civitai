import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KEPT_HIDE_MARKER } from '@civitai/shared/kept-hide-marker';
import { articleModerationFloorText } from '@civitai/shared/rated-entity-sql';
import { getArticleRatingInputs, isCountedArticleImage } from '../article-rating-inputs';
import {
  freshRatingReviewDb,
  ratingReviewKysely,
  rows,
  seedArticle,
  seedEm,
} from './rating-review-pglite.harness';

const PG = 1;
const PG13 = 2;
const R = 4;
const X = 8;

let db: PGlite;
let kysely: Kysely<DB>;

beforeEach(async () => {
  db = await freshRatingReviewDb();
  await db.exec(`ALTER TABLE "Image" ADD COLUMN "metadata" JSONB`);
  kysely = ratingReviewKysely(db);
});

afterEach(async () => {
  await db.close();
});

async function image(
  nsfwLevel: number,
  opts: { ingestion?: string; minor?: boolean; keptHidden?: boolean } = {}
) {
  const [r] = await rows<{ id: number }>(
    db,
    `INSERT INTO "Image" ("url", "type", "nsfwLevel", "ingestion", "minor", "metadata")
     VALUES ('k', 'image', $1, $2, $3, $4::jsonb) RETURNING "id"`,
    [
      nsfwLevel,
      opts.keptHidden ? 'Blocked' : opts.ingestion ?? 'Scanned',
      opts.minor ?? false,
      opts.keptHidden ? JSON.stringify({ [KEPT_HIDE_MARKER]: 1 }) : null,
    ]
  );
  return r.id;
}
const body = (articleId: number, imageId: number) =>
  db.query(
    `INSERT INTO "ImageConnection" ("imageId", "entityType", "entityId") VALUES ($1, 'Article', $2)`,
    [imageId, articleId]
  );

/** The level `updateArticleNsfwLevels` (src/server/services/nsfwLevels.service.ts) writes, with the
 *  override left out: a parity pin, so the card's inputs cannot drift from the level authors see. */
async function mainAppDerived(articleId: number): Promise<number> {
  const kept = (alias: string) =>
    `AND NOT COALESCE(${alias}.ingestion = 'Blocked' AND jsonb_typeof(${alias}."metadata") = 'object' AND ${alias}."metadata" ? '${KEPT_HIDE_MARKER}', false)`;
  const [r] = await rows<{ level: number }>(
    db,
    `WITH level AS (
       SELECT a.id, GREATEST(COALESCE(max(cover."nsfwLevel"), 0), COALESCE(max(banner."nsfwLevel"), 0),
         COALESCE(max(content_imgs."nsfwLevel"), 0)) AS "nsfwLevel"
       FROM "Article" a
       LEFT JOIN "Image" cover ON a."coverId" = cover.id AND cover."ingestion" IN ('Scanned', 'Blocked') ${kept(
         'cover'
       )}
       LEFT JOIN "Image" banner ON a."bannerId" = banner.id AND banner."ingestion" IN ('Scanned', 'Blocked') ${kept(
         'banner'
       )}
       LEFT JOIN "ImageConnection" ic ON ic."entityId" = a.id AND ic."entityType" = 'Article'
       LEFT JOIN "Image" content_imgs ON ic."imageId" = content_imgs.id AND content_imgs."ingestion" = 'Scanned' ${kept(
         'content_imgs'
       )}
       WHERE a.id = $1 GROUP BY a.id
     ), mf AS (SELECT a.id, ${articleModerationFloorText(
       'a.id'
     )} AS "floor" FROM "Article" a WHERE a.id = $1)
     SELECT GREATEST(a."userNsfwLevel", level."nsfwLevel", mf."floor") AS level
     FROM "Article" a JOIN level ON level.id = a.id JOIN mf ON mf.id = a.id`,
    [articleId]
  );
  return r.level;
}

const inputsOf = async (articleId: number) =>
  (await getArticleRatingInputs(kysely, [articleId])).get(articleId)!;

describe('getArticleRatingInputs', () => {
  it('names the one body image that lifts a PG article to R, and counts the rest', async () => {
    const cover = await image(PG);
    const articleId = await seedArticle(db, { userNsfwLevel: PG, coverId: cover });
    const raiser = await image(R);
    for (let n = 0; n < 5; n++) await body(articleId, await image(PG));
    await body(articleId, raiser);
    await seedEm(db, { entityType: 'Article', entityId: articleId, nsfwLevel: PG13 });

    const inputs = await inputsOf(articleId);

    expect(inputs).toMatchObject({
      derivedLevel: R,
      authorLevel: PG,
      moderatorLevel: null,
      textScanFloor: PG13,
      setterTotal: 1,
      belowCount: 6,
      uncountedCount: 0,
    });
    expect(inputs.setters.map((s) => [s.id, s.role])).toEqual([[raiser, 'body']]);
    expect(inputs.derivedLevel).toBe(await mainAppDerived(articleId));
  });

  it('skips unscanned and kept-hidden images, and counts a Blocked cover as the main app does', async () => {
    const blockedCover = await image(R, { ingestion: 'Blocked' });
    const hiddenBanner = await image(X, { keptHidden: true });
    const articleId = await seedArticle(db, {
      userNsfwLevel: PG,
      coverId: blockedCover,
      bannerId: hiddenBanner,
    });
    await body(articleId, await image(X, { ingestion: 'Pending' }));
    await body(articleId, await image(PG13));

    const inputs = await inputsOf(articleId);

    expect(inputs.setters.map((s) => [s.id, s.role])).toEqual([[blockedCover, 'cover']]);
    expect(inputs).toMatchObject({ derivedLevel: R, uncountedCount: 2, belowCount: 1 });
    expect(inputs.derivedLevel).toBe(await mainAppDerived(articleId));
  });

  it('does not count a Blocked body image, but counts it as a Blocked cover', async () => {
    const blockedBody = await image(X, { ingestion: 'Blocked' });
    const both = await image(PG13, { ingestion: 'Blocked' });
    const articleId = await seedArticle(db, { userNsfwLevel: PG, coverId: both });
    await body(articleId, blockedBody);
    await body(articleId, both);

    const inputs = await inputsOf(articleId);

    expect(inputs).toMatchObject({ derivedLevel: PG13, uncountedCount: 1, belowCount: 0 });
    expect(inputs.setters.map((s) => [s.id, s.role])).toEqual([[both, 'cover']]);
    expect(inputs.derivedLevel).toBe(await mainAppDerived(articleId));
  });

  it('lists no image when the text scan or the author sets the level, and reports the pin', async () => {
    const articleId = await seedArticle(db, { userNsfwLevel: PG, moderatorNsfwLevel: PG });
    await body(articleId, await image(PG13));
    await seedEm(db, { entityType: 'Article', entityId: articleId, nsfwLevel: R });

    const inputs = await inputsOf(articleId);

    expect(inputs).toMatchObject({
      derivedLevel: R,
      floor: R,
      textScanFloor: R,
      setters: [],
      moderatorLevel: PG,
    });
    expect(inputs.derivedLevel).toBe(await mainAppDerived(articleId));
  });

  it('orders setters body, cover, banner, lists an image in two roles once, and flags minor ones', async () => {
    const shared = await image(R, { minor: true });
    const banner = await image(R);
    const articleId = await seedArticle(db, { coverId: shared, bannerId: banner });
    const second = await image(R);
    await body(articleId, second);
    await body(articleId, shared);

    const { setters, setterTotal } = await inputsOf(articleId);

    expect(setters.map((s) => [s.id, s.role, s.minor])).toEqual([
      [shared, 'body', true],
      [second, 'body', false],
      [banner, 'banner', false],
    ]);
    expect(setterTotal).toBe(3);
  });
});

describe('isCountedArticleImage', () => {
  it("accepts the article's own counted images and refuses another article's or an uncounted one", async () => {
    const cover = await image(PG);
    const articleId = await seedArticle(db, { coverId: cover });
    const own = await image(R);
    const pending = await image(R, { ingestion: 'Pending' });
    await body(articleId, own);
    await body(articleId, pending);
    const other = await seedArticle(db);
    const foreign = await image(R);
    await body(other, foreign);

    expect(await isCountedArticleImage(kysely, articleId, own)).toBe(true);
    expect(await isCountedArticleImage(kysely, articleId, cover)).toBe(true);
    expect(await isCountedArticleImage(kysely, articleId, foreign)).toBe(false);
    expect(await isCountedArticleImage(kysely, articleId, pending)).toBe(false);
  });
});
