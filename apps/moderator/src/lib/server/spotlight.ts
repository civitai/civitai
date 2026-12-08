import { z } from 'zod';
import {
  SPOTLIGHT_HOOK_MAX,
  SPOTLIGHT_SURFACES,
  SPOTLIGHT_TITLE_MAX,
  type SpotlightSurface,
} from '$lib/spotlight';
import { int4Id } from './query';

/** One row of `landingSpotlight.list`. `updatedAt` stays the string the main app sent, so `enable`
 *  gets back exactly the version the moderator saw. */
const spotlightRowSchema = z.object({
  id: z.number(),
  position: z.number(),
  enabled: z.boolean(),
  title: z.string(),
  hook: z.string().nullable(),
  isLaunch: z.boolean(),
  entityType: z.string(),
  entityId: z.number(),
  modelVersionId: z.number().nullable(),
  articleId: z.number().nullable(),
  coverImageId: z.number().nullable(),
  updatedAt: z.string(),
  skipReason: z.string().nullable(),
});
export type SpotlightRow = z.infer<typeof spotlightRowSchema>;

export const spotlightListSchema = z
  .object({ items: z.array(spotlightRowSchema) })
  .transform(({ items }) => [...items].sort((a, b) => a.position - b.position || a.id - b.id));

export const spotlightSurfaceSchema = z.enum(SPOTLIGHT_SURFACES);

const isId = (value: number) => int4Id.safeParse(value).success;

const requiredId = (label: string) =>
  z
    .string({ error: `${label} is required.` })
    .trim()
    .min(1, { error: `${label} is required.` })
    .transform(Number)
    .refine(isId, { error: `${label} must be a positive whole number.` });

/** Blank sends null, which clears the field on an edit. */
const optionalId = (label: string) =>
  z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? Number(value) : null))
    .refine((value) => value === null || isId(value), {
      error: `${label} must be a positive whole number.`,
    });

const titleField = z
  .string({ error: 'Title is required.' })
  .trim()
  .min(1, { error: 'Title is required.' })
  .max(SPOTLIGHT_TITLE_MAX, { error: `Title is at most ${SPOTLIGHT_TITLE_MAX} characters.` });

const hookField = z
  .string()
  .trim()
  .max(SPOTLIGHT_HOOK_MAX, { error: `Hook is at most ${SPOTLIGHT_HOOK_MAX} characters.` })
  .optional()
  .transform((value) => value || null);

const checkbox = z.preprocess((value) => value === 'true' || value === 'on', z.boolean());

/** Each surface's own fields: a Music row is refused the model-only ones, so it is never sent them. */
const FIELDS = {
  Models: z.object({
    title: titleField,
    hook: hookField,
    entityId: requiredId('Model id'),
    modelVersionId: optionalId('Version id'),
    coverImageId: requiredId('Cover image id'),
    articleId: optionalId('Article id'),
    isLaunch: checkbox,
  }),
  Music: z.object({
    title: titleField,
    hook: hookField,
    entityId: requiredId('Song image id'),
  }),
} satisfies Record<SpotlightSurface, z.ZodObject>;

const ENTITY_TYPE = { Models: 'Model', Music: 'Image' } satisfies Record<SpotlightSurface, string>;

const firstIssue = (error: z.ZodError) => error.issues[0]?.message ?? 'Invalid input.';

/** The `create` body for a form on `surface`; a string is the first thing wrong with the form. */
export function spotlightCreateBody(
  surface: SpotlightSurface,
  form: FormData
): Record<string, unknown> | string {
  const parsed = FIELDS[surface].safeParse(Object.fromEntries(form));
  if (!parsed.success) return firstIssue(parsed.error);
  return { surface, entityType: ENTITY_TYPE[surface], ...parsed.data };
}

/** The `update` body for row `id` on `surface`. */
export function spotlightUpdateBody(
  id: number,
  surface: SpotlightSurface,
  form: FormData
): Record<string, unknown> | string {
  const parsed = FIELDS[surface].safeParse(Object.fromEntries(form));
  if (!parsed.success) return firstIssue(parsed.error);
  return { id, ...parsed.data };
}

export const SPOTLIGHT_CONFLICT =
  'This row changed since you loaded it; reload and review it again.';
