import type { Context, ProtectedContext } from '~/server/createContext';
import { eventViewerOf } from '~/server/events/event-viewer';
import { getUserSettings } from '~/server/services/user.service';
import { getRegion } from '~/server/utils/region-blocking';

/** A signed-in viewer of mystery boxes: who they are, the `mysteryBox` flag and their country. */
export const mysteryBoxViewer = (ctx: ProtectedContext) => ({
  userId: ctx.user.id,
  isModerator: eventViewerOf(ctx).isModerator,
  mysteryBoxEnabled: ctx.features.mysteryBox,
  countryCode: ctx.req ? getRegion(ctx.req).countryCode : null,
});

/** A viewer of the public box reads, signed in or not. */
export const publicMysteryBoxViewer = (ctx: Context) => ({
  viewer: ctx.user ? eventViewerOf(ctx) : undefined,
  mysteryBoxEnabled: ctx.features.mysteryBox,
  countryCode: ctx.req ? getRegion(ctx.req).countryCode : null,
});

/**
 * The `mysteryBox` flag for box listings: also off for a viewer who turned boxes off
 * (`hideMysteryBoxes`). Held boxes, opening and history ignore the setting; purchases get it as a
 * separate `mysteryBoxesHidden`.
 */
export async function mysteryBoxesShownTo(ctx: Context) {
  if (!ctx.features.mysteryBox) return false;
  if (!ctx.user) return true;
  return (await getUserSettings(ctx.user.id)).hideMysteryBoxes !== true;
}
