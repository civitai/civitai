import { baseModelRecords, licenseById } from './basemodel.constants';

/** When on, a base model whose license has no file in `QUANT_LICENSE_FILES` can't be quantized. */
export const QUANT_LICENSE_FILE_REQUIRED: boolean = false;

export const QUANT_LICENSE_REFUSAL =
  "Paid conversion isn't available for this model's license yet.";

/** Licenses of a hosted service or of use on Civitai, not of the model's weights. */
const NOT_WEIGHTS_LICENSE_IDS: ReadonlySet<number> = new Set([
  20, 21, 22, 23, 26, 27, 28, 31, 32, 33, 34, 36, 38, 39, 43, 46, 47, 52, 53, 56, 57,
]);

/** License copies the site serves for download: the served name to its `src/static-content` file. */
export const QUANT_LICENSE_FILES = {
  'creativeml-open-rail-m': 'CreativeML Open RAIL-M',
  'creativeml-open-rail-plus-plus-m': 'CreativeML Open RAIL++-M',
  'z-image-apache-2-0': 'z-image-apache-2-0',
} as const;
export type QuantLicenseFile = keyof typeof QUANT_LICENSE_FILES;

const FILE_BY_LICENSE_ID: Readonly<Record<number, QuantLicenseFile>> = {
  1: 'creativeml-open-rail-m',
  3: 'creativeml-open-rail-plus-plus-m',
};
/** For a license many projects share, where the copy must be the project's own. */
const FILE_BY_BASE_MODEL: Readonly<Record<string, QuantLicenseFile>> = {
  ZImageBase: 'z-image-apache-2-0',
  ZImageTurbo: 'z-image-apache-2-0',
};

/** `{from}` and `{to}` are formats; the license link is shown in place of `{license}`. */
const DEFAULT_NOTICE =
  'Modified by Civitai: this file was converted from the original {from} to {to}. License: {license}.';
/** Notices for licenses that require other wording, by license id. */
const NOTICE_BY_LICENSE_ID: Readonly<Record<number, string>> = {};

const recordByName = new Map(baseModelRecords.map((r) => [r.name, r]));

/** The license a quant of this base model is passed on under, or null when there is none to give. */
export function quantLicense(baseModel: string | null | undefined) {
  const id = baseModel ? recordByName.get(baseModel)?.licenseId : undefined;
  const license = id ? licenseById.get(id) : undefined;
  if (!baseModel || !license?.url || NOT_WEIGHTS_LICENSE_IDS.has(license.id)) return null;
  return {
    id: license.id,
    name: license.name,
    url: license.url,
    file: FILE_BY_BASE_MODEL[baseModel] ?? FILE_BY_LICENSE_ID[license.id] ?? null,
  };
}

/** Whether a new quant may be made of this base model. */
export function isQuantLicensed(
  baseModel: string | null | undefined,
  fileRequired = QUANT_LICENSE_FILE_REQUIRED
) {
  const license = quantLicense(baseModel);
  return !!license && (!fileRequired || !!license.file);
}

/** What is shown with a quant's download: `before`, the license link, then `after`. */
export type QuantNotice = {
  before: string;
  after: string;
  license: { name: string; url: string };
  /** Path of the license copy on the main site. */
  filePath: string | null;
};

export function quantNotice(
  baseModel: string | null | undefined,
  formats: { from: string; to: string }
): QuantNotice | null {
  const license = quantLicense(baseModel);
  if (!license) return null;
  const [before, after = ''] = (NOTICE_BY_LICENSE_ID[license.id] ?? DEFAULT_NOTICE)
    .replace('{from}', formats.from)
    .replace('{to}', formats.to)
    .split('{license}');
  return {
    before,
    after,
    license: { name: license.name, url: license.url },
    filePath: license.file && `/api/quant-studio/license/${license.file}`,
  };
}
