import * as z from 'zod';
import { ChangelogType, DomainColor } from '~/shared/utils/prisma/enums';
import { getSanitizedStringSchema } from '~/server/schema/utils.schema';
import { domainColorEnum } from '~/server/schema/changelog-query.schema';

export type CreateChangelogInput = z.infer<typeof createChangelogInput>;
export const createChangelogInput = z.object({
  title: z.string().min(1),
  titleColor: z.string().optional(),
  content: getSanitizedStringSchema().refine((data) => data.length > 0, 'Cannot be empty'),
  link: z.url().optional().or(z.literal('')),
  //   link: z.string().optional().refine(value => !value || /^(https?:\/\/)?([\da-z.-]+)\.([a-z.]{2,6})(\/[\w.-]*)*\/?$/.test(value), {
  //     message: "Please provide a valid URL",
  // }),
  cta: z.url().optional().or(z.literal('')),
  effectiveAt: z.date(),
  type: z.enum(ChangelogType),
  tags: z.string().array().optional(),
  disabled: z.boolean().optional().default(false),
  sticky: z.boolean().optional().default(false),
  domain: z.array(domainColorEnum).nonempty().default([DomainColor.all]),
});

export type UpdateChangelogInput = z.infer<typeof updateChangelogInput>;
export const updateChangelogInput = createChangelogInput.partial().extend({
  id: z.number(),
  disabled: z.boolean().optional(),
  sticky: z.boolean().optional(),
});

export type DeleteChangelogInput = z.infer<typeof deleteChangelogInput>;
export const deleteChangelogInput = z.object({
  id: z.number(),
});
