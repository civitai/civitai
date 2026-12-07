import { CosmeticType, CosmeticEntity } from '~/shared/utils/prisma/enums';
import * as z from 'zod';
import { HEX_COLOR } from '~/components/CreatorCard/card-glow';
import { paginationSchema } from '~/server/schema/base.schema';
import { STICKER_TOPUP_MAX_QUANTITY } from '~/shared/utils/sticker-token';
import { stickerPlacementRatings } from '~/shared/constants/cosmetic-flags.constants';
import { HAT_FIT_LIMITS } from '~/shared/constants/event-decoration.constants';
import { cosmeticOffsetsSchema } from '~/server/schema/creator-shop.schema';

export type SetStickerPlacementRatingInput = z.infer<typeof setStickerPlacementRatingSchema>;
export const setStickerPlacementRatingSchema = z.object({
  id: z.number().int().positive(),
  rating: z.enum(stickerPlacementRatings),
});

export type SetCosmeticDefaultInput = z.infer<typeof setCosmeticDefaultSchema>;
export const setCosmeticDefaultSchema = z.object({
  id: z.number().int().positive(),
  isDefault: z.boolean(),
});

export type GetPaginatedCosmeticsInput = z.infer<typeof getPaginatedCosmeticsSchema>;
export const getPaginatedCosmeticsSchema = paginationSchema.merge(
  z.object({
    limit: z.coerce.number().min(1).max(200).default(60),
    name: z.string().optional(),
    types: z.array(z.enum(CosmeticType)).optional(),
  })
);

/**
 * The cap on one sticker lookup. Exported so a caller can slice to it rather
 * than discover it as a zod failure — which is silent on a query, and takes the
 * whole answer with it.
 */
export const STICKER_OFFER_LIMIT = 100;

export type GetStickerCosmeticsInput = z.infer<typeof getStickerCosmeticsSchema>;
export const getStickerCosmeticsSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(STICKER_OFFER_LIMIT),
});

// Buying more uses of a sticker already owned. Keyed on the cosmetic rather than
// a shop item: the per-use price belongs to the sticker, not to any one offer.
export type PurchaseStickerUsesInput = z.infer<typeof purchaseStickerUsesSchema>;
export const purchaseStickerUsesSchema = z.object({
  cosmeticId: z.number().int().positive(),
  quantity: z.number().int().positive().max(STICKER_TOPUP_MAX_QUANTITY),
  // The per-use price the buyer was shown. The server refuses if it has since
  // changed rather than charging a number they never agreed to.
  expectedPricePerUse: z.number().int().positive().optional(),
  // Same option the shop purchase takes; rejected server-side when the listing
  // doesn't accept Blue Buzz.
  payWith: z.enum(['default', 'blue-first']).optional(),
});

export type EquipCosmeticInput = z.infer<typeof equipCosmeticSchema>;
export const equipCosmeticSchema = z.object({
  cosmeticId: z.number(),
  equippedToId: z.number(),
  claimKey: z.string().min(1),
  equippedToType: z.enum(CosmeticEntity),
});

// Feeds do not carry an event decoration's claimKey, so its owner removes it by where it is worn.
export type UnequipCosmeticInput = z.infer<typeof unequipCosmeticSchema>;
export const unequipCosmeticSchema = equipCosmeticSchema.extend({
  claimKey: z.string().min(1).optional(),
});

export type CosmeticInputSchema = z.infer<typeof cosmeticInputSchema>;
export const cosmeticInputSchema = z.object({
  id: z.number(),
  claimKey: z.string(),
  // data: z.object({}).passthrough().nullable(),
});

const inRange = ([lo, hi]: readonly [number, number]) => z.number().min(lo).max(hi);

/**
 * A moderator's change to one event hat's placement. Only these fields can be set, so the art's
 * measured shape (canvas, bounds, outline) is never touched; `null` puts a field back to the
 * default look. `brim` is the one measured field a moderator may correct: the measurement takes the
 * widest row, which on a hat with hair or glasses below it is not where the hat sits. It is never
 * cleared, and the service holds it inside the art's canvas.
 */
