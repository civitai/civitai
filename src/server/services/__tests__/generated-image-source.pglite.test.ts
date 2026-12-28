import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { postAddImageInput } from '~/server/schema/post.schema';
import {
  getPostedOutputs,
  purgeExpiredGeneratedImageSources,
} from '~/server/services/generated-image-source.service';
import { isUndefinedTableError } from '~/server/services/idempotency-key.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20280104140000_generated_image_source/migration.sql'
  ),
  'utf8'
);

const BASE_TABLES = `
  CREATE TABLE "Post" (id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "publishedAt" TIMESTAMP(3));
  CREATE TABLE "Image" (
    id INTEGER PRIMARY KEY,
    "postId" INTEGER REFERENCES "Post"(id) ON DELETE CASCADE,
    ingestion TEXT NOT NULL DEFAULT 'Pending'
  );
  CREATE TABLE "CrucibleEntry" (id SERIAL PRIMARY KEY, "userId" INTEGER NOT NULL, "imageId" INTEGER);
`;

const OWNER = 1;
const OTHER = 2;

let pg: PGlite;
let noTable: PGlite;
const db = pgliteKysely(() => pg);
const dbNoTable = pgliteKysely(() => noTable);

async function postWithImage({
  postId,
  imageId,
  userId = OWNER,
  publishedAt = new Date() as Date | null,
  ingestion = 'Scanned',
  blobId,
}: {
  postId: number;
  imageId: number;
  userId?: number;
  publishedAt?: Date | null;
  ingestion?: string;
  blobId: string;
}) {
  await pg.query(
    `INSERT INTO "Post" (id, "userId", "publishedAt") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [postId, userId, publishedAt]
  );
  await pg.query(`INSERT INTO "Image" (id, "postId", ingestion) VALUES ($1, $2, $3)`, [
    imageId,
    postId,
    ingestion,
  ]);
  await pg.query(
    `INSERT INTO "GeneratedImageSource" ("imageId", "workflowId", "blobId") VALUES ($1, 'wf-1', $2)`,
    [imageId, blobId]
  );
}

const postedOutputs = (blobIds: string[], userId = OWNER) =>
  getPostedOutputs({ userId, blobIds }, db).then((rows) =>
    rows.sort((a, b) => a.blobId.localeCompare(b.blobId))
  );
const posted = (blobIds: string[], userId = OWNER) =>
  postedOutputs(blobIds, userId).then((rows) => rows.map((r) => r.blobId));

beforeAll(async () => {
  noTable = new PGlite();
  await noTable.exec(BASE_TABLES);
});
afterAll(async () => {
  await pg?.close();
  await noTable?.close();
});
beforeEach(async () => {
  await pg?.close();
  pg = new PGlite();
  await pg.exec(BASE_TABLES);
  await pg.exec(MIGRATION);
});

// Badge visibility policy (own published or scheduled posts, Blocked excluded, 30 days): civitai/civitai#11579.
describe('getPostedOutputs', () => {
  it("marks only outputs on the viewer's own published or scheduled posts", async () => {
    await postWithImage({ postId: 10, imageId: 100, blobId: 'published' });
    await postWithImage({ postId: 11, imageId: 101, blobId: 'draft', publishedAt: null });
    await postWithImage({
      postId: 13,
      imageId: 103,
      blobId: 'scheduled',
      publishedAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    await postWithImage({ postId: 12, imageId: 102, blobId: 'theirs', userId: OTHER });

    expect(await posted(['published', 'scheduled', 'draft', 'theirs', 'never-posted'])).toEqual([
      'published',
      'scheduled',
    ]);
    expect(await posted(['theirs'], OTHER)).toEqual(['theirs']);
  });

  it("marks an output entered only when its image is the viewer's own Crucible entry", async () => {
    await postWithImage({ postId: 10, imageId: 100, blobId: 'entry' });
    await postWithImage({ postId: 11, imageId: 101, blobId: 'post' });
    await postWithImage({ postId: 12, imageId: 102, blobId: 'both' });
    await postWithImage({ postId: 13, imageId: 103, blobId: 'both' });
    // The entry first this time, so neither the first nor the last row decides.
    await postWithImage({ postId: 14, imageId: 104, blobId: 'entry-first' });
    await postWithImage({ postId: 15, imageId: 105, blobId: 'entry-first' });
    await pg.query(
      `INSERT INTO "CrucibleEntry" ("userId", "imageId") VALUES ($1, 100), ($1, 103), ($1, 104), ($2, 101)`,
      [OWNER, OTHER]
    );

    expect(await postedOutputs(['entry', 'post', 'both', 'entry-first'])).toEqual([
      { blobId: 'both', entered: true },
      { blobId: 'entry', entered: true },
      { blobId: 'entry-first', entered: true },
      { blobId: 'post', entered: false },
    ]);
  });

  it('drops the badge when the image is deleted', async () => {
    await postWithImage({ postId: 10, imageId: 100, blobId: 'b1' });
    expect(await posted(['b1'])).toEqual(['b1']);

    await pg.query(`DELETE FROM "Image" WHERE id = 100`);

    expect(await posted(['b1'])).toEqual([]);
    expect((await pg.query(`SELECT 1 FROM "GeneratedImageSource"`)).rows).toHaveLength(0);
  });

  it('drops the badge for an image kept as Blocked on a published post', async () => {
    await postWithImage({ postId: 10, imageId: 100, blobId: 'kept', ingestion: 'Blocked' });
    await postWithImage({ postId: 10, imageId: 101, blobId: 'live' });

    expect(await posted(['kept', 'live'])).toEqual(['live']);
  });

  it('ignores rows past the 30 days', async () => {
    await postWithImage({ postId: 10, imageId: 100, blobId: 'old' });
    await pg.query(
      `UPDATE "GeneratedImageSource" SET "createdAt" = now() - interval '31 days' WHERE "imageId" = 100`
    );

    expect(await posted(['old'])).toEqual([]);
  });
});

describe('purgeExpiredGeneratedImageSources', () => {
  it('deletes only rows past the 30 days, in batches', async () => {
    for (const id of [100, 101, 102])
      await postWithImage({ postId: 10, imageId: id, blobId: `b${id}` });
    await pg.query(
      `UPDATE "GeneratedImageSource" SET "createdAt" = now() - interval '31 days' WHERE "imageId" IN (100, 101)`
    );

    expect(await purgeExpiredGeneratedImageSources({ db, batch: 1 })).toBe(2);
    const left = (
      await pg.query<{ imageId: number }>(`SELECT "imageId" FROM "GeneratedImageSource"`)
    ).rows;
    expect(left).toEqual([{ imageId: 102 }]);
  });

  it('throws an error the purge job reads as "table not applied yet" before the migration', async () => {
    const error = await purgeExpiredGeneratedImageSources({ db: dbNoTable }).catch((e) => e);
    expect(isUndefinedTableError(error)).toBe(true);
  });
});

describe('post.addImage input', () => {
  it('keeps the generated output through the server schema', () => {
    const parsed = postAddImageInput.parse({
      postId: 1,
      url: '6e9c3f1a-2b4d-4c8e-9f1a-3b5d7e9c1a2b',
      type: 'image',
      generatedOutput: { workflowId: 'wf-1', blobId: 'blob-1' },
    });
    expect(parsed.generatedOutput).toEqual({ workflowId: 'wf-1', blobId: 'blob-1' });
  });
});
