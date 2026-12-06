import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { moderatorWithheldSql } from '../../../../packages/civitai-shared/src/retracted-media-tier';
import {
  CSAM_LINK_TABLES_SQL,
  CSAM_RESTRICTION_CASES,
  WITHHELD_TABLES_SQL,
  csamCaseCleanupSql,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * The tag recompute (`update_nsfw_levels_new`, from its migration) on an image withheld from a
 * moderator without the CSAM grant: a raise lands, a lowering does not. Each withheld state comes from
 * the shared cases, decided by the real rule. Ids are invented.
 */

const PRISMA = path.resolve(__dirname, '../../../../packages/civitai-db-schema/prisma');
const MIGRATION = path.join(
  PRISMA,
  'migrations/20280108130400_update_nsfw_levels_new_listed_image_table/migration.sql'
);
const PROGRAMMABILITY = path.join(PRISMA, 'programmability/update_nsfw_level.sql');

const PG13 = 2;
const X = 8;
const PG13_TAG = 1;
const X_TAG = 2;
const TARGET = { id: 990800101, url: 'withheld-fence-target' };

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    ${CSAM_LINK_TABLES_SQL}
    ${WITHHELD_TABLES_SQL}
    CREATE TABLE "Tag" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL);
    CREATE TABLE "Image" (
      id int PRIMARY KEY,
      url text NOT NULL,
      "userId" int,
      "postId" int,
      "pHash" bigint,
      "nsfwLevel" int NOT NULL DEFAULT 1,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      ingestion text NOT NULL DEFAULT 'Scanned',
      "blockedFor" text,
      "needsReview" text,
      "scanJobs" jsonb,
      metadata jsonb,
      minor boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Tag" VALUES (${PG13_TAG}, ${PG13}), (${X_TAG}, ${X});
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
}, 60_000);
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(csamCaseCleanupSql(TARGET));
  await db.exec(`DELETE FROM "TagsOnImageDetails"; DELETE FROM "Image";`);
});

async function recompute(
  { stored, tagId, hasMinor = false }: { stored: number; tagId: number; hasMinor?: boolean },
  mark: string,
  needsReview: string | null = null
) {
  await db.query(
    `INSERT INTO "Image" (id, url, "nsfwLevel", "needsReview", "scanJobs") VALUES ($1, $2, $3, $4, $5)`,
    [TARGET.id, TARGET.url, stored, needsReview, { hasMinor }]
  );
  await db.exec(mark);
  await db.query(`INSERT INTO "TagsOnImageDetails" ("imageId", "tagId") VALUES ($1, $2)`, [
    TARGET.id,
    tagId,
  ]);
  const { rows } = await db.query<{ withheld: boolean }>(
    `SELECT ${moderatorWithheldSql('i', { csamReview: false })} AS withheld
     FROM "Image" i WHERE i.id = $1`,
    [TARGET.id]
  );
  await db.exec(`SELECT update_nsfw_levels_new(ARRAY[${TARGET.id}])`);
  const after = await db.query<{ nsfwLevel: number; needsReview: string | null }>(
    `SELECT "nsfwLevel", "needsReview" FROM "Image" WHERE id = $1`,
    [TARGET.id]
  );
  return { withheld: rows[0].withheld, ...after.rows[0] };
}

const withheldStates = [
  ...CSAM_RESTRICTION_CASES.filter((c) => c.restricts).map((c) => ({
    label: c.label,
    mark: c.mark(TARGET),
    needsReview: null as string | null,
  })),
  { label: 'its own csam review', mark: '', needsReview: 'csam' },
];

describe('update_nsfw_levels_new on a withheld image', () => {
  it('carries the withheld rule as the builder writes it, in the migration and its mirror', () => {
    const guard = `"nsfwLevel" = CASE WHEN f."nsfwLevel" > i."nsfwLevel" OR NOT ${moderatorWithheldSql(
      'i',
      { csamReview: false }
    )} THEN f."nsfwLevel" ELSE i."nsfwLevel" END,`;
    expect(readFileSync(MIGRATION, 'utf8')).toContain(guard);
    expect(readFileSync(PROGRAMMABILITY, 'utf8')).toContain(guard);
  });

  it('lowers an image nothing withholds', async () => {
    expect(await recompute({ stored: X, tagId: PG13_TAG }, '')).toMatchObject({
      withheld: false,
      nsfwLevel: PG13,
    });
  });

  it.each(withheldStates)('keeps the level when the tags rate lower: $label', async (state) => {
    expect(
      await recompute({ stored: X, tagId: PG13_TAG }, state.mark, state.needsReview)
    ).toMatchObject({
      withheld: true,
      nsfwLevel: X,
    });
  });

  it.each(withheldStates)('raises the level when the tags rate higher: $label', async (state) => {
    expect(
      await recompute({ stored: PG13, tagId: X_TAG }, state.mark, state.needsReview)
    ).toMatchObject({
      withheld: true,
      nsfwLevel: X,
    });
  });

  it.each(withheldStates.filter((state) => state.needsReview === null))(
    'still sends a minor-flagged image to minor review when it keeps the level: $label',
    async (state) => {
      expect(await recompute({ stored: X, tagId: PG13_TAG, hasMinor: true }, state.mark)).toEqual({
        withheld: true,
        nsfwLevel: X,
        needsReview: 'minor',
      });
    }
  );

  it.each(CSAM_RESTRICTION_CASES.filter((c) => !c.restricts).map((c) => ({ label: c.label, c })))(
    'lowers the level when the rule withholds nothing: $label',
    async ({ c }) => {
      expect(await recompute({ stored: X, tagId: PG13_TAG }, c.mark(TARGET))).toMatchObject({
        withheld: false,
        nsfwLevel: PG13,
      });
    }
  );
});
