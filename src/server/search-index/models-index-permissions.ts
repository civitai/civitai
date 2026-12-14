import {
  allowsDifferentLicenseOnMerges,
  getEffectiveCommercialUse,
  getEffectiveDifferentLicense,
} from '~/server/common/constants';
import type { CommercialUse } from '~/shared/utils/prisma/enums';

// The permissions the model page shows for the card version, so the license filter matches what a
// visitor reads there rather than what the creator stored. Same rule as the feed's commercial-use
// filter in model.service.ts getModelsRaw.
export function indexedPermissions(
  stored: {
    allowNoCredit: boolean;
    allowCommercialUse: CommercialUse[];
    allowDerivatives: boolean;
    allowDifferentLicense: boolean;
  },
  baseModel: string | null | undefined
) {
  return {
    allowNoCredit: stored.allowNoCredit,
    allowCommercialUse: getEffectiveCommercialUse(stored.allowCommercialUse, baseModel),
    allowDerivatives: stored.allowDerivatives,
    allowDifferentLicense: getEffectiveDifferentLicense(
      allowsDifferentLicenseOnMerges(stored),
      baseModel
    ),
  };
}
