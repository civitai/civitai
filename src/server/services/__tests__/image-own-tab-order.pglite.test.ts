import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImageSort } from '~/server/common/enums';
import { ownTabOrderBy } from '~/server/services/image-own-tab-order';
import { getRowCursor } from '~/server/utils/pagination-helpers';

// The owner's media tab as getAllImages pages it: its `sortAt, id` order and the cursor getRowCursor
// issues for it (`CONCAT(sortAt, '|', id)`, Postgres' text form of a timestamp), read back the
// way the next page reads it. LIMIT n + 1, the extra row's cursor the first row of the next page.

type Sort = ImageSort.Newest | ImageSort.Oldest;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  // Ids are upload order. 1 and 2 were scheduled: uploaded first, live last. 3-5 share a go-live
  // time whose fraction Postgres prints without its trailing zero; 6 and 7 one on a whole second.
  await db.exec(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, "sortAt" timestamp(3) NOT NULL);
    CREATE INDEX "Image_userId_sortAt_id_idx" ON "Image" ("userId", "sortAt", "id");
    INSERT INTO "Image" (id, "sortAt") VALUES
      (1, '2027-01-10 12:00:00.500'), (2, '2027-01-10 12:00:00.500'),
      (3, '2026-12-14 08:00:00.120'), (4, '2026-12-14 08:00:00.120'), (5, '2026-12-14 08:00:00.120'),
      (6, '2026-11-13 08:00:00'), (7, '2026-11-13 08:00:00'),
      (8, '2026-12-15 19:40:00.001');
  `);
});
afterAll(() => db.close());

async function page(sort: Sort, limit: number, cursor?: string) {
  const { where, prop } = getRowCursor(ownTabOrderBy(sort), cursor);
  const sql = Prisma.sql`SELECT i.id, ${Prisma.raw(prop)} "cursorId" FROM "Image" i
    WHERE ${where ?? Prisma.sql`TRUE`} ORDER BY ${Prisma.raw(ownTabOrderBy(sort))} LIMIT ${
    limit + 1
  }`;
  const rows = (await db.query<{ id: number; cursorId: string }>(sql.text, sql.values)).rows;
  return { ids: rows.slice(0, limit).map((r) => r.id), nextCursor: rows[limit]?.cursorId };
}

// Capped, so a cursor that hands back an earlier row fails on the list instead of hanging the run.
async function everyPage(sort: Sort, limit: number) {
  const seen: number[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const result = await page(sort, limit, cursor);
    seen.push(...result.ids);
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return seen;
}

const newest = [2, 1, 8, 5, 4, 3, 7, 6];

describe("the owner's media tab order", () => {
  it.each([1, 2, 3])('pages Newest through every image once at %i per page', async (limit) => {
    expect(await everyPage(ImageSort.Newest, limit)).toEqual(newest);
  });

  it.each([1, 2, 3])('pages Oldest through every image once at %i per page', async (limit) => {
    expect(await everyPage(ImageSort.Oldest, limit)).toEqual([...newest].reverse());
  });

  // Migration 20280128130000's index: the cursor must be a seek in it, not a filter over every row
  // of the owner's (27 s for a ~900k-image gallery without one).
  it.each([ImageSort.Newest, ImageSort.Oldest])(
    'seeks %s pages in the owner index',
    async (sort) => {
      const { where } = getRowCursor(ownTabOrderBy(sort), '2026-12-14 08:00:00.12|4');
      const sql = Prisma.sql`EXPLAIN SELECT i.id FROM "Image" i WHERE i."userId" = 1 AND ${where!}
      ORDER BY ${Prisma.raw(ownTabOrderBy(sort))} LIMIT 51`;
      // A table this small is cheapest to scan whole; turn that off to see what the index can serve.
      await db.exec('SET enable_seqscan = off; SET enable_bitmapscan = off');
      try {
        const plan = (await db.query<{ 'QUERY PLAN': string }>(sql.text, sql.values)).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
        expect(plan).toContain('Image_userId_sortAt_id_idx');
        expect(plan).toMatch(/Index Cond: .*ROW\("sortAt", id\)/);
        expect(plan).not.toContain('Sort Key');
      } finally {
        await db.exec('RESET enable_seqscan; RESET enable_bitmapscan');
      }
    }
  );
});
