import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  articleImageLevelText,
  articleScannedImageLevelText,
} from '@civitai/db-queries/article-nsfw-level';
import { KEPT_HIDE_MARKER } from '@civitai/shared/kept-hide-marker';
import { computeArticleDerivedNsfwLevel } from '../rated-entity-derivation';
import { freshRatingReviewDb, ratingReviewKysely, rows } from './rating-review-pglite.harness';

// Frozen copies of the level SQL from before the shared builders. The equality tests compare the
// builders against them, so replacing them with the builders would make those tests prove nothing.
const kept = (alias: string) =>
  `AND NOT COALESCE(${alias}.ingestion = 'Blocked' AND jsonb_typeof(${alias}."metadata") = 'object' AND ${alias}."metadata" ? '${KEPT_HIDE_MARKER}', false)`;
const PRIOR_WRITTEN = `SELECT a.id, GREATEST(COALESCE(max(cover."nsfwLevel"), 0), COALESCE(max(banner."nsfwLevel"), 0),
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
  )}`;
const PRIOR_AUTO_APPROVE = `SELECT a.id, GREATEST(COALESCE(max(cover."nsfwLevel"), 0), COALESCE(max(banner."nsfwLevel"), 0),
    COALESCE(max(content_imgs."nsfwLevel"), 0)) AS "nsfwLevel"
  FROM "Article" a
  LEFT JOIN "Image" cover ON a."coverId" = cover.id AND cover."ingestion" = 'Scanned'
  LEFT JOIN "Image" banner ON a."bannerId" = banner.id AND banner."ingestion" = 'Scanned'
  LEFT JOIN "ImageConnection" ic ON ic."entityId" = a.id AND ic."entityType" = 'Article'
  LEFT JOIN "Image" content_imgs ON ic."imageId" = content_imgs.id AND content_imgs."ingestion" = 'Scanned'`;

type ImageState = { nsfwLevel: number; ingestion: string; keptHidden?: boolean } | null;
const STATES: ImageState[] = [
  null,
  { nsfwLevel: 2, ingestion: 'Scanned' },
  { nsfwLevel: 32, ingestion: 'Blocked' },
  { nsfwLevel: 8, ingestion: 'Pending' },
  { nsfwLevel: 16, ingestion: 'Blocked', keptHidden: true },
];
const BODIES: ImageState[][] = [
  [],
  [{ nsfwLevel: 4, ingestion: 'Scanned' }],
  [{ nsfwLevel: 32, ingestion: 'Blocked' }],
  [
    { nsfwLevel: 8, ingestion: 'Error' },
    { nsfwLevel: 1, ingestion: 'Scanned' },
  ],
  [{ nsfwLevel: 16, ingestion: 'Blocked', keptHidden: true }],
  // Two counted body images: max() gives 4, where bit_or would give 5.
  [
    { nsfwLevel: 1, ingestion: 'Scanned' },
    { nsfwLevel: 4, ingestion: 'Scanned' },
  ],
];

let db: PGlite;
const articleIds: number[] = [];

async function image(state: ImageState) {
  if (!state) return null;
  const [r] = await rows<{ id: number }>(
    db,
    `INSERT INTO "Image" ("nsfwLevel", "ingestion", "metadata") VALUES ($1, $2, $3::jsonb) RETURNING "id"`,
    [
      state.nsfwLevel,
      state.ingestion,
      state.keptHidden ? JSON.stringify({ [KEPT_HIDE_MARKER]: 1 }) : null,
    ]
  );
  return r.id;
}

// One article per cover x banner x body combination.
beforeAll(async () => {
  db = await freshRatingReviewDb();
  await db.exec(`ALTER TABLE "Image" ADD COLUMN "metadata" JSONB`);
  for (const cover of STATES)
    for (const banner of STATES)
      for (const bodies of BODIES) {
        const [a] = await rows<{ id: number }>(
          db,
          `INSERT INTO "Article" ("coverId", "bannerId") VALUES ($1, $2) RETURNING "id"`,
          [await image(cover), await image(banner)]
        );
        for (const b of bodies)
          await db.query(
            `INSERT INTO "ImageConnection" ("imageId", "entityType", "entityId") VALUES ($1, 'Article', $2)`,
            [await image(b), a.id]
          );
        articleIds.push(a.id);
      }
  // Another entity's image on an article's id must not count.
  await db.query(
    `INSERT INTO "ImageConnection" ("imageId", "entityType", "entityId") VALUES ($1, 'Post', $2)`,
    [await image({ nsfwLevel: 16, ingestion: 'Scanned' }), articleIds[0]]
  );
});

afterAll(async () => {
  await db.close();
});

const levels = async (levelSql: string) =>
  rows<{ id: number; nsfwLevel: number }>(
    db,
    `${levelSql} WHERE a.id = ANY($1::int[]) GROUP BY a.id ORDER BY a.id`,
    [articleIds]
  );

describe('the shared article image level', () => {
  it('writes the level the prior SQL wrote, for every image combination', async () => {
    const shared = await levels(articleImageLevelText());
    expect(shared).toHaveLength(articleIds.length);
    expect(shared).toEqual(await levels(PRIOR_WRITTEN));
  });

  it('reads the level the prior auto-approve SQL read, for every image combination', async () => {
    const shared = await levels(articleScannedImageLevelText());
    expect(shared).toEqual(await levels(PRIOR_AUTO_APPROVE));
    // The two readings differ on these fixtures, so neither equality holds by accident.
    expect(shared).not.toEqual(await levels(articleImageLevelText()));
  });

  it("is what the moderator app's auto-approve derivation reads", async () => {
    const kysely = ratingReviewKysely(db);
    const prior = await levels(PRIOR_AUTO_APPROVE);
    for (const { id, nsfwLevel } of prior)
      expect(await computeArticleDerivedNsfwLevel(kysely, id)).toBe(nsfwLevel);
  });
});
