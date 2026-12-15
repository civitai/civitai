import { CommercialUse, ModelUsageControl } from '~/shared/utils/prisma/enums';

/** The permission's label on the model form (`ModelUpsertForm`). */
const ON_SITE_PERMISSION = 'Use on Civitai generation service';

/**
 * Whether the model's permissions let its versions be generated on Civitai. Without
 * RentCivit no version is generatable, whatever its Usage Control says. Unknown
 * permissions (a form opened without the model) count as allowing it.
 */
export function allowsOnSiteGeneration(allowCommercialUse?: CommercialUse[] | null) {
  return allowCommercialUse == null || allowCommercialUse.includes(CommercialUse.RentCivit);
}

/** The Usage Control select's copy, following the model's on-site generation permission. */
export function usageControlCopy(onSite: boolean, selected?: ModelUsageControl | null) {
  const off = `On-site generation is off: "${ON_SITE_PERMISSION}" is unchecked in this model's permissions.`;
  return {
    labels: {
      [ModelUsageControl.Download]: onSite ? 'Download & On-Site Generation' : 'Download Only',
      [ModelUsageControl.Generation]: 'On-Site Generation Only',
      [ModelUsageControl.InternalGeneration]: 'Internal API Generation Only',
      [ModelUsageControl.ExternalGeneration]: 'External API Generation (no files)',
    } as Record<ModelUsageControl, string>,
    generationDisabled: !onSite,
    /** Shown, not silently changed: a saved Generation version with the permission off. */
    error: !onSite && selected === ModelUsageControl.Generation ? off : undefined,
    offNotice: onSite ? undefined : off,
    downloadSummary: onSite
      ? 'People will be able to download & generate with this model version.'
      : 'People will be able to download this model version. It will not be available for on-site generation.',
  };
}
