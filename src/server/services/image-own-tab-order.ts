import { Prisma } from '@prisma/client';
import { ImageSort } from '~/server/common/enums';
import { CURSOR_MIN, INT4_MAX } from '~/server/schema/base.schema';
import { throwBadRequestError } from '~/server/utils/errorHandling';

/**
 * The owner's media tab, read from Postgres in place of the feed, is ordered as the feed orders it:
 * by when each post went live, not by upload (`i.id`), so a scheduled post sits where it was
 * published. Over `Image` aliased `i` joined to `Post` aliased `p`, with `publishedAt` never null.
 */
export function ownTabOrderBy(sort: string) {
  const direction = sort === ImageSort.Oldest ? 'ASC' : 'DESC';
  return `p."publishedAt" ${direction}, p.id ${direction}, i."id" ${direction}`;
}

/**
 * The rows at or past the cursor image in `ownTabOrderBy`. The cursor stays an image id and its
 * post's publish time is read back from the row, so no timestamp is serialised into the cursor. The
 * separate `publishedAt` bound is what the post index seeks on.
 */
export function ownTabCursorSql(cursor: string | number | bigint | Date, sort: string) {
  const imageId = cursor instanceof Date ? NaN : Number(cursor);
  if (!Number.isInteger(imageId) || imageId < CURSOR_MIN || imageId > INT4_MAX)
    throw throwBadRequestError('Invalid cursor');
  const operator = Prisma.raw(sort === ImageSort.Oldest ? '>=' : '<=');
  return Prisma.sql`(p."publishedAt", p.id, i."id") ${operator} (
      SELECT cp."publishedAt", cp.id, ci.id FROM "Image" ci JOIN "Post" cp ON cp.id = ci."postId"
      WHERE ci.id = ${imageId}
    ) AND p."publishedAt" ${operator} (
      SELECT cp."publishedAt" FROM "Image" ci JOIN "Post" cp ON cp.id = ci."postId"
      WHERE ci.id = ${imageId}
    )`;
}

/** `resolveJumpTo`'s month as a bound on when the owner's posts went live, to match `ownTabOrderBy`. */
export function ownTabJumpSql(jump: {
  direction: 'before' | 'after';
  startMs: number;
  endMs: number;
}) {
  return jump.direction === 'before'
    ? Prisma.sql`p."publishedAt" < ${new Date(jump.endMs)}`
    : Prisma.sql`p."publishedAt" >= ${new Date(jump.startMs)}`;
}
