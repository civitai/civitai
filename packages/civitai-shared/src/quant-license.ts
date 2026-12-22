import { baseModelRecords, licenseById } from './basemodel.constants';

export const QUANT_LICENSE_REFUSAL =
  "Paid conversion isn't available for this model's license yet.";

export const QUANT_MODEL_REFUSAL = "Paid conversion isn't available for this model yet.";

type QuantBase = {
  /** `{from}` and `{to}` are formats; the license link is shown in place of `{license}`. */
  notice: string;
  /** Path of the license copy on the main site. */
  filePath: string;
};

const Z_IMAGE: QuantBase = {
  notice:
    'Modified by Civitai: this file was converted from the original {from} to {to}. License: {license}.',
  // Tongyi-MAI/Z-Image on GitHub, LICENSE at c694496d9558dbfc16d5c777684fcc480493e830, unchanged.
  // The repository has no NOTICE file.
  filePath: '/licenses/z-image-LICENSE.txt',
};

/** The base models that can be quantized. Any other, or a missing one, is refused. */
const QUANT_BASES: ReadonlyMap<string, QuantBase> = new Map([
  ['ZImageBase', Z_IMAGE],
  ['ZImageTurbo', Z_IMAGE],
]);

function licenseOf(baseModel: string) {
  const id = baseModelRecords.find((r) => r.name === baseModel)?.licenseId;
  const license = id === undefined ? undefined : licenseById.get(id);
  return license?.url ? { name: license.name, url: license.url } : null;
}

/** What is shown with a quant's download: `before`, the license link, then `after`. */
export type QuantNotice = {
  before: string;
  after: string;
  license: { name: string; url: string };
  filePath: string;
};

/** The notice for a quant of this base model, or null when the base model can't be quantized. */
export function quantNotice(
  baseModel: string | null | undefined,
  formats: { from: string; to: string }
): QuantNotice | null {
  const base = baseModel ? QUANT_BASES.get(baseModel) : undefined;
  const license = baseModel && base ? licenseOf(baseModel) : null;
  if (!base || !license) return null;
  const [before, after = ''] = base.notice
    .replace('{from}', formats.from)
    .replace('{to}', formats.to)
    .split('{license}');
  return { before, after, license, filePath: base.filePath };
}

/** Whether a new quant may be made of this base model. Quants already made stay downloadable. */
export const isQuantBaseAllowed = (baseModel: string | null | undefined) =>
  !!baseModel && QUANT_BASES.has(baseModel) && !!licenseOf(baseModel);