export type UpdateEventHatFitInput = z.infer<typeof updateEventHatFitSchema>;
export const updateEventHatFitSchema = z.object({
  id: z.number().int().positive(),
  fit: z
    .object({
      size: inRange(HAT_FIT_LIMITS.size).nullable(),
      tilt: inRange(HAT_FIT_LIMITS.tilt).nullable(),
      depth: inRange(HAT_FIT_LIMITS.depth).nullable(),
      grow: inRange(HAT_FIT_LIMITS.grow).nullable(),
      offset: z.tuple([inRange(HAT_FIT_LIMITS.offset), inRange(HAT_FIT_LIMITS.offset)]).nullable(),
      brim: z
        .tuple([z.number().min(0), z.number().min(0), z.number().min(0)])
        .refine(([left, right]) => right > left, { message: 'The brim needs width' }),
    })
    .partial()
    .strict()
    // An empty edit would still refresh every card wearing the hat, for nothing.
    .refine((fit) => Object.values(fit).some((value) => value !== undefined), {
      message: 'Change at least one setting',
    }),
});

/** Mirrors the reaction lookup's cap, which the home blocks already chunk to. */
export const VIEWER_EVENT_DECORATION_LIMIT = 100;

export type GetViewerEventDecorationsInput = z.infer<typeof getViewerEventDecorationsSchema>;
export const getViewerEventDecorationsSchema = z.object({
  entityType: z.enum([CosmeticEntity.Image, CosmeticEntity.Model, CosmeticEntity.Article]),
  ids: z.array(z.number().int().positive()).min(1).max(VIEWER_EVENT_DECORATION_LIMIT),
});

/**
 * The search grids' edge-cached lookup. Ids strictly ascending: the edge keys on the URL, so one
 * page of hits has one spelling, and a reordered or padded list is refused rather than cached as
 * another key.
 */
export type GetSearchEventDecorationsInput = z.infer<typeof getSearchEventDecorationsSchema>;
export const getSearchEventDecorationsSchema = getViewerEventDecorationsSchema.extend({
  ids: getViewerEventDecorationsSchema.shape.ids.refine(
    (ids) => ids.every((id, i) => i === 0 || id > ids[i - 1]),
    'ids must be unique and ascending'
  ),
});

const imageKeySchema = z.string().trim().min(1).max(200);
const hexColorSchema = z.string().trim().regex(HEX_COLOR, 'A hex colour, such as #22b8cf');

// A CSS frame's gradient is set as a custom property that a stylesheet paints as the background, so
// it may name gradients, colours, angles, positions and sizes, and nothing that fetches (`url()`,
// `image-set()`) or escapes the value (`;`, quotes, comments).
const CSS_FRAME_WORDS = new Set([
  'linear-gradient',
  'radial-gradient',
  'repeating-linear-gradient',
  'repeating-radial-gradient',
  'rgb',
  'rgba',
  'circle',
  'ellipse',
  'at',
  'to',
  'top',
  'bottom',
  'left',
  'right',
  'center',
  'closest-side',
  'closest-corner',
  'farthest-side',
  'farthest-corner',
]);

