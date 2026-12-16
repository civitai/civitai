import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImageSort } from '~/server/common/enums';
import {
  ownTabCursorSql,
  ownTabJumpSql,
  ownTabOrderBy,
} from '~/server/services/image-own-tab-order';
import { resolveJumpTo } from '~/shared/utils/jump-to-month';

// The owner's media tab paged as getAllImages pages it: LIMIT n + 1, the extra row's id the next
// cursor and the first row of the next page.

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  // Images are uploaded in id order. Post 10 was scheduled: uploaded first, published last. Posts 11
  // and 12 went live 1 ms apart; 13 a month earlier than the rest.
  await db.exec(`
    CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp(3) NOT NULL);
    CREATE TABLE "Image" (id int PRIMARY KEY, "postId" int NOT NULL);
    INSERT INTO "Post" VALUES
      (10, '2026-12-15 12:00:00'),
      (11, '2026-12-14 08:00:00.123'),
      (12, '2026-12-14 08:00:00.124'),
      (13, '2026-11-13 08:00:00');
    INSERT INTO "Image" VALUES (1, 10), (2, 10), (3, 11), (4, 12), (5, 12), (6, 13), (7, 13);
  `);
});
afterAll(() => db.close());

async function read(sort: ImageSort, where: Prisma.Sql, limit = 100) {
  const sql = Prisma.sql`SELECT i.id FROM "Image" i JOIN "Post" p ON p.id = i."postId"
    WHERE ${where} ORDER BY ${Prisma.raw(ownTabOrderBy(sort))} LIMIT ${limit}`;
  return (await db.query<{ id: number }>(sql.text, sql.values)).rows.map((r) => r.id);
}

async function page(sort: ImageSort, limit: number, cursor?: number | string) {
  const where = cursor !== undefined ? ownTabCursorSql(cursor, sort) : Prisma.sql`TRUE`;
  const ids = await read(sort, where, limit + 1);
  return { ids: ids.slice(0, limit), nextCursor: ids[limit] };
}

// Capped, so a cursor that hands back an earlier row fails on the list instead of hanging the run.
async function everyPage(sort: ImageSort, limit: number) {
  const seen: number[] = [];
  let cursor: number | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const result = await page(sort, limit, cursor);
    seen.push(...result.ids);
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return seen;
}

describe("the owner's media tab order", () => {
  it('lists Newest by when each post went live, not by upload', async () => {
    expect((await page(ImageSort.Newest, 10)).ids).toEqual([2, 1, 5, 4, 3, 7, 6]);
  });

  it('lists Oldest the other way round', async () => {
    expect((await page(ImageSort.Oldest, 10)).ids).toEqual([6, 7, 3, 4, 5, 1, 2]);
  });

  it.each([1, 2, 3])('pages Newest through every image once at %i per page', async (limit) => {
    expect(await everyPage(ImageSort.Newest, limit)).toEqual([2, 1, 5, 4, 3, 7, 6]);
  });

  it.each([1, 2, 3])('pages Oldest through every image once at %i per page', async (limit) => {
    expect(await everyPage(ImageSort.Oldest, limit)).toEqual([6, 7, 3, 4, 5, 1, 2]);
  });

  it('reads a cursor sent as a string, as a REST query param arrives', async () => {
    expect((await page(ImageSort.Newest, 2, '4')).ids).toEqual([4, 3]);
  });

  it.each(['abc', -1, 2 ** 31, new Date()])('refuses the cursor %s', (cursor) => {
    expect(() => ownTabCursorSql(cursor, ImageSort.Newest)).toThrow('Invalid cursor');
  });
});

describe("the owner's media tab jumped to a month", () => {
  const jumpTo = (sort: ImageSort) => resolveJumpTo({ jumpTo: '2026-11', sort, userId: 1 })!;

  it('starts Newest at the last post published in or before the month', async () => {
    expect(await read(ImageSort.Newest, ownTabJumpSql(jumpTo(ImageSort.Newest)))).toEqual([7, 6]);
  });

  it('starts Oldest at the first post published in or after the month', async () => {
    expect(await read(ImageSort.Oldest, ownTabJumpSql(jumpTo(ImageSort.Oldest)))).toEqual([
      6, 7, 3, 4, 5, 1, 2,
    ]);
  });
});
