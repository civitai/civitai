import { getBaseModelLicence, getLegacyEcosystemKey } from '@civitai/shared/basemodel2';

const Z_IMAGE_LICENSE = '/licenses/z-image-LICENSE.txt';
/** License copies this site serves, by base model. */
const LICENSE_FILES: Partial<Record<string, string>> = {
  ZImageBase: Z_IMAGE_LICENSE,
  ZImageTurbo: Z_IMAGE_LICENSE,
};

const USE_LIMIT_ECOSYSTEMS = new Set([
  'SD1',
  'SDXL',
  'SDXLDistilled',
  'Pony',
  'Illustrious',
  'NoobAI',
]);

/** The license a quant of this base model keeps: `url` is its full text, `filePath` our copy of it. */
export function quantLicense(baseModel: string | null | undefined) {
  const license = baseModel ? getBaseModelLicence(baseModel) : undefined;
  if (!baseModel || !license?.url) return null;
  return { name: license.name, url: license.url, filePath: LICENSE_FILES[baseModel] };
}

/** Whether converting asks the user to accept the license's use limits: SD 1.x, SDXL and its families. */
export function hasUseLimits(baseModel: string | null | undefined) {
  const ecosystem = baseModel ? getLegacyEcosystemKey(baseModel) : undefined;
  return !!ecosystem && USE_LIMIT_ECOSYSTEMS.has(ecosystem);
}
