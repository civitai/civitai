import { Prisma } from '@prisma/client';
import { moderationTagNamesByLabel } from '~/libs/moderation';

/**
 * The `Tag t` name filter for a tag search. With `includeModerationAliases`, a query that starts a
 * moderation tag's display label also matches that tag by its canonical name, which differs from
 * the label ("graphic male nudity" shows as "explicit male nudity").
 */
export function tagNameQuerySql(
  query: string,
  { includeModerationAliases = false }: { includeModerationAliases?: boolean } = {}
) {
  const byName = Prisma.sql`t."name" LIKE ${query + '%'}`;
  const aliasNames = includeModerationAliases ? moderationTagNamesByLabel(query) : [];
  if (!aliasNames.length) return byName;
  return Prisma.sql`(${byName} OR (t."type" = 'Moderation' AND t."name" = ANY(${aliasNames}::text[])))`;
}
