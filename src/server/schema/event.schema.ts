import * as z from 'zod';
import { CosmeticEntity } from '~/shared/utils/prisma/enums';

export const eventSchema = z.object({
  event: z.string(),
});
export type EventInput = z.infer<typeof eventSchema>;

// A whole, positive number of Buzz: the Buzz wrapper refuses zero and negatives only once the
// request reaches it, and lets a fraction through.
export const donateToEventSchema = eventSchema.extend({ amount: z.number().int().positive() });

export type TeamScoreHistoryInput = z.infer<typeof teamScoreHistorySchema>;
export const teamScoreHistorySchema = eventSchema.extend({
  window: z.enum(['hour', 'day', 'week', 'month', 'year']).optional(),
  start: z.date().optional(),
});

export type EventCosmeticScoresInput = z.infer<typeof eventCosmeticScoresSchema>;
export const eventCosmeticScoresSchema = eventSchema.extend({
  cosmetics: z
    .array(
      z.object({
        userId: z.number().int().positive(),
        cosmeticId: z.number().int().positive(),
        claimKey: z.string().min(1).max(100),
      })
    )
    .max(100),
});

// Live topics a client has on screen: hat topic ids (16 hex) or 'teams'. Anything else is dropped
// by the service; the bounds here only keep an oversized request out. `self` marks the signed-in
// caller's own total.
export type WatchEventPointsInput = z.infer<typeof watchEventPointsSchema>;
export const watchEventPointsSchema = eventSchema
  .extend({
    topics: z.array(z.string().max(32)).max(50),
    self: z.boolean().optional(),
  })
  .refine((input) => input.topics.length > 0 || input.self, { message: 'Nothing to watch' });

export type WornEventHatInput = z.infer<typeof wornEventHatSchema>;
export const wornEventHatSchema = eventSchema.extend({
  entityType: z.enum(CosmeticEntity),
  entityId: z.number().int().positive(),
});

export type TeamRosterInput = z.infer<typeof teamRosterSchema>;
export const teamRosterSchema = eventSchema.extend({
  team: z.string().max(32),
  sort: z.enum(['hats', 'points', 'newest']).default('hats'),
  // An offset into the sorted roster.
  cursor: z.number().int().min(0).max(100_000).optional(),
  limit: z.number().int().min(1).max(48).default(24),
});

export type PlaceableContentPageInput = z.infer<typeof placeableContentPageSchema>;
export const placeableContentPageSchema = z.object({
  // Without an event: a frame, which goes on any of the caller's images, models and articles.
  event: z.string().optional(),
  entityType: z.enum(CosmeticEntity),
  // Images: the last image id shown. Models and articles: an offset into the caller's own list.
  cursor: z.number().int().min(0).optional(),
});

export type RosterOptInInput = z.infer<typeof rosterOptInSchema>;
export const rosterOptInSchema = eventSchema.extend({ optIn: z.boolean() });

export type ShowcaseHatInput = z.infer<typeof showcaseHatSchema>;
// Either a pick (null clears it, so the avatar shows the default hat again) or the on/off switch.
// Off shows no hat; back on is the default, not the last pick.
export const showcaseHatSchema = eventSchema
  .extend({
    cosmeticId: z.number().int().positive().nullable().optional(),
    off: z.boolean().optional(),
  })
  .refine((x) => (x.cosmeticId === undefined) !== (x.off === undefined), {
    message: 'Send a cosmeticId or off, not both',
  });
