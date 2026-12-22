import { Prisma } from '@prisma/client';
import { SYSTEM_NSFW_LOCK_META_KEY } from '@civitai/shared/rating-review';

/**
 * `expr` when it is a JSON object, otherwise `{}`. Use it as the left side of a `||` merge.
 *
 * 🔴 `COALESCE(meta, '{}')` is NOT this. It replaces only SQL NULL, so a stored JSON `null` or an
 * array passes straight through, and `jsonb || jsonb` then CONCATENATES instead of merging:
 * `'null' || '{"a":1}'` is `[null, {"a": 1}]`, every key in it unreadable by `->`, and `jsonb_set`
 * raises on it. Four such `Model.meta` rows made prepare-leaderboard throw on 2026-10-18, and no
 * board was built for the next day. Treating a non-object as `{}` makes the next write repair the row.
 */
export function asJsonbObject(expr: string) {
  return `(CASE WHEN jsonb_typeof(${expr}) = 'object' THEN ${expr} ELSE '{}'::jsonb END)`;
}

/** {@link asJsonbObject} for a `Prisma.sql` template, where an interpolated string is bound as a value. */
export function asJsonbObjectSql(expr: string): Prisma.Sql {
  return Prisma.raw(asJsonbObject(expr));
}

/**
 * `expr` without the `systemNsfwLock` marker, for a write that changes a model's nsfw lock on a
 * moderator's behalf. A non-object `expr` is returned as is: `-` raises on a JSON scalar.
 */
export function withoutSystemNsfwLockSql(expr: string): Prisma.Sql {
  return Prisma.sql`(CASE WHEN jsonb_typeof(${Prisma.raw(expr)}) = 'object' THEN ${Prisma.raw(
    expr
  )} - ${SYSTEM_NSFW_LOCK_META_KEY}::text ELSE ${Prisma.raw(expr)} END)`;
}

/**
 * `value` with every U+0000 removed from its strings and keys. Postgres refuses U+0000 in both
 * text and jsonb (22P05), so one NUL anywhere in a value fails the whole write.
 */
export function stripNul<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/\u0000/g, '') as T;
  if (Array.isArray(value)) return value.map(stripNul) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k.replace(/\u0000/g, ''), stripNul(v)])
    ) as T;
  }
  return value;
}
