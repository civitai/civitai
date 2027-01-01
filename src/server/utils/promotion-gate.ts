import type { Context } from '~/server/createContext';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import type { PromotionSurface } from '~/shared/utils/promotion';
import { enabledPromotionSurfaces, promotionSurfaceEnabled } from '~/shared/utils/promotion';

/**
 * Gates every promotion procedure and the promotion surfaces of the shared
 * placement endpoints, by surface where the caller knows it and by either flag
 * where it does not. With the flags off a pending promotion cannot be answered,
 * so it expires and the buyer is refunded by the placement expiry sweep.
 */
export function assertPromotionsEnabled(
  ctx: Pick<Context, 'features'>,
  surface?: PromotionSurface
) {
  const enabled = surface
    ? promotionSurfaceEnabled(ctx.features, surface)
    : enabledPromotionSurfaces(ctx.features).length > 0;
  if (!enabled) throw throwAuthorizationError('promotion: this is not available yet');
}
