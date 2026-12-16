import { Prisma } from '@prisma/client';
import { ImageSort } from '~/server/common/enums';
import { getRowCursor } from '~/server/utils/pagination-helpers';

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
 * Keyset over `ownTabOrderBy`. The cursor is `publishedAt|postId|imageId` of the next page's first
 * row, its place rather than its id, so the next page still resolves after that image is deleted or
 * its post unpublished.
 */
export function ownTabCursor(cursor: string | number | bigint | Date | undefined, sort: string) {
  return getRowCursor(ownTabOrderBy(sort), cursor);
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
