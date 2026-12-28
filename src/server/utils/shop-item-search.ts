import type { Prisma } from '@prisma/client';
import { normalizeEventTag } from '~/shared/constants/event-tag.constants';

/**
 * What a moderator's free-text search over shop items matches: title, description, cosmetic name,
 * a whole tag, or the cosmetic's creator. Shared by the shop item list and the review queue; each
 * adds its own id handling.
 */
export const shopItemTextSearchArms = (term: string): Prisma.CosmeticShopItemWhereInput[] => {
  const contains = { contains: term, mode: 'insensitive' as const };
  return [
    { title: contains },
    { description: contains },
    { cosmetic: { name: contains } },
    { eventTags: { has: normalizeEventTag(term) } },
    { cosmetic: { creator: { username: contains } } },
  ];
};
