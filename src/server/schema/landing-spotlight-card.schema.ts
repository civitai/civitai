import * as z from 'zod';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { validateExternalUrl } from '~/server/schema/blocks/external-app.schema';
import { imageReferenceInputSchema } from '~/server/schema/image.schema';

export const SPOTLIGHT_TITLE_MAX = 80;
export const SPOTLIGHT_HOOK_MAX = 160;
/** The most cards the hero shows. */
export const SPOTLIGHT_LIMIT = 7;

export const spotlightSurfaceSchema = z
  .enum(['Models', 'Music'])
  .describe('Which landing page: `Models` (/models) or `Music` (/music).');

export const SPOTLIGHT_CARD_MAX_BUTTONS = 2;
export const SPOTLIGHT_CARD_MAX_BADGES = 3;
export const SPOTLIGHT_CARD_LABEL_MAX = 24;
const LINK_MAX = 2048;

/** Mantine's theme colour names: what a card, badge or button `color` may be. */
export const SPOTLIGHT_COLORS = [
  'dark',
  'gray',
  'red',
  'pink',
  'grape',
  'violet',
  'indigo',
  'blue',
  'cyan',
  'teal',
  'green',
  'lime',
  'yellow',
  'orange',
] as const;
export type SpotlightColor = (typeof SPOTLIGHT_COLORS)[number];
/** A card's panel colour when none is set. */
export const SPOTLIGHT_DEFAULT_COLOR = 'indigo' satisfies SpotlightColor;

// `/` then anything but a second `/` or `\` (both make browsers leave the site), and no whitespace
// or control characters, which browsers strip before reading the path.
// eslint-disable-next-line no-control-regex
const SITE_PATH = /^\/(?![/\\])[^\s\u0000-\u001f\u007f]*$/;

/**
 * A card or button link: a path on this site, or an https URL with a host and no credentials. Stricter
 * than announcement links because the hero is shown to every visitor.
 */
export const spotlightLinkSchema = z
  .string()
  .trim()
  .min(1)
  .max(LINK_MAX)
  .transform((value, ctx) => {
    if (SITE_PATH.test(value)) return value;
    const external = validateExternalUrl(value);
    if (external.ok) return external.url;
    ctx.addIssue({
      code: 'custom',
      message: 'Enter a site path beginning with a single / or a full https:// link',
    });
    return z.NEVER;
  })
  .describe(
    'A path on this site (`/models/123`, resolved on whichever domain the viewer is on) or an `https://` URL; external links open behind the leaving-the-site warning.'
  );

/** Mantine button variants a card button may use. */
export const SPOTLIGHT_BUTTON_VARIANTS = ['filled', 'light', 'outline', 'white'] as const;
export type SpotlightButtonVariant = (typeof SPOTLIGHT_BUTTON_VARIANTS)[number];

const label = z.string().trim().min(1).max(SPOTLIGHT_CARD_LABEL_MAX);

export const spotlightCardButtonSchema = z
  .object({
    label: label.describe('Button text.'),
    href: spotlightLinkSchema,
    variant: z
      .enum(SPOTLIGHT_BUTTON_VARIANTS)
      .optional()
      .describe('Button style; omitted, the first button is `filled` and the second `light`.'),
    color: z.enum(SPOTLIGHT_COLORS).optional().describe('A theme colour name; omitted, `blue`.'),
  })
  .strict();
export type SpotlightCardButton = z.infer<typeof spotlightCardButtonSchema>;

export const spotlightCardBadgeSchema = z
  .object({
    label: label.describe('Badge text, e.g. `New launch`.'),
    color: z.enum(SPOTLIGHT_COLORS).describe('A theme colour name.'),
  })
  .strict();
export type SpotlightCardBadge = z.infer<typeof spotlightCardBadgeSchema>;

const contentShape = {
  title: z.string().trim().min(1).max(SPOTLIGHT_TITLE_MAX).describe('Plain text, shown large.'),
  hook: z
    .string()
    .trim()
    .max(SPOTLIGHT_HOOK_MAX)
    .nullish()
    .describe('One line under the title, plain text.'),
  cover: imageReferenceInputSchema.describe(
    'The cover, an image or a video: `{ url, type }` with the key `/api/v1/image-upload` returned, or `{ id, url }` for an existing image uploaded by a moderator or the official account.'
  ),
  href: spotlightLinkSchema
    .nullish()
    .describe('Where the whole card links; omit for a card whose buttons are its only links.'),
  buttons: z
    .array(spotlightCardButtonSchema)
    .max(SPOTLIGHT_CARD_MAX_BUTTONS)
    .describe('Up to 2 buttons shown in the hero; the first is primary.'),
  badges: z
    .array(spotlightCardBadgeSchema)
    .max(SPOTLIGHT_CARD_MAX_BADGES)
    .describe('Up to 3 badges over the cover.'),
  color: z
    .enum(SPOTLIGHT_COLORS)
    .describe("The hero panel's colour, a theme colour name; omitted on create, `indigo`."),
  songId: z.coerce
    .number()
    .int()
    .positive()
    .nullish()
    .describe(
      'Music cards only: the song to play, its image id (the number in `/images/<id>`); the hero shows a play button for it. Null clears it.'
    ),
};

/** The fields a write may set. `enabled` and `position` are not among them: see enable and reorder. */
export const createSpotlightCardSchema = z
  .object({
    surface: spotlightSurfaceSchema,
    ...contentShape,
    buttons: contentShape.buttons.default([]),
    badges: contentShape.badges.default([]),
    color: contentShape.color.default(SPOTLIGHT_DEFAULT_COLOR),
  })
  .strict();
export type CreateSpotlightCardInput = z.infer<typeof createSpotlightCardSchema>;

const id = z.coerce.number().int().positive();

/** Only the fields sent change; a card keeps its surface. */
export const updateSpotlightCardSchema = z
  .object({
    id: id.describe('The card.'),
    title: contentShape.title.optional(),
    hook: contentShape.hook,
    cover: contentShape.cover.optional(),
    href: contentShape.href,
    buttons: contentShape.buttons.optional(),
    badges: contentShape.badges.optional(),
    color: contentShape.color.optional(),
    songId: contentShape.songId,
  })
  .strict();
export type UpdateSpotlightCardInput = z.infer<typeof updateSpotlightCardSchema>;

export const spotlightCardIdSchema = z.object({ id: id.describe('The card.') });

export const enableSpotlightCardSchema = spotlightCardIdSchema.extend({
  updatedAt: z.coerce
    .date()
    .describe("The card's updatedAt as the person reviewed it; a card changed since is refused."),
});

export const listSpotlightCardsSchema = z.object({ surface: spotlightSurfaceSchema });

export const reorderSpotlightCardsSchema = z.object({
  surface: spotlightSurfaceSchema,
  orderedIds: z
    .array(id)
    .min(1)
    .max(100)
    .describe(
      'Card ids, in the order they should appear; omitted cards keep their place after them.'
    ),
});

export type SpotlightCardCover = {
  id: number;
  url: string;
  type: MediaType;
  width: number | null;
  height: number | null;
  hash: string | null;
  metadata: MixedObject | null;
};

/** One hero card as `landingSpotlight.getCards` returns it. */
export type SpotlightCardItem = {
  id: number;
  title: string;
  hook: string | null;
  href: string | null;
  buttons: SpotlightCardButton[];
  badges: SpotlightCardBadge[];
  color: SpotlightColor;
  cover: SpotlightCardCover;
  /** The song the play button plays (Music cards), or null. */
  songId: number | null;
};
