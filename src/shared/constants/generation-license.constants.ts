import { resolveBaseModel } from '@civitai/shared/basemodel2';
import {
  getBaseModelLicenseTerms,
  type GenerationLicenseTerms,
} from '@civitai/shared/generation-license';

export * from '@civitai/shared/generation-license';

/**
 * The terms a base model requires. Takes an ecosystem key too, as older clients send one. Resolved
 * here rather than in the package so Training Studio's bundle does not take in the catalogue.
 */
export function getGenerationLicenseTerms(
  key: string | undefined
): GenerationLicenseTerms | undefined {
  return getBaseModelLicenseTerms(resolveBaseModel(key));
}
