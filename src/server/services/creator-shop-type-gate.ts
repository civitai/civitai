import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { CosmeticType } from '~/shared/utils/prisma/enums';

/**
 * Creating stickers and sidebar backgrounds is flag-gated; rendering and owning them are not, so
 * this guards the write paths only. Sidebar backgrounds only show on the redesigned profile.
 */
export const assertCosmeticTypeEnabled = (
  features: Pick<FeatureAccess, 'stickers' | 'profileRedesign'>,
  type?: CosmeticType
) => {
  if (type === CosmeticType.Sticker && !features.stickers)
    throw throwAuthorizationError('Stickers are not available yet');
  if (type === CosmeticType.SidebarBackground && !features.profileRedesign)
    throw throwAuthorizationError('Sidebar backgrounds are not available yet');
};
