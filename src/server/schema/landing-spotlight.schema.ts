import * as z from 'zod';
import type { MediaType, ModelType } from '~/shared/utils/prisma/enums';
import { EntityType } from '~/shared/utils/prisma/enums';

export const SPOTLIGHT_TITLE_MAX = 80;
export const SPOTLIGHT_HOOK_MAX = 160;
/** One big tile plus a 3x2 grid. */
export const SPOTLIGHT_LIMIT = 7;

// Models only until Music has a hero; the enum already carries Music.
export const spotlightSurfaceSchema = z
  .literal('Models')
  .default('Models')
  .describe('Which landing page. Only `Models` for now.');

const id = z.coerce.number().int().positive();

/** The fields a write may set. `enabled` and `position` are not among them: see enable and reorder. */
const spotlightContentShape = {
  title: z.string().trim().min(1).max(SPOTLIGHT_TITLE_MAX).describe('Plain text, shown large.'),
  hook: z
    .string()
    .trim()
    .max(SPOTLIGHT_HOOK_MAX)
    .nullish()
    .describe('One line under the title, plain text.'),
  entityType: z
    .literal(EntityType.Model)
    .describe(
      'What the row features. Only `Model` for now; other entity types come with their landing pages.'
    ),
  entityId: id.describe(
    'The featured entity: a published model owned by the Civitai official account.'
  ),
  modelVersionId: id.nullish().describe('A published version of that model.'),
  coverImageId: id.describe(
    "The official account's published PG image on this model, or one featured in its civitai.com showcase."
  ),
  articleId: id.nullish().describe('A published article, linked as "Read the launch".'),
  isLaunch: z.boolean().optional().describe('Shows the "New launch" pill.'),
};

export const createSpotlightSchema = z
  .object({ surface: spotlightSurfaceSchema, ...spotlightContentShape })
  .strict();
export type CreateSpotlightInput = z.infer<typeof createSpotlightSchema>;

export const updateSpotlightSchema = z
  .object({
    id: id.describe('The spotlight row.'),
    ...Object.fromEntries(
      Object.entries(spotlightContentShape).map(([key, schema]) => [key, schema.optional()])
    ),
  })
  .strict() as z.ZodType<
  { id: number } & Partial<z.infer<z.ZodObject<typeof spotlightContentShape>>>
>;
export type UpdateSpotlightInput = z.infer<typeof updateSpotlightSchema>;

export const spotlightIdSchema = z.object({ id: id.describe('The spotlight row.') });

export const enableSpotlightSchema = spotlightIdSchema.extend({
  updatedAt: z.coerce
    .date()
    .describe("The row's updatedAt as the person reviewed it; a row changed since is refused."),
});

export const listSpotlightSchema = z.object({ surface: spotlightSurfaceSchema });

export const reorderSpotlightSchema = z.object({
  surface: spotlightSurfaceSchema,
  orderedIds: z
    .array(id)
    .min(1)
    .max(100)
    .describe(
      'Spotlight ids, in the order they should appear; omitted rows keep their place after them.'
    ),
});

/** One hero tile as `model.getLanding` returns it. */
export type LandingSpotlightItem = {
  id: number;
  title: string;
  hook: string | null;
  isLaunch: boolean;
  model: { id: number; name: string; type: ModelType };
  /** The row's version, else the model's first published version in its version order: what "Open in generator" opens. */
  modelVersionId: number | null;
  article: { id: number; title: string } | null;
  cover: {
    id: number;
    url: string;
    type: MediaType;
    nsfwLevel: number;
    width: number | null;
    height: number | null;
    hash: string | null;
  };
};