export function isCssFrameGradient(value: string) {
  if (!/^[a-z0-9#(),.%\s-]+$/i.test(value) || !value.includes('gradient(')) return false;
  let depth = 0;
  for (const char of value) {
    if (char === '(') depth++;
    else if (char === ')' && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  const words = value
    .replace(/#[0-9a-f]{3,8}\b/gi, ' ')
    .replace(/-?\d*\.?\d+(?:deg|px|%)?/g, ' ')
    .match(/[a-z][a-z-]*/gi);
  return !!words?.every((word) => CSS_FRAME_WORDS.has(word.toLowerCase()));
}

const TEXTURE_URL = /^url\('https:\/\/image\.civitai\.com\/[\w/=.%-]+'\)$/;
/** The colours and brightness steps `CosmeticLights` has classes for. */
const FRAME_LIGHT_COLORS = ['red', 'green', 'blue', 'yellow'] as const;
const FRAME_LIGHT_BRIGHTNESS = [0.25, 0.5, 0.75, 1] as const;

/**
 * The `data` keys a moderator may change from the cosmetic editor, per type, with each value's shape.
 * Every other stored key is kept as it is. A sticker's data belongs to the Creator Shop flow, so it has
 * none. An event hat is a ContentDecoration, but the save refuses its data: its fit has its own editor.
 */
export const editableCosmeticData = {
  [CosmeticType.Badge]: z.object({ url: imageKeySchema, animated: z.boolean() }),
  [CosmeticType.NamePlate]: z.object({
    variant: z.enum(['text', 'gradient']),
    gradient: z.strictObject({
      from: hexColorSchema,
      to: hexColorSchema,
      deg: z.number().min(0).max(360).optional(),
    }),
  }),
  [CosmeticType.ProfileDecoration]: z.object({
    url: imageKeySchema,
    animated: z.boolean(),
    offsets: cosmeticOffsetsSchema,
  }),
  [CosmeticType.ProfileBackground]: z.object({ url: imageKeySchema, animated: z.boolean() }),
  [CosmeticType.SidebarBackground]: z.object({ url: imageKeySchema, animated: z.boolean() }),
  [CosmeticType.ContentDecoration]: z.object({
    cssFrame: z
      .string()
      .trim()
      .max(2000)
      .refine(isCssFrameGradient, 'Only CSS gradients of colours, angles, positions and sizes'),
    texture: z.strictObject({
      url: z.string().regex(TEXTURE_URL, "url('https://image.civitai.com/...')"),
      size: z.strictObject({
        width: z.number().int().min(1).max(64),
        height: z.number().int().min(1).max(64),
      }),
    }),
    brightness: z.union(FRAME_LIGHT_BRIGHTNESS.map((value) => z.literal(value))),
    color: z.enum(FRAME_LIGHT_COLORS),
    glow: z.boolean(),
  }),
  [CosmeticType.CardDecoration]: z.object({
    glow: z.strictObject({
      color: hexColorSchema.optional(),
      intensity: z.number().min(0).max(1).optional(),
      animated: z.boolean().optional(),
    }),
  }),
} satisfies Partial<Record<CosmeticType, z.ZodObject>>;

export const editableCosmeticDataKeys = (type: CosmeticType): string[] => {
  const schema = editableCosmeticData[type as keyof typeof editableCosmeticData];
  return schema ? Object.keys(schema.shape) : [];
};

/** A window bound arrives as an ISO string with an offset, so the instant is never read in the server's zone. */
const windowBoundSchema = z.iso.datetime({ offset: true }).nullable().optional();

export type PatchCosmeticInput = z.infer<typeof patchCosmeticSchema>;
export const patchCosmeticSchema = z
  .object({
    id: z.number().int().positive(),
    /** The type the form was built for: a row of another type is not written. */
    type: z.enum(CosmeticType),
    name: z.string().trim().min(1).max(255).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    availableStart: windowBoundSchema,
    availableEnd: windowBoundSchema,
    data: z
      .object({
        set: z.record(z.string(), z.unknown()).default({}),
        unset: z.array(z.string()).default([]),
      })
      .optional(),
  })
  .superRefine(({ type, data }, ctx) => {
    if (!data) return;
    const schema = editableCosmeticData[type as keyof typeof editableCosmeticData];
    const allowed = editableCosmeticDataKeys(type);
    for (const key of [...Object.keys(data.set), ...data.unset])
      if (!allowed.includes(key))
        ctx.addIssue({
          code: 'custom',
          path: ['data', key],
          message: `${type} has no editable "${key}"`,
        });
    for (const key of data.unset)
      if (key in data.set)
        ctx.addIssue({
          code: 'custom',
          path: ['data', key],
          message: `"${key}" is both set and unset`,
        });
    if (!schema) return;
    const parsed = schema.partial().safeParse(data.set);
    if (!parsed.success)
      for (const issue of parsed.error.issues)
        ctx.addIssue({
          code: 'custom',
          path: ['data', 'set', ...issue.path],
          message: issue.message,
        });
  });
