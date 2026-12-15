import type { AssistantListing } from '@civitai/app-assistant';

import type { AppAssistantToolsOptions } from '../app-assistant/provider';

/**
 * civitai's reads for a run whose app has a COMPLETE store listing: what a test about anything
 * other than the listing passes, since the runner's gate refuses submit_for_review without a
 * listing read (it fails closed). Offers nothing on the cover read, and prices nothing.
 */
export function completeListingCovers(): NonNullable<AppAssistantToolsOptions['covers']> {
  return () => ({
    listings: {
      listing: async () => null,
      assistantListing: async (app): Promise<AssistantListing> => ({
        app,
        listingId: `apl_${app}`,
        name: app,
        tagline: null,
        status: 'draft',
        iconImage: 'icon-key',
        coverImage: 'cover-key',
        problems: [],
        approvedBefore: false,
      }),
    },
    estimator: {
      estimateWorkflow: async () => {
        throw new Error('no pricing in this test');
      },
    } as never,
  });
}
