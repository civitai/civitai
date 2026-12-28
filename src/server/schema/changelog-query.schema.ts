import * as z from 'zod';
import { infiniteQuerySchema } from '~/server/schema/base.schema';
import { ChangelogType, DomainColor } from '~/shared/utils/prisma/enums';

// Apart from changelog.schema because FiltersProvider (in _app) imports it, and
// changelog.schema pulls sanitize-html into every page's client bundle.
export const domainColorEnum = z.enum(DomainColor);

export type GetChangelogsInput = z.infer<typeof getChangelogsInput>;
export const getChangelogsInput = infiniteQuerySchema.extend({
  limit: z.number().min(1).max(500).optional().default(30),
  sortDir: z.enum(['asc', 'desc']).optional().default('desc'),
  search: z.string().optional(),
  dateBefore: z.date().optional(),
  dateAfter: z.date().optional(),
  types: z.enum(ChangelogType).array().optional(),
  tags: z.string().array().optional(),
  domain: domainColorEnum.optional(),
});
