import { type ModelVersionTerms, generationTrialLimit } from '@civitai/buzz';

/**
 * Whether to offer this viewer the free trial generations. It says the creator has them on, not that
 * this viewer has any left.
 */
export const offersTrialGeneration = (
  terms: ModelVersionTerms | undefined,
  generationRequiresPurchase: boolean
) => generationRequiresPurchase && !!terms && generationTrialLimit(terms) > 0;
